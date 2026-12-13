import type { FillTaskService } from "../../../features/fill-tasks/fill-task-service.ts";
import type { FillTaskTraceStore } from "../../../features/fill-tasks/fill-task-trace.ts";
import type { AutoFillService } from "../../../features/fill-tasks/auto-fill-service.ts";
import type {
  FillTaskView,
  FloorFillStatus,
  FloorLedgerEntry,
} from "../../../features/fill-tasks/fill-task.ts";
import type { VectorIndexService } from "../../../features/vector-index/vector-index-service.ts";
import type { SettingsService } from "../../../features/settings/settings-service.ts";
import type {
  VectorTask,
  VectorTaskStatus,
  VectorTaskSource,
} from "../../../features/vector-index/types.ts";
import {
  buildCoverageViewModel,
  type CoverageViewModel,
  validateFloorRange,
  validateBlockSize,
} from "../../models/tasks/task-panel-model.ts";
import type { RecordsContext } from "../records-workspace.ts";
import { MemoryCommitPersistenceError } from "../../../features/memory/index.ts";

export interface TasksChatConfigServices {
  readCleaningSelection: () => string | undefined;
  writeCleaningSelection: (ruleId: string | undefined) => void;
  readAgentPresetOverride: () => string | undefined;
  writeAgentPresetOverride: (presetId: string | undefined) => void;
}
export interface TasksServices {
  tasks: Pick<
    FillTaskService,
    | "pendingTasks"
    | "recentTasks"
    | "ledgerStatuses"
    | "markFloorStatuses"
    | "submit"
    | "submitInit"
    | "cancel"
    | "retryCurrentRequest"
  >;
  trace: Pick<FillTaskTraceStore, "get" | "subscribe" | "runIds">;
  retryFillTaskManually: AutoFillService["retryTaskManually"];
  vector: Pick<VectorIndexService, "listTasks" | "cancel" | "cancelMany" | "retry">;
  settings: Pick<SettingsService, "read" | "setVectorQueuePaused">;
  chatConfig: TasksChatConfigServices;
  messageCount: () => number;
  assertContext: (context: RecordsContext) => void;
}
interface FillRangeDraft {
  readonly from: string;
  readonly to: string;
  readonly block: string;
}

export interface TasksSnapshot {
  context: RecordsContext | null;
  pending: readonly FillTaskView[];
  history: readonly FillTaskView[];
  ledger: readonly FloorLedgerEntry[];
  messageCount: number;
  coverage: CoverageViewModel | null;
  fillDraft: FillRangeDraft | null;
  vectors: readonly VectorTask[];
  vectorTotal: number;
  vectorPage: number;
  vectorQueuePaused: boolean;
  vectorQueued: number;
  vectorRunning: number;
  status: VectorTaskStatus | "";
  source: VectorTaskSource | "";
  selected: readonly string[];
  draft: string;
  /** 当前对话的清洗规则选择；undefined = 不使用清洗规则。 */
  cleaningSelection?: string;
  /** 当前对话的 Agent 预设覆盖；undefined = 跟随全局活动预设。 */
  agentPresetOverride?: string;
  configError: string | null;
  configNotice: string | null;
  busy: boolean;
  loading: boolean;
  error: string | null;
  loadError: string | null;
  notice: string | null;
}
const empty = (): TasksSnapshot => ({
  context: null,
  pending: [],
  history: [],
  ledger: [],
  messageCount: 0,
  coverage: null,
  fillDraft: null,
  vectors: [],
  vectorTotal: 0,
  vectorPage: 0,
  vectorQueuePaused: false,
  vectorQueued: 0,
  vectorRunning: 0,
  status: "",
  source: "",
  selected: [],
  draft: "",
  configError: null,
  configNotice: null,
  busy: false,
  loading: false,
  error: null,
  loadError: null,
  notice: null,
});

// 默认范围跟随覆盖条的第一段未计划楼层，只有用户编辑过的范围才跨轮询和切页保留。
export function resolveFillRange(state: TasksSnapshot, defaultBlock: string): FillRangeDraft {
  if (state.fillDraft) {
    return state.fillDraft;
  }
  const first = state.coverage?.runs.find((run) => run.status === "untracked");
  return {
    from: first ? String(first.from) : "",
    to: first ? String(first.to) : "",
    block: defaultBlock,
  };
}

