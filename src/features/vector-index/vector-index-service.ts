import { defaultIdFactory } from "../../common/id.ts";
import { TaskActivity } from "../task-activity.ts";
import { automaticRetryLookup, compareQueued } from "./vector-queue.ts";
import {
  effectiveVectorIndexGroups,
  createReadTimeDisplayTextResolver,
  type MemoryField,
  type MemoryFieldRepository,
  type MemoryRecord,
  type MemoryRecordRepository,
  type MemorySpaceId,
  type MemoryTable,
  type MemoryTableRepository,
  type VectorIndexConfiguration,
} from "../memory/index.ts";
import {
  VectorEmbeddingRequestError,
  type RecordVector,
  type VectorEmbeddingPort,
  type VectorIndexRepository,
  type VectorPreview,
  type VectorScope,
  type VectorSubmissionResult,
  type VectorSkipReason,
  type VectorTask,
  type VectorTaskFilters,
  type VectorTaskPage,
  type VectorTaskSource,
  type VectorTableSummary,
} from "./types.ts";

const active = new Set(["queued", "running"]);
const emptyResult = (): VectorSubmissionResult => ({
  created: 0,
  reused: 0,
  promoted: 0,
  skipped: 0,
});
const vectorId = (space: string, table: string, record: string, group: string): string =>
  [space, table, record, group].join("\u0000");
const suppressionId = (id: string, fingerprint: string): string => `${id}\u0000${fingerprint}`;
const now = (): string => new Date().toISOString();
const retryDelays = [5_000, 15_000];

function suppressionKey(task: VectorTask) {
  return suppressionId(
    vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
    task.fingerprint,
  );
}

export interface VectorTarget {
  readonly table: MemoryTable;
  readonly record: MemoryRecord;
  readonly fields: readonly MemoryField[];
  readonly groupId: string;
  readonly groupName: string;
  readonly input: string;
  readonly fingerprint: string;
  readonly status: VectorPreview["status"];
  readonly error: string | null;
}

