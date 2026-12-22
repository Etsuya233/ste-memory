import type { MemorySpaceId } from "../memory/index.ts";

/**
 * 填表任务领域类型与端口（ticket 13）。
 *
 * 状态机：queued → running → succeeded / failed / interrupted。失败与对话切换可阻塞队列。
 * - idle：无任务行（未提交过 / 全部终态）；
 * - running：任务已提交、后台块循环执行中；
 * - running → succeeded / failed：自然完成 / 块失败（携带可读错误信息）；
 * - running → interrupted：用户取消（中止并回滚后落库）或
 *   页面/浏览器重开（启动标记，不自动重放）。
 *
 * 楼层进度台账：按（记忆空间, 同步楼层）记录 processed / error 行，
 * **untracked = 无行**（消息全文不落库，楼层范围随时从 ST 对话实时读取；
 * api 的 untracked 是消息表的默认状态，本实现不物化）。块成功 markProcessed、
 * 块失败 markError（与 api 的 markProcessed/markError 同语义），
 * 触发 UI 的「未处理范围」与覆盖视图（14）都从台账计算。
 */

export type FillTaskStatus = "queued" | "running" | "succeeded" | "failed" | "interrupted";

/** 终态：执行循环已结束；blocksQueue 为 true 时仍保留在队列中等待处理。 */
export const FILL_TASK_TERMINAL_STATUSES = [
  "succeeded",
  "failed",
  "interrupted",
] as const satisfies readonly FillTaskStatus[];

