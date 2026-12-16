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
import type { VectorTask } from "../../../features/vector-index/types.ts";
import { projectVectorQueue } from "../../../features/vector-index/vector-queue.ts";
import type { MemorySpaceId, MemoryTableId } from "../../../features/memory/index.ts";
import {
  followRetries,
  retryFeedback,
  type VectorFeedback,
} from "../../models/tasks/vector-feedback.ts";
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
  vector: Pick<
    VectorIndexService,
    "listTasks" | "cancelMany" | "retry" | "queueBlock" | "resumeConnection"
  >;
  clearVectorHistory: () => Promise<number>;
  vectorCoverage: (
    spaceId: MemorySpaceId,
    tableId: MemoryTableId,
  ) => Promise<{ ready: number; vectors: number; empty: number }>;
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
  vectorsLoaded: boolean;
  taskTab: "fill" | "vector";
  vectorTableId: MemoryTableId | null;
  vectorHistory: readonly VectorTask[];
  vectorBlock: string | null;
  vectorFeedback: readonly VectorFeedback[];
  vectorQueuePaused: boolean;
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
  vectorsLoaded: false,
  taskTab: "fill",
  vectorTableId: null,
  vectorHistory: [],
  vectorBlock: null,
  vectorFeedback: [],
  vectorQueuePaused: false,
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
  private contextVersion = 0;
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
    this.contextVersion++;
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
      const { context, taskTab } = this.state;
      if (!context) {
        return;
      }
      const token = this.generation;
      this.publish({ loading: true });
      try {
        this.services.assertContext(context);
        if (taskTab === "vector") {
          const { items } = await this.services.vector.listTasks({
            limit: Number.MAX_SAFE_INTEGER,
          });
          if (token === this.generation) {
            this.services.assertContext(context);
            this.publish({
              ...projectVectorQueue(items, context.spaceId),
              vectorsLoaded: true,
              vectorFeedback: this.state.busy
                ? this.state.vectorFeedback
                : followRetries(this.state.vectorFeedback, items),
              vectorQueuePaused: this.services.settings.read().vectorQueuePaused,
              vectorBlock: this.services.vector.queueBlock(),
              loading: false,
              loadError: null,
            });
          }
          continue;
        }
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
        ]);
        const [pendingResult, historyResult, ledgerResult] = results;
        if (pendingResult.status === "rejected") {
          throw pendingResult.reason;
        }
        if (historyResult.status === "rejected") {
          throw historyResult.reason;
        }
        if (ledgerResult.status === "rejected") {
          throw ledgerResult.reason;
        }
        const pending = pendingResult.value;
        const history = historyResult.value;
        const ledger = ledgerResult.value;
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
  setTaskTab = (taskTab: TasksSnapshot["taskTab"]) => {
    if (this.state.taskTab === taskTab) {
      return;
    }
    this.generation++;
    this.publish({
      taskTab,
      vectorTableId: null,
      notice: null,
      error: null,
      loadError: null,
      loading: true,
    });
    if (this.active) {
      void this.refresh();
    }
  };
  openVector = (tableId?: MemoryTableId) => {
    this.setTaskTab("vector");
    this.publish({ vectorTableId: tableId ?? null });
  };
  vectorCoverage = async (tableId: MemoryTableId) => {
    const { context } = this.state;
    if (!context) {
      throw new Error("请先打开对话");
    }
    this.services.assertContext(context);
    const result = await this.services.vectorCoverage(context.spaceId, tableId);
    this.services.assertContext(context);
    return result;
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
  async perform(
    action: (context: RecordsContext) => Promise<unknown>,
    notice: string | (() => string | null),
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
      result = { notice: typeof notice === "function" ? notice() : notice };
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
      // 操作前发起的轮询可能尚未返回，不能用旧快照判定新执行已被删除。
      if (this.state.taskTab === "vector") {
        this.generation++;
      }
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
  dismissVectorFeedback = () => this.publish({ vectorFeedback: [] });
  clearVectorHistory = () =>
    this.perform(async (context) => {
      await this.services.clearVectorHistory();
      if (this.state.context && scopeKey(context) === scopeKey(this.state.context)) {
        this.publish({
          vectorFeedback: this.state.vectorFeedback.filter(
            (item) => item.status === "queued" || item.status === "running",
          ),
        });
      }
    }, "已清空本机向量任务历史");
  resumeVectorQueue = () =>
    this.perform(() => this.services.vector.resumeConnection(), "正在重新检查队列");
  vectorAction = (ids: readonly string[], action: "cancel" | "retry") => {
    let notice: string | null = null;
    return this.perform(
      async (context) => {
        if (action === "cancel") {
          const count = await this.services.vector.cancelMany(ids);
          notice = count ? "已取消 " + count + " 个执行请求" : "任务已结束，无需取消";
          return;
        }
        const matches = new Map(this.state.vectors.map((row) => [row.id, row]));
        const selected = [...new Set(ids)].map((id) => {
          const row = matches.get(id);
          if (!row) {
            throw new Error("任务列表已变化，请重新选择");
          }
          if (
            row.memorySpaceId !== context.spaceId ||
            (row.status !== "failed" && !row.requiresConfirmation)
          ) {
            throw new Error("请在对应对话中重试仍需处理的任务");
          }
          return row;
        });
        const progress: VectorFeedback[] = selected.map((row) => ({
          id: row.id,
          label:
            (row.tableName ?? row.tableId) +
            " / " +
            (row.recordDisplayText || row.recordId) +
            " · " +
            row.groupName,
          status: "checking",
          message: "正在检查",
        }));
        const version = this.contextVersion;
        const pending = this.state.vectorFeedback.filter(
          (item) => item.status === "queued" || item.status === "running",
        );
        this.publish({ vectorFeedback: [...progress, ...pending] });
        let resumeConnection = true;
        for (const entry of progress) {
          this.services.assertContext(context);
          let next: VectorFeedback;
          try {
            const result = await this.services.vector.retry(entry.id, { resumeConnection });
            if (result.taskId) {
              resumeConnection = false;
            }
            next = retryFeedback(entry, result);
          } catch (error) {
            next = {
              ...entry,
              status: "failed",
              message: error instanceof Error ? error.message : String(error),
            };
          }
          if (version !== this.contextVersion) {
            notice = "对话已切换，请在队列或历史中查看已提交的任务";
            return;
          }
          this.publish({
            vectorFeedback: this.state.vectorFeedback
              .filter((item) => item === entry || item.id !== next.id)
              .map((item) => (item === entry ? next : item)),
          });
        }
      },
      () => notice,
    );
  };
}