export class VectorIndexService {
  readonly activity = new TaskActivity();
  private readonly tables: MemoryTableRepository;
  private readonly fields: MemoryFieldRepository;
  private readonly records: MemoryRecordRepository;
  private readonly embedding: VectorEmbeddingPort;
  private readonly repository: VectorIndexRepository;
  private readonly currentSpaceId: () => MemorySpaceId | null;
  private readonly readEnabled: () => boolean;
  private readonly readPaused: () => boolean;
  private readonly createTaskId: () => string;
  private pumping = false;
  private wakeRequested = false;
  private started = false;
  private readonly controllers = new Map<string, AbortController>();
  private readonly blocked = new Map<string, { message: string; authTaskId?: string }>();
  private capacityBlocked: string | null = null;
  private backgroundError: string | null = null;
  private backoff: {
    id: string;
    until: number;
    reason: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private submissionTail: Promise<void> = Promise.resolve();

  constructor(
    tables: MemoryTableRepository,
    fields: MemoryFieldRepository,
    records: MemoryRecordRepository,
    embedding: VectorEmbeddingPort,
    repository: VectorIndexRepository,
    currentSpaceId: () => MemorySpaceId | null,
    readEnabled: () => boolean = () => true,
    createTaskId: () => string = () => defaultIdFactory("memory"),
    readPaused: () => boolean = () => false,
  ) {
    this.tables = tables;
    this.fields = fields;
    this.records = records;
    this.embedding = embedding;
    this.repository = repository;
    this.currentSpaceId = currentSpaceId;
    this.readEnabled = readEnabled;
    this.createTaskId = createTaskId;
    this.readPaused = readPaused;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    for (const task of await this.repository.listTasks()) {
      if (task.authenticationBlocked && task.error) {
        this.blocked.set(task.version, { message: task.error, authTaskId: task.id });
      }
      if (task.status === "running") {
        await this.repository.saveTask({
          ...task,
          status: "interrupted",
          recoverable: true,
          waitReason: null,
          endedAt: now(),
        });
      }
    }
  }

  async submit(
    scope: VectorScope,
    options: { source: VectorTaskSource; force?: boolean; groupId?: string },
  ): Promise<VectorSubmissionResult> {
    return this.changeTasks(() => this.submitInner(scope, options));
  }

  /** 仅串行化本页的任务状态读写；远端请求始终在队列之外等待。 */
  private changeTasks<T>(change: () => Promise<T>): Promise<T> {
    const result = this.submissionTail.then(change);
    this.submissionTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async submitInner(
    scope: VectorScope,
    options: { source: VectorTaskSource; force?: boolean; groupId?: string; retryOf?: VectorTask },
  ): Promise<VectorSubmissionResult> {
    await this.start();
    if (!this.readEnabled()) {
      return { ...emptyResult(), reason: "disabled" };
    }
    const counts = { ...emptyResult() };
    const skippedByReason: Partial<Record<VectorSkipReason, number>> = {};
    const skip = (reason: VectorSkipReason) => {
      counts.skipped++;
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
      counts.reason = reason;
    };
    const targets = await this.targets(scope);
    if (options.retryOf && scope.memorySpaceId !== this.currentSpaceId()) {
      return { ...emptyResult(), reason: "changed" };
    }
    for (const target of targets) {
      if (options.groupId && options.groupId !== target.groupId) {
        continue;
      }
      if (
        target.status === "empty" ||
        target.status === "unavailable" ||
        target.status === "configuration_invalid"
      ) {
        skip(target.status === "configuration_invalid" ? "configuration" : target.status);
        continue;
      }
      const recordScope = {
        memorySpaceId: scope.memorySpaceId,
        tableId: target.table.id,
        recordId: target.record.id,
      };
      const id = vectorId(
        recordScope.memorySpaceId,
        recordScope.tableId,
        recordScope.recordId,
        target.groupId,
      );
      const tasks = (await this.repository.listTasks(recordScope)).filter(
        (task) => task.groupId === target.groupId && task.fingerprint === target.fingerprint,
      );
      const running = tasks.find((task) => task.status === "running");
      const queued = tasks.find((task) => task.status === "queued");
      if (queued || running) {
        await this.dismissFailures(tasks);
      }
      if (options.retryOf?.dismissed && (running || queued)) {
        counts.reused++;
        counts.taskId = (running ?? queued)!.id;
        continue;
      }
      if (options.force && running) {
        const successor = tasks.find(
          (task) => task.status === "queued" && task.predecessorId === running.id,
        );
        if (successor) {
          counts.reused++;
          counts.taskId = successor.id;
          continue;
        }
        counts.taskId = await this.createTask(
          target,
          options.source,
          true,
          running.id,
          options.retryOf,
        );
        counts.created++;
        continue;
      }
      if (queued) {
        const promoted = options.source === "manual" && queued.source === "automatic";
        if (promoted || options.retryOf || options.force) {
          await this.repository.saveTask({
            ...queued,
            source: promoted ? "manual" : queued.source,
            force: queued.force || !!options.force,
            retryOf:
              options.retryOf?.id === queued.id
                ? queued.retryOf
                : (options.retryOf?.id ?? queued.retryOf),
            requiresConfirmation: options.force ? false : queued.requiresConfirmation,
            waitReason: options.force && queued.requiresConfirmation ? null : queued.waitReason,
          });
        }
        counts.taskId = queued.id;
        if (promoted) {
          counts.promoted++;
        } else {
          counts.reused++;
        }
        continue;
      }
      if (running) {
        counts.taskId = running.id;
        if (options.source === "manual" && running.source === "automatic") {
          await this.repository.saveTask({ ...running, source: "manual" });
          counts.promoted++;
        } else {
          counts.reused++;
        }
        continue;
      }
      if (!options.force) {
        if (
          options.source === "automatic" &&
          (await this.repository.getSuppression(suppressionId(id, target.fingerprint)))
        ) {
          skip("suppressed");
          continue;
        }
        const cached = await this.repository.getVector(id);
        if (cached?.fingerprint === target.fingerprint) {
          await this.dismissFailures(tasks.filter((task) => !task.force));
          skip("ready");
          continue;
        }
        const reusable = (await this.repository.listVectors(recordScope)).find(
          (vector) => vector.fingerprint === target.fingerprint,
        );
        if (reusable) {
          await this.repository.saveVector({ ...reusable, id, groupId: target.groupId });
          await this.dismissFailures(tasks.filter((task) => !task.force));
          skip("ready");
          continue;
        }
      }
      counts.taskId = await this.createTask(
        target,
        options.source,
        !!options.force,
        null,
        options.retryOf,
      );
      await this.repository.deleteSuppression(suppressionId(id, target.fingerprint));
      await this.dismissFailures(tasks);
      counts.created++;
    }
    if (
      options.groupId &&
      counts.created + counts.reused + counts.promoted + counts.skipped === 0
    ) {
      skip("missing");
    }
    this.wakeQueue();
    return { ...counts, ...(counts.skipped ? { skippedByReason } : {}) };
  }

  private async dismissFailures(tasks: VectorTask[]) {
    for (const task of tasks) {
      if (task.status === "failed" && !task.dismissed) {
        await this.repository.saveTask({ ...task, dismissed: true });
      }
    }
  }

  async reconcile(scope: VectorScope): Promise<VectorSubmissionResult> {
    if (!this.readEnabled() || scope.memorySpaceId !== this.currentSpaceId()) {
      return emptyResult();
    }
    const tasks = await this.repository.listTasks();
    const missingRecords = new Map<string, VectorScope>();
    const checkedRecords = new Set<string>();
    for (const task of tasks.filter((item) => this.inScope(item, scope))) {
      const key = JSON.stringify([task.tableId, task.recordId]);
      if (checkedRecords.has(key)) {
        continue;
      }
      checkedRecords.add(key);
      const record = await this.records.find(task.memorySpaceId, task.tableId, task.recordId);
      if (scope.memorySpaceId !== this.currentSpaceId()) {
        return emptyResult();
      }
      if (!record) {
        missingRecords.set(key, {
          memorySpaceId: task.memorySpaceId,
          tableId: task.tableId,
          recordId: task.recordId,
        });
      }
    }
    for (const removed of missingRecords.values()) {
      if (scope.memorySpaceId !== this.currentSpaceId()) {
        return emptyResult();
      }
      await this.purge(removed);
    }
    const tables = scope.tableId
      ? [await this.tables.find(scope.memorySpaceId, scope.tableId)]
      : await this.tables.list(scope.memorySpaceId);
    const disabled = new Set(
      tables.filter((table) => table && !table.vectorIndex?.enabled).map((table) => table!.id),
    );
    const version = this.embedding.getProfile()?.version;
    const targets = await this.targets(scope);
    if (
      scope.memorySpaceId !== this.currentSpaceId() ||
      version !== this.embedding.getProfile()?.version
    ) {
      return emptyResult();
    }
    const available = new Map(
      targets.map((target) => [
        vectorId(target.record.memorySpaceId, target.table.id, target.record.id, target.groupId),
        target,
      ]),
    );
    for (const task of tasks) {
      if (!active.has(task.status) || !this.inScope(task, scope)) {
        continue;
      }
      const target = available.get(
        vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
      );
      if (disabled.has(task.tableId)) {
        this.controllers.get(task.id)?.abort();
        await this.finish(task, "interrupted", null);
      } else if (
        version &&
        (!target ||
          target.fingerprint !== task.fingerprint ||
          !["ready", "too_long"].includes(target.status))
      ) {
        await this.finish(task, "obsolete", null);
      }
    }
    // 来源切换可替换分组身份；已移除分组的同目标抑制随新身份保留。
    // 仍存在的分组各自独立，不能把取消传播给另一份相同字段配置。
    for (const suppression of await this.repository.listSuppressions()) {
      const [spaceId, tableId, recordId, groupId] = suppression.id.split("\u0000");
      if (
        spaceId !== scope.memorySpaceId ||
        (scope.tableId && tableId !== scope.tableId) ||
        (scope.recordId && recordId !== scope.recordId) ||
        available.has(vectorId(spaceId, tableId!, recordId!, groupId!))
      ) {
        continue;
      }
      let migrated = false;
      for (const target of targets) {
        if (
          target.table.id !== tableId ||
          target.record.id !== recordId ||
          target.fingerprint !== suppression.fingerprint
        ) {
          continue;
        }
        const id = suppressionId(
          vectorId(spaceId, tableId!, recordId!, target.groupId),
          target.fingerprint,
        );
        if (!(await this.repository.getSuppression(id))) {
          await this.repository.saveSuppression({ ...suppression, id });
        }
        migrated = true;
      }
      if (migrated) {
        await this.repository.deleteSuppression(suppression.id);
      }
    }
    const existingVectors = await this.repository.listVectors(scope);
    const byId = new Map(existingVectors.map((vector) => [vector.id, vector.fingerprint]));
    const byInput = new Map(
      existingVectors.map((vector) => [
        vectorId(vector.memorySpaceId, vector.tableId, vector.recordId, vector.fingerprint),
        vector,
      ]),
    );
    for (const target of targets) {
      const id = vectorId(
        target.record.memorySpaceId,
        target.table.id,
        target.record.id,
        target.groupId,
      );
      if (byId.get(id) === target.fingerprint) {
        continue;
      }
      const reusable = byInput.get(
        vectorId(
          target.record.memorySpaceId,
          target.table.id,
          target.record.id,
          target.fingerprint,
        ),
      );
      if (reusable) {
        await this.repository.saveVector({ ...reusable, id, groupId: target.groupId });
      }
    }
    for (const vector of existingVectors) {
      if (disabled.has(vector.tableId)) {
        continue;
      }
      const target = available.get(vector.id);
      if (!target || target.status === "empty") {
        await this.repository.deleteVector(vector.id);
      }
    }
    if (
      version &&
      this.embedding.getProfile()?.version === version &&
      scope.memorySpaceId === this.currentSpaceId()
    ) {
      await this.recoverTasks(scope, tasks, available);
    }
    let result = emptyResult();
    for (const table of tables) {
      if (this.currentSpaceId() !== scope.memorySpaceId) {
        break;
      }
      if (!table?.vectorIndex?.enabled || table.vectorIndex.updateMode !== "automatic") {
        continue;
      }
      const next = await this.submit({ ...scope, tableId: table.id }, { source: "automatic" });
      result = {
        created: result.created + next.created,
        reused: result.reused + next.reused,
        promoted: result.promoted + next.promoted,
        skipped: result.skipped + next.skipped,
      };
    }
    this.wakeQueue();
    return result;
  }

  /** 只恢复本次升级后明确标注可恢复的中断任务，旧历史不会触发请求。 */
  private async recoverTasks(
    scope: VectorScope,
    tasks: VectorTask[],
    targets: Map<string, VectorTarget>,
  ) {
    const pending = tasks.filter(
      (task) =>
        this.inScope(task, scope) &&
        !task.dismissed &&
        (task.status === "failed" || (task.status === "interrupted" && task.recoverable)),
    );
    if (!pending.length) {
      return;
    }
    await this.changeTasks(async () => {
      for (const task of pending) {
        const row = await this.repository.getTask(task.id);
        if (!row || row.dismissed || row.status !== task.status) {
          continue;
        }
        if (
          scope.memorySpaceId !== this.currentSpaceId() ||
          !this.readEnabled() ||
          !this.embedding.getProfile()
        ) {
          return;
        }
        const id = vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId);
        const target = targets.get(id);
        const same = target && target.fingerprint === task.fingerprint && target.status !== "empty";
        const ready =
          same &&
          !task.force &&
          (await this.repository.getVector(id))?.fingerprint === task.fingerprint;
        const suppressed = await this.repository.getSuppression(suppressionKey(task));
        if (same && !ready && task.status === "failed" && suppressed?.reason === "failed") {
          continue;
        }
        if (same && !ready && !suppressed && task.status === "interrupted") {
          const siblings = await this.repository.listTasks(task);
          if (
            !siblings.some((other) => other.groupId === task.groupId && active.has(other.status))
          ) {
            await this.repository.saveTask({
              ...row,
              id: this.createTaskId(),
              createdAt: now(),
              startedAt: null,
              endedAt: null,
              status: "queued",
              predecessorId: null,
              recoverable: false,
              attempt: (row.attempt ?? 1) + (row.startedAt ? 1 : 0),
              requiresConfirmation: row.force && (!!row.startedAt || row.requiresConfirmation),
              waitReason:
                row.force && (row.startedAt || row.requiresConfirmation) ? "中断待确认" : null,
            });
          }
        }
        await this.repository.saveTask({ ...row, dismissed: true });
      }
    });
  }

  async preview(scope: Required<VectorScope>): Promise<VectorPreview[]> {
    return (await this.targets(scope)).map((target) => ({
      groupId: target.groupId,
      groupName: target.groupName,
      input: target.input,
      fingerprint: target.fingerprint,
      status: target.status,
      error: target.error,
    }));
  }

  async previewDraft(
    scope: Required<VectorScope>,
    configuration: VectorIndexConfiguration,
  ): Promise<VectorPreview[]> {
    return (await this.targets(scope, configuration)).map((target) => ({
      groupId: target.groupId,
      groupName: target.groupName,
      input: target.input,
      fingerprint: target.fingerprint,
      status: target.status,
      error: target.error,
    }));
  }

  async previewDraftSummary(
    scope: { memorySpaceId: MemorySpaceId; tableId: MemoryTable["id"] },
    configuration: VectorIndexConfiguration,
    mode: "draft" | "stored" = "draft",
  ): Promise<{
    records: number;
    vectors: number;
    ready: number;
    pending: number;
    empty: number;
    invalid: number;
    tooLong: number;
    unavailable: number;
  }> {
    const [records, targets, vectors] = await Promise.all([
      this.records.list(scope.memorySpaceId, scope.tableId),
      this.targets(scope, configuration),
      this.repository.listVectors(scope),
    ]);
    const summary = {
      records: records.length,
      vectors: targets.length,
      ready: 0,
      pending: 0,
      empty: 0,
      invalid: 0,
      tooLong: 0,
      unavailable: 0,
    };
    // 草稿允许复用其它分组的相同输入。已保存配置只统计检索能直接命中的分组。
    const key = (recordId: string, groupId: string, fingerprint: string) =>
      JSON.stringify([recordId, mode === "stored" ? groupId : null, fingerprint]);
    const available = new Set(vectors.map((v) => key(v.recordId, v.groupId, v.fingerprint)));
    for (const target of targets) {
      if (target.status === "empty") {
        summary.empty++;
      } else if (target.status === "configuration_invalid") {
        summary.invalid++;
      } else if (target.status === "too_long") {
        summary.tooLong++;
      } else if (target.status === "unavailable") {
        summary.unavailable++;
      } else if (available.has(key(target.record.id, target.groupId, target.fingerprint))) {
        summary.ready++;
      } else {
        summary.pending++;
      }
    }
    return summary;
  }

  async getTableSummary(scope: {
    memorySpaceId: MemorySpaceId;
    tableId: MemoryTable["id"];
  }): Promise<VectorTableSummary> {
    const records = await this.records.list(scope.memorySpaceId, scope.tableId);
    const targets = await this.targets(scope);
    const vectors = await this.repository.listVectors(scope);
    const tasks = (await this.repository.listTasks()).filter((task) => this.inScope(task, scope));
    const byRecord = new Map(
      records.map((record) => [
        record.id,
        targets.filter((target) => target.record.id === record.id),
      ]),
    );
    let ready = 0,
      stale = 0,
      errors = 0,
      empty = 0;
    for (const [recordId, groups] of byRecord) {
      if (groups.length === 0 || groups.every((group) => group.status === "empty")) {
        empty++;
        continue;
      }
      const invalid = groups.some(
        (group) => group.status === "configuration_invalid" || group.status === "too_long",
      );
      const failed = groups.some((group) =>
        tasks.some(
          (task) =>
            task.recordId === recordId &&
            task.groupId === group.groupId &&
            task.fingerprint === group.fingerprint &&
            task.status === "failed" &&
            !task.dismissed,
        ),
      );
      const allReady = groups.every(
        (group) =>
          group.status === "empty" ||
          vectors.some(
            (vector) =>
              vector.recordId === recordId &&
              vector.groupId === group.groupId &&
              vector.fingerprint === group.fingerprint,
          ),
      );
      if (invalid) {
        errors++;
        continue;
      }
      if (allReady) {
        ready++;
      } else if (failed) {
        errors++;
      } else {
        stale++;
      }
    }
    return {
      records: records.length,
      ready,
      stale,
      errors,
      empty,
      queued: tasks.filter((task) => task.status === "queued").length,
    };
  }

  async getStatus(scope: VectorScope): Promise<{
    vectors: readonly RecordVector[];
    tasks: readonly VectorTask[];
    connection: "ready" | "missing" | "blocked";
    error: string | null;
  }> {
    const profile = this.embedding.getProfile();
    return {
      vectors: await this.repository.listVectors(scope),
      tasks: (await this.repository.listTasks()).filter((task) => this.inScope(task, scope)),
      connection: !profile ? "missing" : this.queueBlock() ? "blocked" : "ready",
      error: this.queueBlock(),
    };
  }

  async listTasks(filters: VectorTaskFilters = {}): Promise<VectorTaskPage> {
    const all = await this.repository.listTasks();
    const search = filters.search?.trim().toLocaleLowerCase();
    const current = this.currentSpaceId();
    const block = this.queueBlock();
    const paused = this.readPaused();
    const rank = (task: VectorTask) => {
      if (task.status === "running") {
        return 0;
      }
      if (task.status !== "queued") {
        return 3;
      }
      return task.memorySpaceId === current && !task.requiresConfirmation ? 1 : 2;
    };
    const firstWaiting = all
      .filter(
        (task) =>
          task.status === "queued" && task.memorySpaceId === current && !task.requiresConfirmation,
      )
      .sort(compareQueued)[0];
    const items = all
      .filter(
        (task) =>
          (!filters.memorySpaceId || task.memorySpaceId === filters.memorySpaceId) &&
          (!filters.tableId || task.tableId === filters.tableId) &&
          (!filters.statuses || filters.statuses.includes(task.status)) &&
          (!filters.source || task.source === filters.source) &&
          (!search ||
            `${task.recordDisplayText} ${task.groupName}`.toLocaleLowerCase().includes(search)),
      )
      .map((task) => {
        if (task.status !== "queued") {
          return task;
        }
        const waitReason =
          task.memorySpaceId !== current
            ? "打开对应对话后继续"
            : task.requiresConfirmation
              ? "中断待确认"
              : paused
                ? "队列已暂停"
                : (block ??
                  (firstWaiting && firstWaiting.id !== task.id ? "等待前面的任务" : null));
        return { ...task, waitReason };
      })
      .sort((a, b) => {
        return (
          rank(a) - rank(b) ||
          (a.status === "queued"
            ? compareQueued(a, b)
            : b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        );
      });
    return {
      items: items.slice(filters.offset ?? 0, (filters.offset ?? 0) + (filters.limit ?? 50)),
      total: items.length,
      queued: all.filter((task) => task.status === "queued").length,
      running: all.filter((task) => task.status === "running").length,
      blocked: block
        ? all.filter(
            (task) =>
              task.status === "queued" &&
              task.memorySpaceId === current &&
              !task.requiresConfirmation,
          ).length
        : 0,
    };
  }

  async cancel(id: string): Promise<boolean> {
    return (await this.cancelMany([id])) > 0;
  }

  async cancelMany(ids: readonly string[]): Promise<number> {
    const count = await this.changeTasks(async () => {
      const selected = new Map<string, VectorTask>();
      const rows = await Promise.all([...new Set(ids)].map((id) => this.repository.getTask(id)));
      for (let row of rows) {
        if (!row) {
          continue;
        }
        if (row.status === "failed" && row.dismissed) {
          const latestAttempt = automaticRetryLookup(await this.repository.listTasks(row));
          row = latestAttempt(row);
        }
        if (
          active.has(row.status) ||
          (!row.dismissed &&
            (row.status === "failed" || (row.status === "interrupted" && row.recoverable)))
        ) {
          selected.set(row.id, row);
        }
      }
      const tasks = [...selected.values()];
      // 先取消强制后继，避免运行项中止后它立刻被调度。
      tasks.sort((a, b) => Number(!!b.predecessorId) - Number(!!a.predecessorId));
      for (const task of tasks) {
        if (this.backoff?.id === task.id) {
          this.clearBackoff();
        }
        this.controllers.get(task.id)?.abort();
        await this.repository.saveTask(
          task.status === "failed" || task.status === "interrupted"
            ? { ...task, dismissed: true }
            : { ...task, status: "cancelled", waitReason: null, endedAt: now() },
        );
        await this.repository.saveSuppression({
          id: suppressionKey(task),
          memorySpaceId: task.memorySpaceId,
          fingerprint: task.fingerprint,
          reason: "cancelled",
        });
      }
      return tasks.length;
    });
    this.wakeQueue();
    return count;
  }

  async retry(id: string, { resumeConnection = true } = {}): Promise<VectorSubmissionResult> {
    return this.changeTasks(async () => {
      const task = await this.repository.getTask(id);
      if (!task) {
        return { ...emptyResult(), reason: "missing" };
      }
      if (task.memorySpaceId !== this.currentSpaceId()) {
        return { ...emptyResult(), reason: "changed" };
      }
      if (active.has(task.status) && !task.requiresConfirmation) {
        return { ...emptyResult(), reused: 1, taskId: task.id };
      }
      const scope = {
        memorySpaceId: task.memorySpaceId,
        tableId: task.tableId,
        recordId: task.recordId,
      };
      const table = await this.tables.find(task.memorySpaceId, task.tableId);
      if (table && !table.vectorIndex?.enabled) {
        return { ...emptyResult(), reason: "disabled" };
      }
      const result = await this.submitInner(scope, {
        source: "manual",
        groupId: task.groupId,
        force: task.force,
        retryOf: task,
      });
      if (result.taskId && resumeConnection) {
        await this.clearBlocks();
        this.wakeQueue();
      }
      if (
        result.taskId ||
        result.reason === "ready" ||
        result.reason === "missing" ||
        result.reason === "empty"
      ) {
        if ((task.status === "failed" || task.status === "interrupted") && !task.dismissed) {
          const current = await this.repository.getTask(id);
          if (current && !current.dismissed) {
            await this.repository.saveTask({ ...current, dismissed: true });
          }
        } else if (task.requiresConfirmation && task.id !== result.taskId) {
          await this.finishTask(task, "obsolete", null);
        }
      }
      return result;
    });
  }

  async clear(scope: VectorScope): Promise<void> {
    return this.changeTasks(() => this.clearInner(scope));
  }
  private async clearInner(scope: VectorScope): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
      if (this.backoff?.id === task.id) {
        this.clearBackoff();
      }
      this.controllers.get(task.id)?.abort();
    }
    await this.repository.deleteTasks(scope);
    await this.repository.deleteVectors(scope);
    await this.repository.deleteSuppressions(scope);
    for (const target of await this.targets(scope)) {
      const id = vectorId(scope.memorySpaceId, target.table.id, target.record.id, target.groupId);
      await this.repository.saveSuppression({
        id: suppressionId(id, target.fingerprint),
        memorySpaceId: scope.memorySpaceId,
        fingerprint: target.fingerprint,
        reason: "cleared",
      });
    }
  }
  /** 离开聊天只中断已发出的请求，保留queued任务供原聊天重新激活。 */
  async pauseSpace(spaceId: MemorySpaceId): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => task.memorySpaceId === spaceId && task.status === "running",
    )) {
      this.controllers.get(task.id)?.abort();
      await this.interrupt(task);
    }
  }
  async stop(scope: VectorScope): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
      this.controllers.get(task.id)?.abort();
      await this.interrupt(task);
    }
  }
  async purge(scope: VectorScope): Promise<void> {
    return this.changeTasks(() => this.purgeInner(scope));
  }
  private async purgeInner(scope: VectorScope): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
      if (this.backoff?.id === task.id) {
        this.clearBackoff();
      }
      this.controllers.get(task.id)?.abort();
    }
    await this.repository.deleteTasks(scope);
    await this.repository.deleteVectors(scope);
    await this.repository.deleteSuppressions(scope);
  }
  private async interrupt(task: VectorTask) {
    await this.changeTasks(async () => {
      const current = await this.repository.getTask(task.id);
      if (current && active.has(current.status)) {
        await this.repository.saveTask({
          ...current,
          status: "interrupted",
          recoverable: true,
          endedAt: now(),
          waitReason: null,
        });
      }
    });
  }

  queueBlock(): string | null {
    if (!this.readEnabled()) {
      return "Memory 已停用";
    }
    const profile = this.embedding.getProfile();
    if (!profile) {
      return "尚未配置向量连接";
    }
    if (this.backoff && this.backoff.until > Date.now()) {
      const seconds = Math.ceil((this.backoff.until - Date.now()) / 1000);
      return `${seconds} 秒后自动重试 · ${this.backoff.reason}`;
    }
    return (
      this.capacityBlocked ?? this.blocked.get(profile.version)?.message ?? this.backgroundError
    );
  }

  private clearBackoff() {
    if (this.backoff) {
      clearTimeout(this.backoff.timer);
      this.backoff = null;
    }
  }

  private scheduleBackoff(task: VectorTask, until: number) {
    this.clearBackoff();
    const timer = setTimeout(
      () => {
        this.backoff = null;
        this.wakeQueue();
      },
      Math.min(Math.max(0, until - Date.now()), 2_147_483_647),
    );
    this.backoff = { id: task.id, until, reason: task.waitReason ?? "向量连接暂时不可用", timer };
  }

  private async clearBlocks() {
    for (const { authTaskId } of this.blocked.values()) {
      if (authTaskId) {
        const task = await this.repository.getTask(authTaskId);
        if (task) {
          await this.repository.saveTask({ ...task, authenticationBlocked: false });
        }
      }
    }
    this.blocked.clear();
    this.capacityBlocked = null;
    this.backgroundError = null;
  }

  async resumeConnection(): Promise<void> {
    await this.changeTasks(() => this.clearBlocks());
    this.wakeQueue();
  }

  wakeQueue(): void {
    if (this.pumping) {
      this.wakeRequested = true;
      return;
    }
    void this.pump().catch((error) => {
      this.backgroundError = error instanceof Error ? error.message : String(error);
    });
  }

  private inScope(task: VectorTask, scope: VectorScope): boolean {
    return (
      task.memorySpaceId === scope.memorySpaceId &&
      (!scope.tableId || task.tableId === scope.tableId) &&
      (!scope.recordId || task.recordId === scope.recordId)
    );
  }

  async targets(
    scope: VectorScope,
    draft?: VectorIndexConfiguration,
    signal?: AbortSignal,
  ): Promise<VectorTarget[]> {
    signal?.throwIfAborted();
    const profile = this.embedding.getProfile();
    const tables = scope.tableId
      ? [await this.tables.find(scope.memorySpaceId, scope.tableId)]
      : await this.tables.list(scope.memorySpaceId);
    const targets: VectorTarget[] = [];
    const recordCache = new Map<string, Promise<MemoryRecord | undefined>>();
    const findRecord = (tableId: MemoryTable["id"], recordId: string) => {
      const key = JSON.stringify([tableId, recordId]);
      if (!recordCache.has(key)) {
        recordCache.set(
          key,
          this.records.find(scope.memorySpaceId, tableId, recordId as MemoryRecord["id"]),
        );
      }
      return recordCache.get(key)!;
    };
    const displayText = createReadTimeDisplayTextResolver({
      getTable: (tableId) => this.tables.find(scope.memorySpaceId, tableId),
      getFields: (tableId) => this.fields.list(scope.memorySpaceId, tableId),
      findRecord,
    });
    for (const table of tables) {
      const configuration = draft ?? table?.vectorIndex;
      if (!table || !configuration || (!draft && !configuration.enabled)) {
        continue;
      }
      const fields = await this.fields.list(scope.memorySpaceId, table.id);
      const records = scope.recordId
        ? [await this.records.find(scope.memorySpaceId, table.id, scope.recordId)]
        : await this.records.list(scope.memorySpaceId, table.id);
      for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
        if (recordIndex > 0 && recordIndex % 100 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          signal?.throwIfAborted();
        }
        const record = records[recordIndex];
        if (!record) {
          continue;
        }
        for (const group of effectiveVectorIndexGroups(configuration, fields)) {
          signal?.throwIfAborted();
          const lines: string[] = [];
          let configurationError: string | null = null;
          for (const fieldId of group.fieldIds) {
            const field = fields.find((candidate) => candidate.id === fieldId);
            if (!field?.enabled) {
              configurationError = `向量分组「${group.name}」引用了不存在或停用的字段：${fieldId}`;
              break;
            }
            const value = record.payload[fieldId];
            if (
              value === null ||
              value === undefined ||
              value === "" ||
              (Array.isArray(value) && value.length === 0)
            ) {
              continue;
            }
            let display: string;
            if (field.type === "single_reference" || field.type === "multi_reference") {
              const ids = Array.isArray(value) ? value : [String(value)];
              const refs = await Promise.all(
                ids.map((id) => findRecord(field.referenceTableId!, String(id))),
              );
              if (refs.some((ref) => ref === undefined)) {
                configurationError = `向量分组「${group.name}」包含已删除的引用记录`;
                break;
              }
              display = (await Promise.all(refs.map((ref) => displayText(ref!)))).join("、");
            } else {
              display = Array.isArray(value) ? value.join("、") : String(value);
            }
            if (display) {
              lines.push(`${field.name}：${display}`);
            }
          }
          const input = lines.join("\n");
          const fingerprint = JSON.stringify([
            group.fieldIds,
            input,
            profile?.model,
            profile?.version,
          ]);
          const status = configurationError
            ? "configuration_invalid"
            : !input
              ? "empty"
              : !profile
                ? "unavailable"
                : input.length > profile.maxInputChars
                  ? "too_long"
                  : "ready";
          targets.push({
            table,
            record: { ...record, displayText: await displayText(record) },
            fields: fields.filter((field) => group.fieldIds.includes(field.id)),
            groupId: group.id,
            groupName: group.name,
            input,
            fingerprint,
            status,
            error:
              configurationError ??
              (status === "too_long"
                ? `输入长度 ${input.length} 超过连接上限 ${profile!.maxInputChars}`
                : status === "unavailable"
                  ? "尚未配置向量连接"
                  : null),
          });
        }
      }
    }
    return targets;
  }

  private async createTask(
    target: VectorTarget,
    source: VectorTaskSource,
    force: boolean,
    predecessorId: string | null,
    retryOf?: VectorTask,
  ): Promise<string> {
    const profile = this.embedding.getProfile();
    if (!profile) {
      throw new Error("向量连接已更改，请重新提交");
    }
    const task: VectorTask = {
      id: this.createTaskId(),
      memorySpaceId: target.record.memorySpaceId,
      tableId: target.table.id,
      tableName: target.table.name,
      recordId: target.record.id,
      recordDisplayText: target.record.displayText,
      groupId: target.groupId,
      groupName: target.groupName,
      fingerprint: target.fingerprint,
      input: target.input,
      model: profile.model,
      version: profile.version,
      dimensions: profile.dimensions ?? 0,
      source,
      force,
      predecessorId,
      retryOf: retryOf?.id,
      attempt: retryOf ? (retryOf.attempt ?? 1) + 1 : 1,
      status: "queued",
      waitReason: null,
      error: target.error,
      createdAt: now(),
      startedAt: null,
      endedAt: null,
    };
    await this.repository.saveTask(task);
    return task.id;
  }

  private async matches(task: VectorTask): Promise<boolean> {
    const targets = await this.targets({
      memorySpaceId: task.memorySpaceId,
      tableId: task.tableId,
      recordId: task.recordId,
    });
    return targets.some(
      (target) =>
        (target.status === "ready" || target.status === "too_long") &&
        target.groupId === task.groupId &&
        target.fingerprint === task.fingerprint,
    );
  }

  private async finish(
    task: VectorTask,
    status: VectorTask["status"],
    error: string | null,
  ): Promise<void> {
    return this.changeTasks(() => this.finishTask(task, status, error));
  }

  private async finishTask(
    task: VectorTask,
    status: VectorTask["status"],
    error: string | null,
  ): Promise<void> {
    const current = await this.repository.getTask(task.id);
    if (!current || !active.has(current.status)) {
      return;
    }
    if (this.backoff?.id === task.id) {
      this.clearBackoff();
    }
    await this.repository.saveTask({ ...current, status, error, waitReason: null, endedAt: now() });
  }

  private async fail(task: VectorTask, error: unknown): Promise<void> {
    await this.changeTasks(async () => {
      const current = await this.repository.getTask(task.id);
      if (
        !current ||
        !active.has(current.status) ||
        this.controllers.get(task.id)?.signal.aborted
      ) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const requestError = error instanceof VectorEmbeddingRequestError ? error : null;
      const attempts = current.transientAttempts ?? 0;
      const delay = retryDelays[attempts];
      // 原请求失败时，已排队的强制重算仍代表该目标，旧失败只进入历史。
      const successor = (await this.repository.listTasks(current)).find(
        (other) => other.status === "queued" && other.predecessorId === current.id,
      );
      if (requestError?.transient && delay !== undefined) {
        const until = Date.now() + Math.max(delay, requestError.retryAfterMs ?? 0);
        // 已有强制后继时直接使用，避免同一目标重复排队。
        const retry: VectorTask = {
          ...(successor ?? current),
          id: successor?.id ?? this.createTaskId(),
          predecessorId: null,
          status: "queued",
          retryOf: current.id,
          retryAt: until,
          transientAttempts: attempts + 1,
          attempt: (current.attempt ?? 1) + 1,
          createdAt: successor?.createdAt ?? now(),
          startedAt: null,
          endedAt: null,
          error: null,
          waitReason: message,
        };
        await this.repository.saveTask(retry);
        await this.repository.saveTask({
          ...current,
          status: "failed",
          dismissed: true,
          endedAt: now(),
          error: message,
        });
        this.scheduleBackoff(retry, until);
        return;
      }
      const authenticationBlocked =
        requestError?.global && requestError.category === "authentication";
      if (requestError?.global) {
        if (requestError.category === "capacity") {
          this.capacityBlocked = message;
        } else {
          this.blocked.set(current.version, {
            message,
            authTaskId: authenticationBlocked ? current.id : undefined,
          });
        }
      }
      if (
        /QuotaExceededError|存储容量/i.test(message) ||
        (error instanceof Error && error.name === "QuotaExceededError")
      ) {
        this.capacityBlocked = message;
      }
      await this.repository.saveTask({
        ...current,
        status: "failed",
        dismissed: !!successor,
        authenticationBlocked,
        waitReason: null,
        error: message,
        endedAt: now(),
      });
      if (successor) {
        return;
      }
      await this.repository.saveSuppression({
        id: suppressionKey(current),
        memorySpaceId: current.memorySpaceId,
        fingerprint: current.fingerprint,
        reason: "failed",
      });
    });
  }

  private async queuedIn(spaceId: MemorySpaceId): Promise<VectorTask[]> {
    return (
      this.repository.listQueued?.(spaceId) ??
      (await this.repository.listTasks()).filter(
        (task) => task.status === "queued" && task.memorySpaceId === spaceId,
      )
    );
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.wakeRequested = true;
      return;
    }
    this.pumping = true;
    try {
      while (true) {
        if (!this.readEnabled() || this.readPaused()) {
          break;
        }
        const profile = this.embedding.getProfile();
        const current = this.currentSpaceId();
        // 未加载聊天没有可查询的在线内容，保留其队列，等该聊天再次激活。
        if (!current) {
          break;
        }
        const queued = (await this.queuedIn(current)).filter((task) => !task.requiresConfirmation);
        if (!profile || this.capacityBlocked || this.blocked.has(profile.version)) {
          const reason = !profile
            ? "等待向量连接"
            : (this.capacityBlocked ?? this.blocked.get(profile.version)!.message);
          await this.changeTasks(async () => {
            for (const task of queued) {
              if (task.waitReason === reason) {
                continue;
              }
              const row = await this.repository.getTask(task.id);
              if (row?.status === "queued") {
                await this.repository.saveTask({ ...row, waitReason: reason });
              }
            }
          });
          break;
        }
        if (this.backoff && this.backoff.until > Date.now()) {
          break;
        }
        const delayed = queued.find((task) => task.retryAt && task.retryAt > Date.now());
        if (delayed?.retryAt) {
          this.scheduleBackoff(delayed, delayed.retryAt);
          break;
        }
        queued.sort(compareQueued);
        const candidate = queued.find(
          (candidate) =>
            !candidate.predecessorId ||
            !queued.some((other) => other.id === candidate.predecessorId),
        );
        if (!candidate) {
          break;
        }
        if (candidate.memorySpaceId !== this.currentSpaceId()) {
          continue;
        }
        const matches = await this.matches(candidate);
        if (candidate.memorySpaceId !== this.currentSpaceId()) {
          continue;
        }
        if (!matches) {
          await this.finish(candidate, "obsolete", null);
          continue;
        }
        const controller = new AbortController();
        const task = await this.changeTasks(async () => {
          const currentTask = await this.repository.getTask(candidate.id);
          if (
            currentTask?.status !== "queued" ||
            currentTask.requiresConfirmation ||
            !this.readEnabled() ||
            this.readPaused() ||
            currentTask.memorySpaceId !== this.currentSpaceId()
          ) {
            return null;
          }
          if (currentTask.error) {
            return currentTask;
          }
          this.controllers.set(currentTask.id, controller);
          const running: VectorTask = {
            ...currentTask,
            status: "running",
            retryAt: undefined,
            waitReason: null,
            startedAt: now(),
          };
          await this.repository.saveTask(running);
          return running;
        });
        if (!task) {
          continue;
        }
        if (task.memorySpaceId !== this.currentSpaceId()) {
          this.controllers.delete(task.id);
          await this.interrupt(task);
          continue;
        }
        if (task.error) {
          await this.fail(task, new Error(task.error));
          continue;
        }
        // 暂停可能发生在 running 状态写入 IndexedDB 期间。
        if (this.readPaused()) {
          this.controllers.delete(task.id);
          await this.changeTasks(async () => {
            const currentTask = await this.repository.getTask(task.id);
            if (currentTask?.status === "running") {
              await this.repository.saveTask({ ...currentTask, status: "queued", startedAt: null });
            }
          });
          continue;
        }
        const clearActivity = () => this.activity.set(null);
        try {
          if (!controller.signal.aborted) {
            this.activity.set(task.memorySpaceId);
            controller.signal.addEventListener("abort", clearActivity, { once: true });
          }
          const values = await this.embedding.embed(task.input, controller.signal);
          await this.changeTasks(async () => {
            const currentTask = await this.repository.getTask(task.id);
            if (!currentTask || currentTask.status !== "running") {
              return;
            }
            if (task.memorySpaceId !== this.currentSpaceId()) {
              return;
            }
            const matches = await this.matches(task);
            if (task.memorySpaceId !== this.currentSpaceId()) {
              return;
            }
            if (!matches) {
              await this.finishTask(task, "obsolete", null);
              return;
            }
            if (controller.signal.aborted) {
              return;
            }
            if (
              values.length === 0 ||
              values.some((value) => !Number.isFinite(value)) ||
              (task.dimensions > 0 && values.length !== task.dimensions)
            ) {
              throw new Error("向量响应维度或数值无效");
            }
            await this.repository.saveVector({
              id: vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
              memorySpaceId: task.memorySpaceId,
              tableId: task.tableId,
              recordId: task.recordId,
              groupId: task.groupId,
              fingerprint: task.fingerprint,
              values,
              model: task.model,
              version: task.version,
              updatedAt: now(),
            });
            await this.finishTask(task, "succeeded", null);
            await this.repository.deleteSuppression(
              suppressionId(
                vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
                task.fingerprint,
              ),
            );
          });
        } catch (error) {
          if (!controller.signal.aborted) {
            await this.fail(task, error);
          }
        } finally {
          controller.signal.removeEventListener("abort", clearActivity);
          clearActivity();
          this.controllers.delete(task.id);
        }
      }
    } finally {
      this.pumping = false;
      if (this.wakeRequested) {
        this.wakeRequested = false;
        this.wakeQueue();
      }
    }
  }
}
