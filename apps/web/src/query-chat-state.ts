/**
 * 聊天面板的纯状态变换：消息列表构建 / SSE 事件应用 / 历史收尾 / 提案快照维护。
 * 与 React 无关，便于单测（见 query-chat-state.test.ts）。
 */
import type {
  ChatCommitResult,
  ChatEvent,
  ChatHistoryMessage,
  ProposalSnapshot,
} from "./api/chat.ts";

export interface ToolCallCard {
  readonly callId: string;
  readonly name: string;
  readonly args: unknown;
  readonly result?: unknown;
  readonly isError: boolean;
}

export type ChatUiMessage =
  | { readonly kind: "user"; readonly id: string; readonly text: string }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly status: "streaming" | "done" | "error";
      readonly text: string;
      readonly thinking: string;
      readonly toolCalls: readonly ToolCallCard[];
      readonly error?: string;
      /** 交互式填写自动落库的结果（done 事件携带）。 */
      readonly commit?: ChatCommitResult;
    };

export function createUserMessage(id: string, text: string): ChatUiMessage {
  return { kind: "user", id, text };
}

export function createPendingAssistantMessage(id: string): ChatUiMessage {
  return { kind: "assistant", id, status: "streaming", text: "", thinking: "", toolCalls: [] };
}

/**
 * 把一条 SSE 聊天事件应用到消息列表（作用在 pendingId 对应的 assistant 消息上；
 * 找不到该消息时原样返回，避免流结束/空间切换后的竞态更新）。
 */
export function applyChatEvent(
  messages: readonly ChatUiMessage[],
  pendingId: string,
  event: ChatEvent,
): ChatUiMessage[] {
  return messages.map((message) => {
    if (message.kind !== "assistant" || message.id !== pendingId) return message;
    switch (event.type) {
      case "thinking_delta":
        return { ...message, thinking: message.thinking + event.text };
      case "message_delta":
        return { ...message, text: message.text + event.text };
      case "tool_start":
        return {
          ...message,
          toolCalls: [
            ...message.toolCalls,
            { callId: event.callId, name: event.name, args: event.args, isError: false },
          ],
        };
      case "tool_result":
        return {
          ...message,
          toolCalls: message.toolCalls.map((card) =>
            card.callId === event.callId
              ? { ...card, result: event.result, isError: event.isError }
              : card,
          ),
        };
      case "done":
        return { ...message, status: "done", commit: event.commit };
      case "error":
        return { ...message, status: "error", error: event.message };
    }
  });
}

/** 把进行中的流标记为中断（空间切换时收尾用）。 */
export function finalizeInFlight(messages: readonly ChatUiMessage[]): ChatUiMessage[] {
  return messages.map((message) =>
    message.kind === "assistant" && message.status === "streaming"
      ? { ...message, status: "error", error: "已中断（切换了记忆空间或模式）" }
      : message,
  );
}

/**
 * 提案快照维护（跨请求回传，见 .scratch/proposal-snapshot/spec.md）：
 * 每次 run 结束后用 done 事件整体覆盖本地快照——
 * - done 携带 proposal：覆盖（待审轮 / 提交失败保留待审内容）；
 * - done 不携带：清除（提交成功 / drop 全部后无待审操作）；
 * - 非 done 事件（含 error 终态）不动快照（取消/失败后仍可继续）。
 */
export function applyProposalSnapshot(
  previous: ProposalSnapshot | undefined,
  event: ChatEvent,
): ProposalSnapshot | undefined {
  if (event.type !== "done") return previous;
  return event.proposal;
}

/** 回传历史：user 文本 + 正常完成的 assistant 文本（error/streaming 不回传）。 */
export function chatHistoryMessages(messages: readonly ChatUiMessage[]): ChatHistoryMessage[] {
  return messages.flatMap<ChatHistoryMessage>((message) => {
    if (message.kind === "user") return [{ role: "user", content: message.text }];
    if (message.status !== "done") return [];
    return message.text.length > 0 ? [{ role: "assistant", content: message.text }] : [];
  });
}