function scopeKey(context: RecordsContext) {
  return JSON.stringify([context.chatKey, context.spaceId]);
}

export class TasksWorkspace {
  private state = empty();
  private listeners = new Set<() => void>();
  private drafts = new Map<string, string>();
  private fillDrafts = new Map<string, FillRangeDraft>();
  private pendingOperations = new Set<string>();
  private generation = 0;
  private pollVersion = 0;
  private reading: Promise<void> | null = null;
  private requested = false;
  private active = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly services: TasksServices;
  constructor(services: TasksServices) {
    this.services = services;
  }
  getSnapshot = () => this.state;
  // 流式增量只刷新消费执行过程的组件，不触发任务列表与楼层台账的重新读取。
  subscribeTrace = (listener: () => void, runId?: string) => {
    const context = this.state.context;
    return this.services.trace.subscribe(
      listener,
      context && runId ? { spaceId: context.spaceId, runId } : undefined,
    );
  };
  getTrace = (runId: string) => {
    const context = this.state.context;
    return context ? this.services.trace.get(context.spaceId, runId) : undefined;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  hasUnsavedChanges = () => this.state.draft.length > 0 || [...this.drafts.values()].some(Boolean);
  private publish(patch: Partial<TasksSnapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  private readChatConfig() {
    return {
      cleaningSelection: this.services.chatConfig.readCleaningSelection(),
      agentPresetOverride: this.services.chatConfig.readAgentPresetOverride(),
    };
  }
  setContext(context: RecordsContext | null) {
    if (
      context?.chatKey === this.state.context?.chatKey &&
      context?.spaceId === this.state.context?.spaceId
    ) {
      this.publish({
        context,
        ...(context ? this.readChatConfig() : {}),
        configError: null,
        configNotice: null,
      });
      return;
    }
    this.generation++;
    this.state = {
      ...empty(),
      context,
      vectorQueuePaused: this.services.settings.read().vectorQueuePaused,
      ...(context ? this.readChatConfig() : {}),
      busy: context ? this.pendingOperations.has(scopeKey(context)) : false,
      draft: context ? (this.drafts.get(scopeKey(context)) ?? "") : "",
      fillDraft: context ? (this.fillDrafts.get(scopeKey(context)) ?? null) : null,
    };
    this.publish({});
    if (this.active && !document.hidden) {
      void this.refresh();
    }
  }
  private saveChatConfig(write: () => void, notice: string) {
    const context = this.state.context;
    if (!context) {
      return;
    }
    try {
      this.services.assertContext(context);
      write();
      this.publish({
        ...this.readChatConfig(),
        configNotice: notice,
        configError: null,
      });
    } catch (error) {
      this.publish({
        configNotice: null,
        configError: error instanceof Error ? error.message : String(error),
      });
    }
  }
  updateCleaningSelection = (ruleId: string | undefined) =>
    this.saveChatConfig(
      () => this.services.chatConfig.writeCleaningSelection(ruleId),
      "当前对话的清洗规则已保存",
    );
  updateAgentPresetOverride = (presetId: string | undefined) =>
    this.saveChatConfig(
      () => this.services.chatConfig.writeAgentPresetOverride(presetId),
      "当前对话的 Agent 预设已保存",
    );
  setDraft = (draft: string) => {
    const context = this.state.context;
    if (!context) {
      throw new Error("请先打开对话");
    }
    this.drafts.set(scopeKey(context), draft);
    this.publish({ draft });
  };
  setFillDraft = (fillDraft: FillRangeDraft) => {
    const context = this.state.context;
    if (context) {
      this.fillDrafts.set(scopeKey(context), fillDraft);
      this.publish({ fillDraft });
    }
  };
  discard = () => this.setDraft("");
  startPolling = () => {
    this.active = true;
    this.publish({ coverage: null });
    let pollToken = ++this.pollVersion;
    const tick = async () => {
      const tickToken = pollToken;
      if (!this.active || document.hidden) {
        return;
      }
      await this.refresh();
      if (tickToken === this.pollVersion && this.active && !document.hidden) {
        this.timer = setTimeout(() => void tick(), 1000);
      }
    };
    const visibility = () => {
      clearTimeout(this.timer);
      pollToken = ++this.pollVersion;
      this.generation++;
      this.requested = false;
      if (!document.hidden) {
        this.publish({ coverage: null });
        void tick();
      }
    };
    document.addEventListener("visibilitychange", visibility);
    void tick();
    return () => {
      this.active = false;
      this.pollVersion++;
      this.generation++;
      this.requested = false;
      clearTimeout(this.timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  };
  refresh = (): Promise<void> => {
    this.requested = true;
    if (this.reading) {
      return this.reading;
    }
    this.reading = this.readLoop().finally(() => {
      this.reading = null;
    });
    return this.reading;
  };
  private async readLoop() {
    while (this.requested) {
      this.requested = false;
      const { context, status, source, vectorPage } = this.state;
      if (!context) {
        return;
      }
      const token = this.generation;
      this.publish({ loading: true });
      try {
        this.services.assertContext(context);
        const messageCount = this.services.messageCount();
        const results = await Promise.allSettled([
          this.services.tasks.pendingTasks(context.spaceId),
          this.services.tasks.recentTasks(
            context.spaceId,
            100,
            this.services.trace.runIds(context.spaceId),
          ),
          messageCount
            ? this.services.tasks.ledgerStatuses(context.spaceId, 0, messageCount - 1)
            : Promise.resolve([]),
          this.services.vector.listTasks({
            memorySpaceId: context.spaceId,
            statuses: status ? [status] : undefined,
            source: source || undefined,
            offset: vectorPage * 30,
            limit: 30,
          }),
        ]);
        const [pendingResult, historyResult, ledgerResult, vectorsResult] = results;
        if (pendingResult.status === "rejected") {
          throw pendingResult.reason;
        }
        if (historyResult.status === "rejected") {
          throw historyResult.reason;
        }
        if (ledgerResult.status === "rejected") {
          throw ledgerResult.reason;
        }
        if (vectorsResult.status === "rejected") {
          throw vectorsResult.reason;
        }
        const pending = pendingResult.value;
        const history = historyResult.value;
        const ledger = ledgerResult.value;
        const vectors = vectorsResult.value;
        if (token === this.generation) {
          this.publish({
            pending,
            history,
            ledger,
            messageCount,
            coverage: buildCoverageViewModel({
              ledger,
              chatLength: messageCount,
              activeRange: undefined,
              plannedRanges: pending.filter(
                (task) =>
                  task.kind === "floor" && (task.status === "queued" || task.status === "running"),
              ),
            }),
            vectors: vectors.items,
            vectorTotal: vectors.total,
            vectorQueuePaused: this.services.settings.read().vectorQueuePaused,
            vectorQueued: vectors.queued,
            vectorRunning: vectors.running,
            selected: this.state.selected.filter((id) => vectors.items.some((t) => t.id === id)),
            ...this.readChatConfig(),
            loading: false,
            loadError: null,
          });
        }
      } catch (error) {
        if (token === this.generation) {
          this.publish({
            loading: false,
            loadError: error instanceof Error ? error.message : String(error),
            coverage: null,
          });
        }
      }
    }
  }
  setFilters = (
    status: TasksSnapshot["status"],
    source: TasksSnapshot["source"],
    vectorPage = 0,
  ) => {
    this.generation++;
    this.publish({ status, source, vectorPage, selected: [] });
    void this.refresh();
  };
  setVectorQueuePaused = (paused: boolean) => {
    try {
      this.services.settings.setVectorQueuePaused(paused);
      this.publish({
        vectorQueuePaused: this.services.settings.read().vectorQueuePaused,
        error: null,
      });
      void this.refresh();
    } catch (error) {
      this.publish({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  select = (id: string, checked: boolean) =>
    this.publish({
      selected: checked
        ? [...new Set([...this.state.selected, id])]
        : this.state.selected.filter((value) => value !== id),
    });
  async perform(
    action: (context: RecordsContext) => Promise<unknown>,
    notice: string,
    options: { surfaceError?: boolean } = {},
  ): Promise<{ ok: true; error: null } | { ok: false; error: string }> {
    const context = this.state.context;
    if (!context) {
      return { ok: false, error: "请先打开对话" };
    }
    const key = scopeKey(context);
    if (this.pendingOperations.has(key)) {
      return { ok: false, error: "任务正在处理中，请稍候" };
    }
    this.pendingOperations.add(key);
    this.publish({ busy: true, error: null, notice: null });
    let result: Partial<TasksSnapshot>;
    let failure: string | null = null;
    try {
      this.services.assertContext(context);
      await action(context);
      result = { notice };
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      result = { error: options.surfaceError === false ? null : failure };
    } finally {
      this.pendingOperations.delete(key);
    }
    if (
      this.state.context?.chatKey === context.chatKey &&
      this.state.context.spaceId === context.spaceId
    ) {
      this.publish({ ...result, busy: false });
      if (this.active && !document.hidden) {
        void this.refresh();
      }
    }
    return failure === null ? { ok: true, error: null } : { ok: false, error: failure };
  }
  submitFloors = (from: string, to: string, block: string) =>
    this.perform(
      async (context) => {
        const range = validateFloorRange(from, to, this.services.messageCount());
        const size = validateBlockSize(block);
        if (range.kind === "error") {
          throw new Error(range.message);
        }
        if (size.kind === "error") {
          throw new Error(size.message);
        }
        if (!this.state.coverage) {
          throw new Error("楼层进度尚未就绪，请稍后再试");
        }
        const submitted = this.state.fillDraft;
        await this.services.tasks.submit({
          memorySpaceId: context.spaceId,
          from: range.from,
          to: range.to,
          blockSize: size.value,
        });
        const key = scopeKey(context);
        if (this.fillDrafts.get(key) === submitted) {
          this.fillDrafts.delete(key);
        }
        if (this.state.context && scopeKey(this.state.context) === key) {
          // 入队前开始的轮询可能还看不到新任务，等提交后的刷新再推荐下一段。
          this.generation++;
          this.publish({ coverage: null, fillDraft: this.fillDrafts.get(key) ?? null });
        }
      },
      "填表任务已加入队列",
      // 提交流程在确认弹窗内展示失败原因，避免弹窗关闭后才发现错误。
      { surfaceError: false },
    );
  markFloors = (from: string, to: string, status: FloorFillStatus) =>
    this.perform(
      async (context) => {
        const range = validateFloorRange(from, to, this.services.messageCount());
        if (range.kind === "error") {
          throw new Error(range.message);
        }
        try {
          await this.services.tasks.markFloorStatuses(
            context.spaceId,
            range.from,
            range.to,
            status,
          );
        } catch (cause) {
          // 台账已随记忆提交时保留提交结果；宿主保存失败由顶部统一状态提供重试。
          if (!(cause instanceof MemoryCommitPersistenceError)) {
            throw cause;
          }
        }
      },
      "楼层进度已提交，保存状态见工作台顶部",
      { surfaceError: false },
    );
  submitInit = () => {
    const text = this.state.draft;
    return this.perform(async (context) => {
      if (!text.trim()) {
        throw new Error("请输入初始化文本");
      }
      await this.services.tasks.submitInit({ memorySpaceId: context.spaceId, text });
      const key = scopeKey(context);
      if (this.drafts.get(key) === text) {
        this.drafts.delete(key);
        if (
          this.state.context?.chatKey === context.chatKey &&
          this.state.context.spaceId === context.spaceId
        ) {
          this.publish({ draft: "" });
        }
      }
    }, "初始化任务已加入队列");
  };
  retryCurrentRequest = async (runId: string) => {
    await this.perform(
      (context) => this.services.tasks.retryCurrentRequest(context.spaceId, runId),
      "已请求重试",
    );
  };
  fillAction = (id: string, action: "cancel" | "retry") =>
    this.perform(
      (context) =>
        action === "cancel"
          ? this.services.tasks.cancel(context.spaceId, id)
          : this.services.retryFillTaskManually(context.spaceId, id),
      action === "cancel" ? "任务已取消" : "任务已重新提交",
    );
  vectorAction = (ids: readonly string[], action: "cancel" | "retry") =>
    this.perform(
      async (context) => {
        if (
          ids.some(
            (id) =>
              !this.state.vectors.some(
                (task) => task.id === id && task.memorySpaceId === context.spaceId,
              ),
          )
        ) {
          throw new Error("任务列表已变化，请重新选择");
        }
        if (action === "cancel") {
          await this.services.vector.cancelMany(ids);
        } else {
          for (const id of ids) {
            this.services.assertContext(context);
            await this.services.vector.retry(id);
          }
        }
      },
      action === "cancel" ? "已处理取消请求" : "已处理重试请求",
    );
}
