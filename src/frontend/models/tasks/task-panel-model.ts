/**
 * 任务 Tab（ticket 13 触发 UI + ticket 14 任务面板）的纯逻辑 seam：楼层输入校验、
 * 未处理范围提示、任务状态文案、逐消息覆盖视图、任务历史列表、Tab 视图模型。
 * 组件只做「模型 → DOM」投影与事件接线，本模块独立测试。
 *
 * 数据来源语义：
 * - 楼层 = ST 消息数组下标（0 基，ADR 0003）；范围上限 = chatLength - 1；
 * - 未处理范围从楼层进度台账计算（untracked = 无台账行，与 api 同语义），
 *   覆盖视图（ticket 14）同样从台账计算；
 * - 空输入 = 全量范围（从 0 到 chatLength-1）。
 */
import type {
  FillTaskStatus,
  FillTaskView,
  FloorLedgerEntry,
} from "../../../features/fill-tasks/fill-task.ts";
import { fillTaskActions, isFillTaskTerminal } from "../../../features/fill-tasks/fill-task.ts";
import { DEFAULT_FILL_TASK_BLOCK_SIZE } from "../../../features/fill-tasks/fill-task-service.ts";
import type { FillTaskTrace } from "../../../features/fill-tasks/fill-task-trace.ts";
import type { AgentSegment } from "../../../features/agent/agent-segments.ts";
import { formatDisplayTime } from "../shell/space-info.ts";
import type { CleaningRule } from "../../../features/cleaning/cleaning-rules.ts";

export interface FloorRange {
  readonly from: number;
  readonly to: number;
}

export type FloorRangeValidation =
  | { readonly kind: "ok"; readonly from: number; readonly to: number }
  | { readonly kind: "error"; readonly message: string };

export type BlockSizeValidation =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "error"; readonly message: string };

export interface TaskStatusViewModel {
  /** 状态短标签（运行中 / 已完成 / 失败 / 已中断） */
  readonly label: string;
  /** 细节（进度 / 失败原因；无细节为空串） */
  readonly detail: string;
}

export interface TasksTabViewModel {
  /** 当前对话消息数（触发校验的楼层上限） */
  readonly chatLength: number;
  /** 是否允许触发（对话非空；运行期间可继续入队） */
  readonly canTrigger: boolean;
  /** 是否允许触发初始化填表（不依赖对话消息数；运行期间可继续入队） */
  readonly canTriggerInit: boolean;
  /** 对话为空（无消息可填表） */
  readonly noMessages: boolean;
  /** 是否有运行中的任务（有则占用触发区） */
  readonly hasActiveTask: boolean;
  /** 活动任务 runId（取消操作目标；无活动任务为 null） */
  readonly activeTaskRunId: string | null;
  readonly activeTaskLabel: string;
  readonly activeTaskDetail: string;
  /** 活动任务楼层范围展示（如「楼层 2–7」） */
  readonly activeRange: string;
  /** 未处理范围提示（如「未处理楼层 1–4 · 共 6 层」；全部已处理/空对话为 null） */
  readonly unprocessedHint: string | null;
  /** 触发表单默认值（预填首个未处理范围；无未处理则空） */
  readonly defaultFrom: string;
  readonly defaultTo: string;
  /** 逐消息覆盖视图（ticket 14）：已处理/任务中/出错/未计划 */
  readonly coverage: CoverageViewModel;
  /** 任务历史（终态任务 createdAt 倒序）：状态/范围/时间/错误，失败与中断可重试 */
  readonly history: readonly TaskHistoryItemViewModel[];
  readonly pendingTasks: readonly FillTaskView[];
  /** 当前对话清洗配置提示（ticket 22）：如「清洗：我的清洗」/「未启用清洗」 */
  readonly cleaningHint: string;
}

/**
 * 未处理连续范围：闭区间 [from, to]（楼层 0 基）。untracked = 无台账行；
 * processed 与 error 楼层都视为已跑过（error 可重试——重跑同一范围时
 * 成功会把 error 覆盖为 processed）。
 */
