import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import {
  isRetryableAssistantError,
  retryDelayMs,
  type RetryPolicy,
  type RetryCallbacks,
} from "@earendil-works/pi-ai";
import { abortedAgentRunSummary, summarizeRun, type RunHooks } from "./agent-run.ts";
import type { LlmPort } from "./llm-port.ts";
export interface FillAgentRetryCallbacks extends Pick<
  RetryCallbacks,
  "onRetryScheduled" | "onRetryAttemptStart"
> {
  /** 暂停批次计时，等待用户手动重试并提供新连接。取消时返回 undefined。 */
  readonly waitForManualRetry?: (
    errorMessage: string,
    signal: AbortSignal,
  ) => Promise<LlmPort | undefined>;
}

// 退避使用 Pi 的延迟策略。取消或批次超时需同时结束等待。
function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) {
      done();
    }
  });
}

/** Pi 自行跑完工具循环，失败时保留已执行的工具，仅撤下最后一条失败回复。 */
export async function runFillAgentWithRetry(
  agent: Agent,
  messages: readonly AgentMessage[],
  hooks: RunHooks,
  timeoutMs: number,
  policy: RetryPolicy,
  callbacks?: FillAgentRetryCallbacks,
) {
  const timeout = new AbortController();
  const signal = hooks.signal ? AbortSignal.any([hooks.signal, timeout.signal]) : timeout.signal;
  const abort = () => agent.abort();
  const start = agent.state.messages.length;
  let attempts = 0;
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_end" && event.toolResults.length) {
      attempts = 0;
    }
    hooks.onEvent?.(event);
  });
  signal.addEventListener("abort", abort, { once: true });
  let remaining = timeoutMs;
  let started = performance.now();
  let timer = setTimeout(() => timeout.abort(), remaining);
  try {
    if (!signal.aborted) {
      await agent.prompt([...messages]);
    }
    while (!signal.aborted) {
      const reply = agent.state.messages.at(-1);
      if (
        reply?.role !== "assistant" ||
        (reply.stopReason !== "error" && reply.stopReason !== "aborted")
      ) {
        break;
      }
      const reason = reply.errorMessage?.trim() || "模型请求失败";
      if (policy.enabled && attempts < policy.maxRetries && isRetryableAssistantError(reply)) {
        const delay = retryDelayMs(policy, ++attempts);
        await callbacks?.onRetryScheduled?.(attempts, policy.maxRetries, delay, reason);
        await waitForRetry(delay, signal);
        if (signal.aborted) {
          break;
        }
        await callbacks?.onRetryAttemptStart?.();
      } else {
        if (!callbacks?.waitForManualRetry) {
          break;
        }
        // 只有等待用户手动重试的时间不计入本批超时。
        clearTimeout(timer);
        remaining -= performance.now() - started;
        if (remaining <= 0) {
          timeout.abort();
          break;
        }
        const connection = await callbacks.waitForManualRetry(reason, signal);
        if (!connection || signal.aborted) {
          return abortedAgentRunSummary("填表已取消");
        }
        agent.state.model = connection.model;
        agent.streamFunction = connection.streamFn;
        agent.getApiKey = connection.getApiKey;
        attempts = 0;
        started = performance.now();
        timer = setTimeout(() => timeout.abort(), remaining);
      }
      if (signal.aborted) {
        break;
      }
      agent.state.messages = agent.state.messages.slice(0, -1);
      // 编排允许以预填 assistant 结尾，Pi 的 continue 只接受用户或工具结果。
      if (agent.state.messages.at(-1)?.role === "assistant") {
        await agent.prompt([]);
      } else {
        await agent.continue();
      }
    }
    if (signal.aborted) {
      return abortedAgentRunSummary("填表已取消或运行超时");
    }
    return summarizeRun(agent.state.messages.slice(start));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    unsubscribe();
  }
}