export function isFillTaskTerminal(status: FillTaskStatus): boolean {
  return (FILL_TASK_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * 填表任务类型：
 * - floor：楼层填表任务，输入 = 同步楼层消息（ticket 13，默认）；
 * - init：初始化填表任务，输入 = 用户初始化文本框内容（initText），无楼层、
 *   无台账、单块执行；与楼层任务共享单空间单活动任务守卫。
 * 判别联合：kind=init 必有 initText（无防御性兜底）。
 */
export type FillTaskKind = "floor" | "init";

/** 已进入提交保存的批次输入；nextFrom 为 null 表示初始化或最后一批。 */
export interface FillTaskBatchResult {
  readonly from: number;
  readonly to: number;
  readonly floors: readonly number[];
  readonly nextFrom: number | null;
}

interface FillTaskBase {
  /** 进入 SQL 提交的批次归属；任务历史失败时按权威进度续跑，初始化须人工核对。 */
  readonly pendingCommit?: FillTaskBatchResult;
  /** 最近已提交批次后的继续位置；null 表示全部批次已提交。 */
  readonly nextFrom?: number | null;
  readonly automatic?: boolean;
  /** 持久化的入队序号；同空间内递增，重试沿用原位置。 */
  readonly queuePosition?: number;
  /** 失败或切换对话后阻塞队列，直到重试或取消。 */
  readonly blocksQueue?: boolean;
  readonly retryPolicy?: { readonly retries: number; readonly delaySeconds: number };
  readonly interruptionReason?: "chat-changed";
  readonly runId: string;
  readonly memorySpaceId: MemorySpaceId;
  /**
   * 楼层范围（闭区间；同步楼层 = ST 消息数组下标，0 基，ADR 0003）。
   * init 任务写入占位值（0–0），不参与语义。
   */
  readonly from: number;
  readonly to: number;
  readonly blockSize: number;
  /** 对话身份快照（ST chatId；未保存对话为 null）：块开始前检测对话切换。 */
  readonly chatId: string | null;
  readonly status: FillTaskStatus;
  /** 失败原因，或刷新后保存结果未确认的提示。 */
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type FillTask =
  | (FillTaskBase & { readonly kind: "floor"; readonly initText: null })
  | (FillTaskBase & { readonly kind: "init"; readonly initText: string });

/** 任务视图：任务行 + 实时已处理计数（台账 processed 楼层数）+ 范围总楼层数。 */
export type FillTaskView = FillTask & {
  readonly processedCount: number;
  readonly totalCount: number;
  readonly phase?: "running" | "saving";
  readonly retryState?: FillTaskRetryState;
};

export type FillTaskAction =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: "saving" | "not-retryable" | "review-required" | "finished";
      readonly message: string;
    };

/** 页面和命令入口共用；已经进入提交的初始化任务需要核对，不能重放模型。 */
export function fillTaskActions(task: FillTask & { readonly phase?: "running" | "saving" }): {
  readonly cancel: FillTaskAction;
  readonly retry: FillTaskAction;
} {
  const cancel: FillTaskAction =
    task.phase === "saving"
      ? { allowed: false, code: "saving", message: "批次正在保存，请等待完成" }
      : task.status === "queued" || task.status === "running" || task.blocksQueue
        ? { allowed: true }
        : { allowed: false, code: "finished", message: "任务已结束且未阻塞队列" };
  const retry: FillTaskAction =
    task.status !== "failed" && task.status !== "interrupted"
      ? { allowed: false, code: "not-retryable", message: "仅失败或中断任务可以重试" }
      : task.kind === "init" && (task.pendingCommit !== undefined || task.nextFrom === null)
        ? {
            allowed: false,
            code: "review-required",
            message: "初始化批次已进入提交，请先核对记忆结果，取消任务可释放队列",
          }
        : { allowed: true };
  return { cancel, retry };
}

interface FillRequestFailure {
  readonly from: number;
  readonly to: number;
  readonly errorMessage: string;
}

/** 仅在当前运行中存在。两种等待都保留批次事务，继续时只重发失败请求。 */
export type FillTaskRetryState = FillRequestFailure &
  (
    | {
        readonly mode: "automatic";
        readonly attempt: number;
        readonly maxAttempts: number;
        readonly retryAt: number;
      }
    | { readonly mode: "manual" }
  );

/** 楼层填表状态（语义与 api SourceMessageStatusValue 一致）。 */
export type FloorFillStatus = "untracked" | "processed" | "error";

export interface FloorLedgerEntry {
  readonly floor: number;
  readonly status: FloorFillStatus;
}

/** 填表任务消息来源：同步楼层（ST 消息数组下标）到消息原文的只读映射。 */
export interface FillSourceMessage {
  readonly floor: number;
  /** 消息正文原文（ST mes 字段，含格式化标记；清洗由 service 层套用，ADR 0011） */
  readonly content: string;
  /** 发送者名（角色名 / 用户侧显示名；缺失为空串） */
  readonly name: string;
  /** 来源层附带的填表处理选项；缺省时按不清洗处理。 */
  readonly options?: {
    /** 是否允许套用清洗规则；缺省 false。AI 输出为 true，用户/系统消息与初始化文本为 false。 */
    readonly needCleaning?: boolean;
  };
}

export interface FillTaskSource {
  /** 当前对话消息总数（楼层上限 = chatLength - 1） */
  chatMessageCount(): number;
  /** 当前对话身份（ST chatId；未保存对话为 undefined）——块开始前对话切换检测 */
  chatId(): string | undefined;
  /** 闭区间 [from, to] 内的消息（楼层升序；越界/缺失楼层跳过——漂移接受，ADR 0003） */
  messagesInRange(from: number, to: number): readonly FillSourceMessage[];
}

export interface FloorLedgerRepository {
  /** 块成功：把楼层标记为 processed（覆盖既有 error，可重试语义）。 */
  markProcessed(memorySpaceId: MemorySpaceId, floors: readonly number[]): Promise<void>;
  /** 块失败：把出错块楼层标记为 error（最后一次运行出错，可重试）。 */
  markError(memorySpaceId: MemorySpaceId, floors: readonly number[]): Promise<void>;
  /** 闭区间 [from, to] 内全部楼层状态（无行 = untracked），floor 升序。 */
  statuses(
    memorySpaceId: MemorySpaceId,
    from: number,
    to: number,
  ): Promise<readonly FloorLedgerEntry[]>;
  /** 闭区间 [from, to] 内已 processed 楼层数（任务轮询进度）。 */
  processedCount(memorySpaceId: MemorySpaceId, from: number, to: number): Promise<number>;
  /** 闭区间 [from, to] 内删除全部台账行（目标 untracked 语义；不存在的行不报错）。 */
  deleteStatuses(memorySpaceId: MemorySpaceId, from: number, to: number): Promise<void>;
  /** 清除空间记录/重置空间（spec reset-space）：删除该空间全部台账行。 */
  clear(memorySpaceId: MemorySpaceId): Promise<void>;
}

export interface FillTaskRepository {
  create(task: FillTask): Promise<void>;
  /** 原子分配队列位置并创建；重试替换阻塞项时沿用其位置。 */
  enqueue(task: FillTask, replaces?: string): Promise<FillTask>;
  pending(memorySpaceId: MemorySpaceId): Promise<readonly FillTask[]>;
  /** 提交前记录批次归属；SQL失败时撤销，SQL提交后更新任务执行位置。 */
  beginBatchCommit(runId: string, batch: FillTaskBatchResult): Promise<boolean>;
  abandonBatchCommit(runId: string, batch: FillTaskBatchResult): Promise<void>;
  completeBatchCommit(runId: string, batch: FillTaskBatchResult): Promise<FillTask | undefined>;
  markRunning(runId: string): Promise<boolean>;
  release(runId: string): Promise<void>;
  interruptPending(memorySpaceId: MemorySpaceId): Promise<readonly FillTask[]>;
  /** 当前 running 任务；无则 undefined。 */
  findActive(memorySpaceId: MemorySpaceId): Promise<FillTask | undefined>;
  find(runId: string): Promise<FillTask | undefined>;
  /** 仅 running → succeeded；状态不允许时返回 false（取消竞态兜底，不覆盖中断）。 */
  markSucceeded(runId: string): Promise<boolean>;
  /** 仅 running → failed（携带可读错误信息）；状态不允许时返回 false。 */
  markFailed(runId: string, errorMessage: string): Promise<boolean>;
  /** queued / running → interrupted（用户取消）；状态不允许时返回 false。 */
  markInterrupted(runId: string, reason?: "chat-changed"): Promise<boolean>;
  /** 启动时把 running 任务标记 interrupted 并阻塞，queued 任务保留，
   *  并返回被中断的任务行（调用方据其写入中断结束日志）。 */
  markInterruptedOnStartup(spaceId: MemorySpaceId): Promise<readonly FillTask[]>;
  /** 最近任务按创建时间倒序排列；同空间中指定的任务即使超出上限也一并返回。 */
  listRecent(
    memorySpaceId: MemorySpaceId,
    limit: number,
    includeRunIds?: readonly string[],
  ): Promise<readonly FillTask[]>;
  /** 清除空间记录/重置空间（spec reset-space）：删除该空间全部任务行（含历史条目）。 */
  clear(memorySpaceId: MemorySpaceId): Promise<void>;
}

/** 提交冲突：该记忆空间已有非终态任务（守卫，失败原因可读）。 */
export class FillTaskConflictError extends Error {
  readonly task: FillTask;

  constructor(task: FillTask) {
    super(`该记忆空间已有待处理的填表任务（${task.runId}），请等待其结束或取消后重试`);
    this.name = "FillTaskConflictError";
    this.task = task;
  }
}

/** 任务不存在或不属于该记忆空间。 */
export class FillTaskNotFoundError extends Error {
  constructor() {
    super("填表任务不存在");
    this.name = "FillTaskNotFoundError";
  }
}

/** 当前状态不允许该操作（如取消已终态任务）。 */
export class FillTaskStateError extends Error {
  readonly task: FillTask;

  constructor(task: FillTask) {
    super(`当前任务状态（${task.status}）不允许该操作`);
    this.name = "FillTaskStateError";
    this.task = task;
  }
}

/** 楼层范围/分块参数无效（如越界、from > to）。 */
export class FillTaskRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FillTaskRangeError";
  }
}