export function unprocessedRanges(
  ledger: readonly FloorLedgerEntry[],
  chatLength: number,
): readonly FloorRange[] {
  if (chatLength <= 0) {
    return [];
  }
  const covered = new Set(ledger.map((entry) => entry.floor));
  const ranges: FloorRange[] = [];
  let rangeStart: number | undefined;
  for (let floor = 0; floor < chatLength; floor += 1) {
    if (!covered.has(floor)) {
      if (rangeStart === undefined) {
        rangeStart = floor;
      }
      continue;
    }
    if (rangeStart !== undefined) {
      ranges.push({ from: rangeStart, to: floor - 1 });
      rangeStart = undefined;
    }
  }
  if (rangeStart !== undefined) {
    ranges.push({ from: rangeStart, to: chatLength - 1 });
  }
  return ranges;
}

/**
 * 分块大小（每批楼层数）输入校验：空输入 = 默认块大小（20，与 service 同值）；
 * 非整数/小于 1 → 可读错误信息。
 */
export function validateBlockSize(text: string): BlockSizeValidation {
  const trimmed = text.trim();
  if (trimmed === "") {
    return { kind: "ok", value: DEFAULT_FILL_TASK_BLOCK_SIZE };
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value)) {
    return { kind: "error", message: "每批楼层数请输入整数（每批处理的楼层数）" };
  }
  if (value < 1) {
    return { kind: "error", message: "每批楼层数必须 >= 1（每批至少 1 层）" };
  }
  return { kind: "ok", value };
}

/**
 * 楼层整数校验（同步楼层 0 基，闭区间）：from/to 为已解析整数时的纯校验逻辑；
 * 负值/from > to/越界 → 可读错误信息。由 validateFloorRange（文本解析）与
 * FillTaskService.markFloorStatuses（整数直接调用）共用。
 */
export function validateFloorRangeIntegers(
  from: number,
  to: number,
  chatLength: number,
): FloorRangeValidation {
  if (chatLength <= 0) {
    return { kind: "error", message: "当前对话没有消息，无法触发填表" };
  }
  const last = chatLength - 1;
  if (from < 0 || to < 0) {
    return { kind: "error", message: "楼层不能为负数（同步楼层从 0 开始）" };
  }
  if (from > to) {
    return { kind: "error", message: "起始楼层不能大于结束楼层" };
  }
  if (to > last) {
    return {
      kind: "error",
      message: `结束楼层超出范围：当前对话共 ${chatLength} 条消息（楼层 0–${last}）`,
    };
  }
  return { kind: "ok", from, to };
}

/**
 * 楼层输入校验（同步楼层 0 基，闭区间）：空输入 = 全量范围；
 * 非整数/负值/from > to/越界 → 可读错误信息。
 */
export function validateFloorRange(
  fromText: string,
  toText: string,
  chatLength: number,
): FloorRangeValidation {
  if (chatLength <= 0) {
    return { kind: "error", message: "当前对话没有消息，无法触发填表" };
  }
  const last = chatLength - 1;
  // 空串 = 边界默认（起点 0 / 终点 last）；非空非整数 = 非法输入
  const parse = (text: string): number | null | undefined => {
    const trimmed = text.trim();
    if (trimmed === "") {
      return null;
    }
    const value = Number(trimmed);
    return Number.isInteger(value) ? value : undefined;
  };
  const fromRaw = parse(fromText);
  const toRaw = parse(toText);
  if (fromRaw === undefined || toRaw === undefined) {
    return { kind: "error", message: "楼层请输入整数（同步楼层从 0 开始）" };
  }
  return validateFloorRangeIntegers(fromRaw ?? 0, toRaw ?? last, chatLength);
}

/** 任务状态 → 文案：running 带进度；failed 带可读失败原因；succeeded/interrupted 终态短语。
 *  初始化任务（kind=init）无楼层：running 显示初始化文案，不显示楼层进度。 */
