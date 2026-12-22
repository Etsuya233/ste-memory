import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type StopReason } from "@earendil-works/pi-ai";

export interface RunHooks {
  /** 调用方取消信号（如 SSE 客户端断开）；中止以 stopReason "aborted" 收尾，不抛异常。 */
  readonly signal?: AbortSignal;
  /** 转发 Agent 生命周期事件，供宿主翻译为聊天事件/SSE。 */
  readonly onEvent?: (event: AgentEvent) => void;
}

/** 以总超时运行普通 Agent 循环，返回本轮消息和最后一次助手消息摘要。 */
export async function runAgentWithTimeout(
  agent: Agent,
  messages: readonly AgentMessage[],
  hooks: RunHooks,
  timeoutMs: number,
): Promise<AgentRunSummary> {
  if (hooks.signal?.aborted) {
    return abortedAgentRunSummary("已取消");
  }
  const unsubscribe = hooks.onEvent && agent.subscribe(hooks.onEvent);
  const start = agent.state.messages.length;
  const timer = setTimeout(() => agent.abort(), timeoutMs);
  const onAbort = () => agent.abort();
  hooks.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt([...messages]);
  } finally {
    clearTimeout(timer);
    hooks.signal?.removeEventListener("abort", onAbort);
    unsubscribe?.();
  }
  return summarizeRun(agent.state.messages.slice(start));
}

export interface AgentRunSummary {
  /** 本次运行新增的消息。 */
  readonly messages: readonly AgentMessage[];
  /** 最后一次助手消息的 stopReason；未产生助手消息时为 undefined。 */
  readonly stopReason: StopReason | undefined;
  /** 失败/中止时最后一次助手消息的 errorMessage。 */
  readonly errorMessage: string | undefined;
  /** 最后一次助手消息的纯文本回答。 */
  readonly answer: string;
}

export function abortedAgentRunSummary(errorMessage: string): AgentRunSummary {
  return { messages: [], stopReason: "aborted", errorMessage, answer: "" };
}

export function summarizeRun(messages: readonly AgentMessage[]): AgentRunSummary {
  const lastAssistant = messages.findLast((message) => message.role === "assistant");
  return {
    messages,
    stopReason: lastAssistant?.stopReason,
    errorMessage: lastAssistant?.errorMessage,
    answer: lastAssistant ? contentText(lastAssistant.content, "") : "",
  };
}
