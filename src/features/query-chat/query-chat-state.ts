import {
  applySegmentEvent,
  type AgentSegment as QueryChatSegment,
  type AgentSegmentEvent,
} from "../agent/agent-segments.ts";
export {
  translateAgentEvent,
  type AgentSegment as QueryChatSegment,
} from "../agent/agent-segments.ts";
import type { StopReason } from "@earendil-works/pi-ai";

/** 用户确认提交后的结果，包含数据已提交但快照保存失败的情况。 */
export type QueryChatCommitResult =
  | {
      readonly status: "committed";
      readonly created: number;
      readonly updated: number;
      readonly deleted: number;
      readonly warning?: string;
    }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "abandoned"; readonly notice: string };

export type QueryChatMessage =
  | { readonly kind: "user"; readonly id: string; readonly text: string }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly status: "streaming" | "done" | "error" | "interrupted";
      /** 有序片段序列（时间线唯一事实来源；聚合纯文本由文本片段推导）。 */
      readonly segments: readonly QueryChatSegment[];
      readonly error?: string;
      /** 用户确认提交后的结果。 */
      readonly commit?: QueryChatCommitResult;
    };

export type QueryChatEvent =
  | AgentSegmentEvent
  | {
      readonly type: "done";
      readonly stopReason: StopReason;
      readonly errorMessage: string | null;
      readonly commit?: QueryChatCommitResult;
    }
  | { readonly type: "error"; readonly message: string };

/** 多轮回传历史：user/assistant 纯文本（工具结果与思考块不跨轮回传，ticket 19 决策 5）。 */
export interface QueryChatHistoryMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export function createUserMessage(id: string, text: string): QueryChatMessage {
  return { kind: "user", id, text };
}

/** 异常 → 可读信息（service 与 UI 共用，避免各处重复内联）。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createPendingAssistantMessage(id: string): QueryChatMessage {
  return { kind: "assistant", id, status: "streaming", segments: [] };
}

/** 终态事件：done/error 会同时终止 run（run 状态由 QueryChatStore 消费此判定）。 */
export function isTerminalQueryChatEvent(event: QueryChatEvent): boolean {
  return event.type === "done" || event.type === "error";
}

/**
 * 把一条事件应用到 pendingId 对应的 assistant 消息（找不到时原样返回，
 * 避免 run 结束后迟到的增量污染历史——按 key 隔离的防御）。
 */
export function applyQueryChatEvent(
  messages: readonly QueryChatMessage[],
  pendingId: string,
  event: QueryChatEvent,
): readonly QueryChatMessage[] {
  const index = messages.findIndex(
    (message) => message.kind === "assistant" && message.id === pendingId,
  );
  if (index < 0) {
    return messages;
  }
  const next = [...messages];
  next[index] = applyToAssistant(
    messages[index] as Extract<QueryChatMessage, { kind: "assistant" }>,
    event,
  );
  return next;
}

/** 单条 assistant 消息的事件应用（纯函数；pendingId 匹配后调用）。 */
function applyToAssistant(
  message: Extract<QueryChatMessage, { kind: "assistant" }>,
  event: QueryChatEvent,
): Extract<QueryChatMessage, { kind: "assistant" }> {
  switch (event.type) {
    case "done":
      return { ...message, status: "done", commit: event.commit };
    case "error":
      return { ...message, status: "error", error: event.message };
    default: {
      const segments = applySegmentEvent(message.segments, event);
      return segments === message.segments ? message : { ...message, segments };
    }
  }
}

export { QueryChatStore } from "./session-store.ts";

/**
 * run 终态 → 终态事件（对齐 api terminalAgentRunEvent，补取消/超时区分）：
 * - stop/length：本轮正常结束；实际提交由用户点击确认后单独处理。
 * - error：模型调用失败（网络/鉴权等，pi 以 stopReason "error" + errorMessage 编码）；
 * - aborted：调用方取消（「已取消」）或内部超时（5 分钟提示）。
 */
export function terminalQueryChatEvent(
  result: {
    readonly stopReason: StopReason | undefined;
    readonly errorMessage: string | undefined;
    readonly answer: string;
  },
  signal: AbortSignal,
): QueryChatEvent {
  switch (result.stopReason) {
    case "stop":
    case "length":
      return {
        type: "done",
        stopReason: result.stopReason,
        errorMessage: result.errorMessage ?? null,
      };
    case "error":
      return { type: "error", message: result.errorMessage ?? "模型调用失败" };
    case "aborted":
      return {
        type: "error",
        message: signal.aborted ? "已取消" : "Agent 运行超时（默认 5 分钟），请重试或缩小问题范围",
      };
    default:
      return { type: "error", message: "未产生回答" };
  }
}