export function taskStatusViewModel(task: FillTaskView): TaskStatusViewModel {
  // 凭据在 SQLite 提交前建立，刷新后不能推断提交结果；初始化没有楼层进度可判断续跑位置。
  if (
    task.kind === "init" &&
    task.pendingCommit &&
    (task.status === "failed" || task.status === "interrupted")
  ) {
    return {
      label: "提交待核对",
      detail: "初始化提交结果待核对，任务历史尚未收口。请核对当前记忆，可取消任务释放队列。",
    };
  }
  switch (task.status) {
    case "queued":
      return { label: "等待中", detail: "按提交顺序等待执行" };
    case "running":
      if (task.phase === "saving") {
        return { label: "保存中", detail: "正在提交当前批次…" };
      }
      if (task.retryState) {
        const retry = task.retryState;
        const range = task.kind === "init" ? "初始化填表" : `楼层 #${retry.from}–#${retry.to}`;
        if (retry.mode === "manual") {
          return {
            label: "等待手动重试",
            detail: `${range}：${retry.errorMessage}`,
          };
        }
        const seconds = Math.max(0, Math.ceil((retry.retryAt - Date.now()) / 1000));
        return {
          label: "等待重试",
          detail: `${range}：第 ${retry.attempt}/${retry.maxAttempts} 次重试，${seconds} 秒后开始。${retry.errorMessage}`,
        };
      }
      return task.kind === "init"
        ? { label: "运行中", detail: "正在初始化…" }
        : { label: "运行中", detail: `已处理 ${task.processedCount}/${task.totalCount} 层` };
    case "succeeded":
      return { label: "已完成", detail: "" };
    case "failed":
      return { label: "失败", detail: task.errorMessage ?? "" };
    case "interrupted":
      return { label: "已中断", detail: "" };
  }
}

export function fillToolLabel(segment: Extract<AgentSegment, { kind: "tool" }>): string {
  const args = segment.args as { table?: unknown; op?: unknown } | null;
  const table = typeof args?.table === "string" ? ` · ${args.table}` : "";
  switch (segment.name) {
    case "query_records":
      return `查询记录${table}`;
    case "query_sql":
      return "SQL 查询记忆";
    case "mutate": {
      const action = args?.op === "create" ? "新增" : args?.op === "delete" ? "删除" : "修改";
      return `${action}记录${table}`;
    }
    case "edit_text":
      return `修改文本${table}`;
    case "submit_proposal":
      return "确认本批修改";
    default:
      return segment.name;
  }
}

export function fillBatchLabel(task: FillTaskView, batch: number): string {
  return task.kind === "init"
    ? "初始化填表"
    : `第 ${batch}/${Math.ceil(task.totalCount / task.blockSize)} 批`;
}

/** 实时摘要只展示本轮状态，不把上一轮的工具结果误当成当前动作。 */
export function fillTraceSummary(task: FillTaskView, trace?: FillTaskTrace): string {
  const batch = trace?.batches.at(-1);
  const turn = batch?.turns.at(-1);
  const last = turn?.segments.at(-1);
  let action = "正在准备…";
  if (task.phase === "saving") {
    action = "正在提交当前批次…";
  } else if (task.retryState || trace?.finishedAt || turn?.error) {
    action = "";
  } else if (last?.kind === "thinking") {
    action = "正在思考…";
  } else if (last?.kind === "tool" && last.running) {
    action = `正在${fillToolLabel(last)}…`;
  } else if (turn) {
    action = "正在生成回复…";
  }
  return [batch && fillBatchLabel(task, batch.batch), turn && `第 ${turn.turn} 轮`, action]
    .filter(Boolean)
    .join(" · ");
}

/** 任务类型短标签（历史条目与活动任务区展示：初始化 / 填表）。 */
export function taskKindLabel(kind: FillTaskView["kind"]): string {
  return kind === "init" ? "初始化" : "填表";
}

/** 任务范围展示：init 任务无楼层，显示「初始化填表」；楼层任务显示楼层闭区间。 */
export function taskRangeText(task: FillTaskView): string {
  return task.kind === "init" ? "初始化填表" : `楼层 ${task.from}–${task.to}`;
}

