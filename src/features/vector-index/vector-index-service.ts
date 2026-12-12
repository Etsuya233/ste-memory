import { defaultIdFactory } from "../../common/id.ts";
import { TaskActivity } from "../task-activity.ts";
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
  private readonly blocked = new Map<string, string>();
  private capacityBlocked: string | null = null;
  private backgroundError: string | null = null;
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
      if (task.status === "running") {
        await this.repository.saveTask({
          ...task,
          status: "interrupted",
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
    options: { source: VectorTaskSource; force?: boolean; groupId?: string },
  ): Promise<VectorSubmissionResult> {
    await this.start();
    if (!this.readEnabled()) {
      return emptyResult();
    }
    const result = emptyResult();
    const counts = { ...result };
    for (const target of await this.targets(scope)) {
      if (options.groupId && options.groupId !== target.groupId) {
        continue;
      }
      if (
        target.status === "empty" ||
        target.status === "unavailable" ||
        target.status === "configuration_invalid"
      ) {
        counts.skipped++;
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
        (task) =>
          task.groupId === target.groupId &&
          task.fingerprint === target.fingerprint &&
          active.has(task.status),
      );
      const running = tasks.find((task) => task.status === "running");
      const queued = tasks.find((task) => task.status === "queued");
      if (options.force && running) {
        const successor = tasks.find((task) => task.predecessorId === running.id);
        if (successor) {
          counts.reused++;
          continue;
        }
        await this.createTask(target, options.source, true, running.id);
        counts.created++;
        continue;
      }
      if (queued) {
        const promoted = options.source === "manual" && queued.source === "automatic";
        await this.repository.saveTask({
          ...queued,
          source: promoted ? "manual" : queued.source,
          force: queued.force || !!options.force,
        });
        if (promoted) {
          counts.promoted++;
        } else {
          counts.reused++;
        }
        continue;
      }
      if (running) {
        if (options.source === "manual" && running.source === "automatic") {
          await this.repository.saveTask({ ...running, source: "manual" });
          counts.promoted++;
        } else {
          counts.reused++;
        }
        continue;
      }
      if (options.source === "manual") {
        await this.repository.deleteSuppression(suppressionId(id, target.fingerprint));
      }
      if (!options.force) {
        if (
          options.source === "automatic" &&
          (await this.repository.getSuppression(suppressionId(id, target.fingerprint)))
        ) {
          counts.skipped++;
          continue;
        }
        const cached = await this.repository.getVector(id);
        if (cached?.fingerprint === target.fingerprint) {
          counts.skipped++;
          continue;
        }
        const reusable = (await this.repository.listVectors(recordScope)).find(
          (vector) => vector.fingerprint === target.fingerprint,
        );
        if (reusable) {
          await this.repository.saveVector({ ...reusable, id, groupId: target.groupId });
          counts.skipped++;
          continue;
        }
      }
      await this.repository.deleteSuppression(suppressionId(id, target.fingerprint));
      await this.createTask(target, options.source, !!options.force, null);
      counts.created++;
    }
    this.wakeQueue();
    return counts;
  }

  async reconcile(scope: VectorScope): Promise<VectorSubmissionResult> {
    if (!this.readEnabled() || scope.memorySpaceId !== this.currentSpaceId()) {
      return emptyResult();
    }
    const tasks = await this.repository.listTasks();
    const missingRecords = new Map<string, VectorScope>();
    for (const task of tasks.filter((item) => this.inScope(item, scope))) {
      const record = await this.records.find(task.memorySpaceId, task.tableId, task.recordId);
      if (scope.memorySpaceId !== this.currentSpaceId()) {
        return emptyResult();
      }
      if (!record) {
        missingRecords.set(`${task.tableId}:${task.recordId}`, {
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
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
      const table = await this.tables.find(task.memorySpaceId, task.tableId);
      if (table && !table.vectorIndex?.enabled) {
        this.controllers.get(task.id)?.abort();
        await this.finish(task, "interrupted", null);
      } else if (!(await this.matches(task))) {
        await this.finish(task, "obsolete", null);
      }
    }
    const targets = await this.targets(scope);
    const available = new Map(
      targets.map((target) => [
        vectorId(target.record.memorySpaceId, target.table.id, target.record.id, target.groupId),
        target,
      ]),
    );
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
    for (const target of targets) {
      const id = vectorId(
        target.record.memorySpaceId,
        target.table.id,
        target.record.id,
        target.groupId,
      );
      if (
        existingVectors.some(
          (vector) => vector.id === id && vector.fingerprint === target.fingerprint,
        )
      ) {
        continue;
      }
      const reusable = existingVectors.find(
        (vector) =>
          vector.memorySpaceId === target.record.memorySpaceId &&
          vector.tableId === target.table.id &&
          vector.recordId === target.record.id &&
          vector.fingerprint === target.fingerprint,
      );
      if (reusable) {
        await this.repository.saveVector({ ...reusable, id, groupId: target.groupId });
      }
    }
    for (const vector of existingVectors) {
      const table = await this.tables.find(vector.memorySpaceId, vector.tableId);
      if (table && !table.vectorIndex?.enabled) {
        continue;
      }
      const target = available.get(vector.id);
      if (!target || target.status === "empty") {
        await this.repository.deleteVector(vector.id);
      }
    }
    let result = emptyResult();
    const tables = scope.tableId
      ? [await this.tables.find(scope.memorySpaceId, scope.tableId)]
      : await this.tables.list(scope.memorySpaceId);
    for (const table of tables) {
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
    for (const target of targets) {
      if (target.status === "empty") {
        summary.empty++;
      } else if (target.status === "configuration_invalid") {
        summary.invalid++;
      } else if (target.status === "too_long") {
        summary.tooLong++;
      } else if (target.status === "unavailable") {
        summary.unavailable++;
      } else if (
        vectors.some(
          (vector) =>
            vector.recordId === target.record.id && vector.fingerprint === target.fingerprint,
        )
      ) {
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
            task.status === "failed",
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
      connection: !profile
        ? "missing"
        : this.blocked.has(profile.version) || this.capacityBlocked
          ? "blocked"
          : "ready",
      error: profile
        ? (this.blocked.get(profile.version) ?? this.capacityBlocked ?? this.backgroundError)
        : "尚未配置向量连接",
    };
  }

  async listTasks(filters: VectorTaskFilters = {}): Promise<VectorTaskPage> {
    const all = await this.repository.listTasks();
    const search = filters.search?.trim().toLocaleLowerCase();
    const firstWaiting = all
      .filter((task) => task.status === "queued")
      .sort(
        (a, b) =>
          Number(b.source === "manual") - Number(a.source === "manual") ||
          Number(b.memorySpaceId === this.currentSpaceId()) -
            Number(a.memorySpaceId === this.currentSpaceId()) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      )[0];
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
      .map((task) =>
        task.status === "queued" && !task.waitReason && firstWaiting && task.id !== firstWaiting.id
          ? {
              ...task,
              waitReason:
                task.source !== firstWaiting.source
                  ? "等待手动优先任务"
                  : task.memorySpaceId !== firstWaiting.memorySpaceId
                    ? "等待当前空间同类任务"
                    : "等待先提交的任务",
            }
          : task,
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return {
      items: items.slice(filters.offset ?? 0, (filters.offset ?? 0) + (filters.limit ?? 50)),
      total: items.length,
      queued: all.filter((task) => task.status === "queued").length,
      running: all.filter((task) => task.status === "running").length,
      blocked: all.filter(
        (task) =>
          task.status === "queued" &&
          (!this.embedding.getProfile() ||
            this.capacityBlocked !== null ||
            this.blocked.has(task.version)),
      ).length,
    };
  }

  async cancel(id: string): Promise<boolean> {
    const task = await this.repository.getTask(id);
    if (!task || !active.has(task.status)) {
      return false;
    }
    this.controllers.get(id)?.abort();
    await this.finish(task, "cancelled", null);
    await this.repository.saveSuppression({
      id: suppressionId(
        vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
        task.fingerprint,
      ),
      memorySpaceId: task.memorySpaceId,
      fingerprint: task.fingerprint,
      reason: "cancelled",
    });
    return true;
  }
  async cancelMany(ids: readonly string[]): Promise<number> {
    let count = 0;
    for (const id of ids) {
      if (await this.cancel(id)) {
        count++;
      }
    }
    return count;
  }
  async retry(id: string): Promise<VectorSubmissionResult> {
    const task = await this.repository.getTask(id);
    if (!task || active.has(task.status)) {
      return emptyResult();
    }
    this.blocked.clear();
    this.capacityBlocked = null;
    const targets = await this.targets({
      memorySpaceId: task.memorySpaceId,
      tableId: task.tableId,
      recordId: task.recordId,
    });
    const current = targets.find((target) => target.groupId === task.groupId);
    if (current) {
      await this.repository.deleteSuppression(
        suppressionId(
          vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
          current.fingerprint,
        ),
      );
    }
    return this.submit(
      { memorySpaceId: task.memorySpaceId, tableId: task.tableId, recordId: task.recordId },
      { source: "manual", groupId: task.groupId, force: task.force },
    );
  }

  async clear(scope: VectorScope): Promise<void> {
    return this.changeTasks(() => this.clearInner(scope));
  }
  private async clearInner(scope: VectorScope): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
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
      await this.finish(task, "interrupted", null);
    }
  }
  async stop(scope: VectorScope): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
      this.controllers.get(task.id)?.abort();
      await this.finish(task, "interrupted", null);
    }
  }
  async purge(scope: VectorScope): Promise<void> {
    return this.changeTasks(() => this.purgeInner(scope));
  }
  private async purgeInner(scope: VectorScope): Promise<void> {
    for (const task of (await this.repository.listTasks()).filter(
      (task) => active.has(task.status) && this.inScope(task, scope),
    )) {
      this.controllers.get(task.id)?.abort();
    }
    await this.repository.deleteTasks(scope);
    await this.repository.deleteVectors(scope);
    await this.repository.deleteSuppressions(scope);
  }
  resumeConnection(): void {
    this.blocked.clear();
    this.capacityBlocked = null;
    this.backgroundError = null;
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
  ): Promise<void> {
    const profile = this.embedding.getProfile();
    if (!profile) {
      return;
    }
    const task: VectorTask = {
      id: this.createTaskId(),
      memorySpaceId: target.record.memorySpaceId,
      tableId: target.table.id,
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
      status: "queued",
      waitReason: null,
      error: target.error,
      createdAt: now(),
      startedAt: null,
      endedAt: null,
    };
    await this.repository.saveTask(task);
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
    await this.repository.saveTask({ ...current, status, error, waitReason: null, endedAt: now() });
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
        const queued = (await this.repository.listTasks()).filter(
          (task) => task.status === "queued" && task.memorySpaceId === current,
        );
        if (!profile || this.capacityBlocked || this.blocked.has(profile.version)) {
          const reason = !profile
            ? "等待向量连接"
            : (this.capacityBlocked ?? this.blocked.get(profile.version)!);
          await this.changeTasks(async () => {
            for (const task of queued) {
              const current = await this.repository.getTask(task.id);
              if (current?.status === "queued") {
                await this.repository.saveTask({ ...current, waitReason: reason });
              }
            }
          });
          break;
        }
        queued.sort(
          (a, b) =>
            Number(b.source === "manual") - Number(a.source === "manual") ||
            Number(b.memorySpaceId === current) - Number(a.memorySpaceId === current) ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        );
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
          await this.finish(task, "interrupted", null);
          continue;
        }
        if (task.error) {
          await this.finish(task, "failed", task.error);
          await this.repository.saveSuppression({
            id: suppressionId(
              vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
              task.fingerprint,
            ),
            memorySpaceId: task.memorySpaceId,
            fingerprint: task.fingerprint,
            reason: "failed",
          });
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
          const currentTask = await this.repository.getTask(task.id);
          if (!currentTask || currentTask.status !== "running") {
            continue;
          }
          const message = error instanceof Error ? error.message : String(error);
          await this.finish(task, "failed", message);
          await this.repository.saveSuppression({
            id: suppressionId(
              vectorId(task.memorySpaceId, task.tableId, task.recordId, task.groupId),
              task.fingerprint,
            ),
            memorySpaceId: task.memorySpaceId,
            fingerprint: task.fingerprint,
            reason: "failed",
          });
          if (error instanceof VectorEmbeddingRequestError && error.global) {
            if (error.category === "capacity") {
              this.capacityBlocked = message;
            } else {
              this.blocked.set(profile.version, message);
            }
          }
          if (/QuotaExceededError|存储容量/i.test(message)) {
            this.capacityBlocked = message;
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
