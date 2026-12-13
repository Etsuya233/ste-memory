import {
  runAgentLoop,
  type Agent,
  type AgentContext,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import {
  retryAssistantCall,
  type AssistantMessage,
  type RetryCallbacks,
  type RetryPolicy,
} from "@earendil-works/pi-ai";
import {
  abortedAgentRunSummary,
  convertAgentMessagesToLlm,
  type AgentRunSummary,
  type RunHooks,
} from "./agent-run.ts";
import type { LlmPort } from "./llm-port.ts";

export interface FillAgentRetryCallbacks extends RetryCallbacks {
  /** 暂停批次计时，等待用户手动重试并提供新连接。取消时返回 undefined。 */
  readonly waitForManualRetry?: (
    errorMessage: string,
    signal: AbortSignal,
  ) => Promise<LlmPort | undefined>;
}

/** 每次让 Pi 完成一轮及其工具，再为下一轮建立独立重试预算。 */
export async function runFillAgentWithRetry(
  agent: Agent,
  messages: readonly AgentMessage[],
  hooks: RunHooks,
  timeoutMs: number,
  policy: RetryPolicy,
  callbacks?: FillAgentRetryCallbacks,
): Promise<AgentRunSummary> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  hooks.signal?.addEventListener("abort", onAbort, { once: true });
  if (hooks.signal?.aborted) {
    controller.abort();
  }
  let remainingMs = timeoutMs;
  let startedAt = performance.now();
  let timer = setTimeout(onAbort, remainingMs);
  let connection: LlmPort = {
    model: agent.state.model,
    streamFn: agent.streamFunction,
    getApiKey: agent.getApiKey,
  };
  const history: AgentMessage[] = [...messages];
  const context: AgentContext = {
    systemPrompt: agent.state.systemPrompt,
    tools: agent.state.tools,
    messages: [...agent.state.messages, ...messages],
  };
  try {
    if (controller.signal.aborted) {
      return abortedAgentRunSummary("填表已取消");
    }
    hooks.onEvent?.({ type: "agent_start" });
    for (const message of messages) {
      hooks.onEvent?.({ type: "message_start", message });
      hooks.onEvent?.({ type: "message_end", message });
    }
    let response: AssistantMessage;
    let continueWithTools: boolean;
    do {
      continueWithTools = false;
      response = await retryAssistantCall(
        async () => {
          const terminations: boolean[] = [];
          const produced = await runAgentLoop(
            [],
            context,
            {
              model: connection.model,
              convertToLlm: convertAgentMessagesToLlm,
              getApiKey: connection.getApiKey,
              shouldStopAfterTurn: () => true,
            },
            (event) => {
              // 整次填表只发送一对 agent_start/end；各次尝试的消息与轮次事件原样保留。
              if (event.type === "agent_start" || event.type === "agent_end") {
                return;
              }
              if (event.type === "message_end") {
                history.push(event.message);
              }
              if (event.type === "tool_execution_end") {
                terminations.push(event.result.terminate === true);
              }
              hooks.onEvent?.(event);
            },
            controller.signal,
            connection.streamFn,
          );
          const assistant = produced.find(
            (message): message is AssistantMessage => message.role === "assistant",
          );
          if (!assistant) {
            throw new Error("填表 Agent 未返回助手消息");
          }
          if (assistant.stopReason !== "error" && assistant.stopReason !== "aborted") {
            context.messages.push(...produced);
            continueWithTools =
              produced.some((message) => message.role === "toolResult") &&
              !(terminations.length > 0 && terminations.every((terminated) => terminated));
          }
          return assistant;
        },
        policy,
        controller.signal,
        callbacks,
      );
      // 自动重试由 Pi 分类。单次请求超时也会返回 aborted，只有外层信号能结束整个批次。
      if (
        callbacks?.waitForManualRetry &&
        !controller.signal.aborted &&
        (response.stopReason === "error" || response.stopReason === "aborted")
      ) {
        // 仅人工等待不计时。下一次 retryAssistantCall 使用相同上下文和全新的本轮预算。
        clearTimeout(timer);
        remainingMs -= performance.now() - startedAt;
        if (remainingMs <= 0) {
          controller.abort();
          break;
        }
        const refreshed = await callbacks.waitForManualRetry(
          response.errorMessage?.trim() || "模型请求失败",
          controller.signal,
        );
        if (!refreshed || controller.signal.aborted) {
          controller.abort();
          break;
        }
        connection = refreshed;
        startedAt = performance.now();
        timer = setTimeout(onAbort, remainingMs);
        continueWithTools = true;
      }
    } while (continueWithTools && !controller.signal.aborted);
    // 等待期间取消由 retryAssistantCall 返回 aborted 消息，该消息尚未经过 Pi 循环。
    if (history.at(-1) !== response && response.stopReason === "aborted") {
      history.push(response);
      hooks.onEvent?.({ type: "message_start", message: response });
      hooks.onEvent?.({ type: "message_end", message: response });
      hooks.onEvent?.({ type: "turn_end", message: response, toolResults: [] });
    }
    hooks.onEvent?.({ type: "agent_end", messages: history });
    return {
      messages: history,
      stopReason: controller.signal.aborted ? "aborted" : response.stopReason,
      errorMessage: controller.signal.aborted ? "填表已取消或运行超时" : response.errorMessage,
      answer: response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
    };
  } finally {
    clearTimeout(timer);
    hooks.signal?.removeEventListener("abort", onAbort);
  }
}