/** 历史条目进度文本：init 任务无楼层，显示「初始化」；楼层任务显示已处理进度。 */
export function taskProgressText(task: FillTaskView): string {
  return task.kind === "init" ? "初始化" : `已处理 ${task.processedCount}/${task.totalCount} 层`;
}

// ---- 覆盖视图（ticket 14）：逐消息类别 = 台账（processed/error）+ 活动任务范围（任务中）----

/** 逐消息覆盖类别：已处理 / 任务中 / 出错 / 未计划。 */
export type CoverageStatus = "processed" | "running" | "error" | "untracked";

/** 覆盖类别短标签（图例与计数展示）。 */
export const COVERAGE_STATUS_LABELS: Record<CoverageStatus, string> = {
  processed: "已处理",
  running: "任务中",
  error: "出错",
  untracked: "未计划",
};

/** 连续同类别楼层区间（闭区间；覆盖视图的渲染单元，避免逐楼 DOM 元素）。 */
export interface CoverageRun {
  readonly status: CoverageStatus;
  readonly from: number;
  readonly to: number;
}

export interface CoverageViewModel {
  /** 连续同类别区间（floor 升序、无空洞，覆盖 0..chatLength-1） */
  readonly runs: readonly CoverageRun[];
  readonly processedCount: number;
  readonly runningCount: number;
  readonly errorCount: number;
  readonly untrackedCount: number;
  /** 覆盖总楼层数（= chatLength，全部 live 楼层） */
  readonly totalCount: number;
}

/**
 * 覆盖视图：从楼层进度台账 + 活动任务范围计算逐消息类别——processed/error 以台账为准
 * （出错可重试、已提交保留，类别不受活动任务影响）；台账无行（untracked）且在活动任务
 * 范围内 = 任务中（该任务计划处理但尚未完成）；其余 = 未计划。台账的陈旧楼层（超出
 * 当前对话长度）不参与（覆盖视图按 live 楼层渲染，session-record §2 遗留容忍）。
 */
export function buildCoverageViewModel(input: {
  readonly ledger: readonly FloorLedgerEntry[];
  /** 活动任务楼层范围（无活动任务为 undefined → 无「任务中」类别） */
  readonly activeRange: { readonly from: number; readonly to: number } | undefined;
  readonly plannedRanges?: readonly FloorRange[];
  readonly chatLength: number;
}): CoverageViewModel {
  const byFloor = new Map(input.ledger.map((entry) => [entry.floor, entry.status]));
  const planned = input.plannedRanges ?? (input.activeRange ? [input.activeRange] : []);
  const counts: Record<CoverageStatus, number> = {
    processed: 0,
    running: 0,
    error: 0,
    untracked: 0,
  };
  const runs: CoverageRun[] = [];
  for (let floor = 0; floor < input.chatLength; floor += 1) {
    const ledgerStatus = byFloor.get(floor);
    const status: CoverageStatus =
      ledgerStatus === "processed" || ledgerStatus === "error"
        ? ledgerStatus
        : planned.some((range) => floor >= range.from && floor <= range.to)
          ? "running"
          : "untracked";
    counts[status] += 1;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.status === status) {
      runs[runs.length - 1] = { ...last, to: floor };
    } else {
      runs.push({ status, from: floor, to: floor });
    }
  }
  return {
    runs,
    processedCount: counts.processed,
    runningCount: counts.running,
    errorCount: counts.error,
    untrackedCount: counts.untracked,
    totalCount: input.chatLength,
  };
}

// ---- 任务历史（ticket 14）：终态任务列表条目 ----

/** 历史任务条目：状态/类型/楼层范围/时间/进度/错误信息；失败与中断可重试。 */
export interface TaskHistoryItemViewModel {
  readonly runId: string;
  /** 终态（历史列表只列终态任务；运行中任务在活动任务区展示） */
  readonly status: FillTaskStatus;
  readonly statusLabel: string;
  /** 任务类型标签（初始化 / 填表） */
  readonly kindLabel: string;
  readonly rangeText: string;
  /** 任务创建时间（ISO → "YYYY-MM-DD HH:mm"，与设置面板同步时间同格式） */
  readonly timeText: string;
  readonly progressText: string;
  /** 失败原因（可读中文；非 failed 为 null） */
  readonly errorMessage: string | null;
  /** 失败/中断可重试（按原楼层范围重新提交为新任务） */
  readonly retryable: boolean;
}

function toHistoryItem(task: FillTaskView): TaskHistoryItemViewModel {
  const status = taskStatusViewModel(task);
  return {
    runId: task.runId,
    status: task.status,
    statusLabel: status.label,
    kindLabel: taskKindLabel(task.kind),
    rangeText: taskRangeText(task),
    // 时间展示复用 formatDisplayTime（ISO → "YYYY-MM-DD HH:mm"，与设置面板时间同格式）
    timeText: formatDisplayTime(task.createdAt),
    progressText: taskProgressText(task),
    errorMessage: task.errorMessage,
    retryable: fillTaskActions(task).retry.allowed,
  };
}

/** 任务 Tab 视图模型：触发区 + 活动任务区 + 覆盖视图 + 任务历史。 */
export function buildTasksTabViewModel(input: {
  readonly chatLength: number;
  readonly ledger: readonly FloorLedgerEntry[];
  readonly activeTask: FillTaskView | undefined;
  /** 最近任务列表（createdAt 倒序；运行中任务被过滤，活动任务区展示） */
  readonly historyTasks: readonly FillTaskView[];
  readonly pendingTasks?: readonly FillTaskView[];
  /** 当前对话清洗配置（ticket 22 / ADR 0011）：所选规则 id + 全部命名规则 */
  readonly cleaning: {
    readonly selectedRuleId: string | undefined;
    readonly rules: readonly CleaningRule[];
  };
}): TasksTabViewModel {
  const ranges = unprocessedRanges(input.ledger, input.chatLength);
  const first = ranges[0];
  const unprocessedCount = ranges.reduce((sum, range) => sum + (range.to - range.from + 1), 0);
  const active = input.activeTask;
  const coverage = buildCoverageViewModel({
    ledger: input.ledger,
    activeRange: active?.kind === "floor" ? { from: active.from, to: active.to } : undefined,
    plannedRanges: input.pendingTasks?.filter((task) => task.kind === "floor"),
    chatLength: input.chatLength,
  });
  const history = input.historyTasks
    .filter((task) => isFillTaskTerminal(task.status))
    .map(toHistoryItem);
  return {
    chatLength: input.chatLength,
    canTrigger: input.chatLength > 0,
    // 初始化填表不依赖对话消息数，运行期间也可入队。
    canTriggerInit: true,
    noMessages: input.chatLength <= 0,
    hasActiveTask: active !== undefined,
    activeTaskRunId: active?.runId ?? null,
    activeTaskLabel: active ? taskStatusViewModel(active).label : "",
    activeTaskDetail: active ? taskStatusViewModel(active).detail : "",
    activeRange: active ? taskRangeText(active) : "",
    unprocessedHint:
      ranges.length === 0
        ? null
        : `未处理楼层 ${first!.from}–${first!.to} · 共 ${unprocessedCount} 层`,
    defaultFrom: first ? String(first.from) : "",
    defaultTo: first ? String(first.to) : "",
    coverage,
    history,
    pendingTasks: input.pendingTasks ?? [],
    cleaningHint: cleaningRuleHint(input.cleaning.rules, input.cleaning.selectedRuleId),
  };
}

/** 当前对话清洗配置提示：未选择 / 规则已删除（悬空）/ 生效中。 */
function cleaningRuleHint(
  rules: readonly CleaningRule[],
  selectedRuleId: string | undefined,
): string {
  if (selectedRuleId === undefined) {
    return "未启用清洗";
  }
  const rule = rules.find((candidate) => candidate.id === selectedRuleId);
  if (!rule) {
    return "所选清洗规则不存在，未清洗";
  }
  if (!rule.enabled) {
    return `清洗规则已停用：${rule.name}`;
  }
  return `清洗：${rule.name}`;
}
