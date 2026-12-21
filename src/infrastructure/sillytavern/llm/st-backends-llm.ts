import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type TranscriptContext,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { stream as streamChatCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { PLUGIN_DISPLAY_NAME } from "../../../constants.ts";
import type { LlmPort } from "../../../features/agent/index.ts";
import {
  agentConnectionLabel,
  connectionUpstreamHeaders,
  normalizeBaseUrl,
  type AgentConnection,
} from "../../../features/settings/agent-connections.ts";
import type { StContext } from "../chat-adapter.ts";
import { buildStGenerateBody } from "./st-backends-request.ts";
import {
  assertStChatCompletionsRoute,
  createStBackendsModel,
  prepareStBackendsModel,
  readStChatCompletionConfig,
  type StBackendsModel,
  type StChatCompletionConfig,
} from "./st-completion-settings.ts";

export const ST_GENERATE_ENDPOINT = "/api/backends/chat-completions/generate";
export const ST_CSRF_ENDPOINT = "/csrf-token";
export const DEFAULT_ST_GENERATE_TIMEOUT_MS = 300_000;

export interface StBackendsLlmAdapterOptions {
  readonly config: StChatCompletionConfig;
  readonly includeReasoning?: boolean;
  readonly label?: string;
  readonly fetchImpl?: typeof fetch;
  readonly getCsrfToken?: (signal: AbortSignal) => Promise<string | undefined>;
  readonly timeoutMs?: number;
  readonly log?: Pick<Console, "warn" | "error">;
}

export class StBackendsLlmAdapter {
  readonly #options: StBackendsLlmAdapterOptions;
  readonly #fetch: typeof fetch;
  #csrfToken: string | undefined;

  constructor(options: StBackendsLlmAdapterOptions) {
    this.#options = { ...options, config: { ...options.config } };
    this.#fetch = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  readonly streamFn: StreamFn = (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    void this.#run(model as StBackendsModel, context, options, stream);
    return stream;
  };

  async #run(
    model: StBackendsModel,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    events: AssistantMessageEventStream,
  ): Promise<void> {
    const { config, label, includeReasoning = false } = this.#options;
    const timeoutMs =
      options?.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_ST_GENERATE_TIMEOUT_MS;
    const controller = new AbortController();
    const userSignal = options?.signal;
    const onAbort = () => controller.abort();
    userSignal?.addEventListener("abort", onAbort, { once: true });
    if (userSignal?.aborted) {
      onAbort();
    }
    const timer = setTimeout(onAbort, timeoutMs);
    const { signal } = controller;
    let output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model?.api ?? "openai-completions",
      provider: model?.provider ?? "sillytavern",
      model: model?.id ?? "",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };
    let transportError: string | undefined;
    let cancelPending: () => void = () => {};
    try {
      signal.throwIfAborted();
      if (!model?.stSource) {
        throw new Error("模型缺少 ST 生成源信息（stSource）——请经 createStLlmPort 构造 LLM 端口");
      }
      assertStChatCompletionsRoute(model.stSource, model.id);
      if (!model.id) {
        throw new Error("ST 未配置当前生成源的模型——请在 ST 的 API 连接中检查模型选择");
      }

      const upstream = prepareStBackendsModel(model);
      const piEvents = streamChatCompletions(upstream, context, {
        // OpenAI SDK 要求非空 key。注入的 fetch 只发送 ST 自己的请求头。
        apiKey: "sillytavern",
        cacheRetention: "none",
        maxRetries: 0,
        maxTokens: options?.maxTokens ?? config.maxTokens,
        temperature: options?.temperature ?? config.temperature,
        signal,
        onProviderStreamEvent: checkTauriTavernError,
        onPayload(payload) {
          const params = payload as Record<string, unknown>;
          return buildStGenerateBody(upstream, params, config, includeReasoning);
        },
        fetch: async (_request, init) => {
          try {
            const response = await this.#sendRequest(init?.body, signal, label);
            if (!response.body) {
              throw new Error("ST 代理响应没有可读流");
            }
            return response;
          } catch (error) {
            transportError = error instanceof Error ? error.message : String(error);
            throw error;
          }
        },
      });

      // 取消也能结束仍在等待 CSRF 或无法主动中止的读取。
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelPending = () => reject(signal.reason);
        signal.addEventListener("abort", cancelPending, { once: true });
      });
      const consume = async () => {
        for await (const event of piEvents) {
          signal.throwIfAborted();
          if (event.type === "done" || event.type === "error") {
            return event;
          }
          output = event.partial;
          events.push(event);
        }
        throw new Error("响应流意外中断");
      };
      const terminal = await Promise.race([consume(), cancelled]);
      output = terminal.type === "done" ? terminal.message : terminal.error;
      signal.throwIfAborted();

      if (terminal.type === "error") {
        throw new Error(transportError ?? localizedStreamError(output.errorMessage));
      }
      // 填表工具会修改当前事务。Pi 已完成参数解析，截断或解析失败时结束本轮，交由填表任务决定是否重试。
      for (const block of output.content) {
        if (block.type !== "toolCall") {
          continue;
        }
        if (output.stopReason === "length") {
          throw new Error("模型输出达到上限，工具调用未完成");
        }
        if (block.argumentsError) {
          throw new Error("工具 " + block.name + " 参数错误：" + block.argumentsError);
        }
      }
      events.push(terminal);
    } catch (error) {
      const stopReason = signal.aborted ? "aborted" : "error";
      const message = userSignal?.aborted
        ? "请求已取消"
        : signal.aborted
          ? `生成超时（${Math.round(timeoutMs / 1000)}s）`
          : error instanceof Error
            ? error.message
            : String(error);
      const errorMessage = label ? `${agentConnectionLabel(label)}：${message}` : message;
      const failure: AssistantMessage = {
        ...output,
        // 取消可能先于 Pi 完成清理，保留本次终态的独立快照。
        content: output.content.map((block) => ({ ...block })),
        stopReason,
        errorMessage,
      };
      this.#options.log?.error?.(`[${PLUGIN_DISPLAY_NAME}] LLM 生成失败：${errorMessage}`);
      events.push({ type: "error", reason: stopReason, error: failure });
    } finally {
      events.end();
      clearTimeout(timer);
      signal.removeEventListener("abort", cancelPending);
      userSignal?.removeEventListener("abort", onAbort);
    }
  }

  async #sendRequest(
    body: RequestInit["body"],
    signal: AbortSignal,
    label: string | undefined,
  ): Promise<Response> {
    const { headers, csrfToken } = await this.#requestHeaders(signal);
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.#fetch(ST_GENERATE_ENDPOINT, {
        method: "POST",
        headers,
        body,
        signal,
      });
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error(`Network error: ${error.message}`, { cause: error });
      }
      throw error;
    }

    if (!response.ok) {
      // 仅清理本次使用的令牌，保留并发请求可能刚获取的新令牌。
      if ((response.status === 401 || response.status === 403) && csrfToken === this.#csrfToken) {
        this.#csrfToken = undefined;
      }
      throw new Error(await this.#httpErrorMessage(response, label));
    }
    return response;
  }

  async #requestHeaders(
    signal: AbortSignal,
  ): Promise<{ headers: Record<string, string>; csrfToken: string | undefined }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.#csrfToken === undefined) {
      try {
        const token = this.#options.getCsrfToken
          ? await this.#options.getCsrfToken(signal)
          : await defaultGetCsrfToken(this.#fetch, signal);
        signal.throwIfAborted();
        this.#csrfToken ??= token;
      } catch {
        signal.throwIfAborted();
        // 取令牌失败时照常发请求。ST 关闭 CSRF 时允许无令牌访问。
      }
    }
    const token = this.#csrfToken;
    if (token && token !== "disabled") {
      headers["X-CSRF-Token"] = token;
    }
    return { headers, csrfToken: token };
  }

  /** HTTP 错误 → 人可读中文信息（ST 错误体 {error:{message}}，429 带 quota_error） */
  async #httpErrorMessage(response: Response, label: string | undefined): Promise<string> {
    const raw = await safeText(response);
    const detail = parseErrorDetail(raw);
    // 保留可读原因及标准错误标识，供 Pi 的 isRetryableAssistantError 分类。
    if (response.status === 408) {
      return `请求超时（408 Request Timeout）${suffix(detail.message)}`;
    }
    if (detail.quota) {
      return `模型额度不足（${response.status} insufficient_quota）${suffix(detail.message)}`;
    }
    if (response.status >= 500 && ![500, 502, 503, 504, 524].includes(response.status)) {
      return `服务端请求失败（${response.status} Server error）${suffix(detail.message ?? raw)}`;
    }
    // Agent 连接的 401/403 引导检查独立连接的上游鉴权（ST 原样透传
    // 状态码），不是 ST 会话/CSRF 问题——引导语必须指向上游密钥/端点，不能误导
    if (label) {
      switch (response.status) {
        case 401:
          return `上游鉴权失败（401）——检查 API Key 是否正确${suffix(detail.message)}`;
        case 403:
          return `上游拒绝请求（403）——检查 API Key 权限或端点地址${suffix(detail.message)}`;
        case 429:
          return `请求被限流（429）${suffix(detail.message)}`;
        case 502:
        case 504:
          return `上游网关错误（${response.status}）${suffix(detail.message)}`;
        default:
          return `连接请求失败（${response.status}）${suffix(detail.message ?? raw)}`;
      }
    }
    switch (response.status) {
      case 401:
        return `ST 会话鉴权失败（401）——登录状态失效，请刷新页面后重试${suffix(detail.message)}`;
      case 403:
        return `请求被 ST 拒绝（403）——CSRF 令牌无效，请刷新页面后重试${suffix(detail.message)}`;
      case 429:
        return `请求被限流（429）${suffix(detail.message)}`;
      case 502:
      case 504:
        return `ST 代理上游错误（${response.status}）${suffix(detail.message)}`;
      default:
        return `ST 代理请求失败（${response.status}）${suffix(detail.message ?? raw)}`;
    }
  }
}

/** TauriTavern 用特殊 ID 把代理错误包装成正文，必须在 Pi 发出文本事件前识别。 */
function checkTauriTavernError(data: unknown) {
  const chunk = data as { id?: string; choices?: { delta?: { content?: string } }[] } | null;
  if (typeof chunk?.id !== "string" || !chunk.id.startsWith("tauritavern-error-chunk-")) {
    return;
  }
  const detail = chunk.choices?.[0]?.delta?.content?.trim() || "TauriTavern API 请求失败";
  // 仅连接中断交给填表的网络重试策略，鉴权等错误保留原文。
  const interrupted =
    /^(?:响应读取中断|回應讀取中斷|The response was interrupted while it was being read)/m.test(
      detail,
    );
  throw new Error(interrupted ? "Network error: " + detail : detail);
}

function localizedStreamError(message: string | undefined): string {
  if (message?.includes("Stream ended without finish_reason")) {
    return "响应流意外中断（未收到完成标记，Stream ended without finish_reason）";
  }
  if (message?.includes("Provider finish_reason: content_filter")) {
    return "上游返回 content_filter（内容被过滤）";
  }
  return message ?? "上游返回错误";
}

/** GET /csrf-token 与 ST 客户端使用同一入口。 */
export async function defaultGetCsrfToken(
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const response = await fetchImpl(ST_CSRF_ENDPOINT, signal ? { signal } : undefined);
  if (!response.ok) {
    return undefined;
  }
  const data = (await response.json()) as { token?: unknown };
  return typeof data.token === "string" ? data.token : undefined;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function parseErrorDetail(raw: string): { message?: string; quota?: boolean } {
  if (!raw) {
    return {};
  }
  try {
    const data = JSON.parse(raw) as {
      error?: { message?: unknown; type?: unknown; code?: unknown };
      quota_error?: unknown;
    };
    return {
      message: typeof data.error?.message === "string" ? data.error.message : undefined,
      // 流式错误路径 ST 原样转发上游 body（无 quota_error 包装），需同时认
      // OpenAI 系错误的 type/code = insufficient_quota（chat-completions.js 非流式同款判定）
      quota:
        data.quota_error === true ||
        data.error?.type === "insufficient_quota" ||
        data.error?.code === "insufficient_quota",
    };
  } catch {
    return {};
  }
}

function suffix(detail: string | undefined): string {
  return detail ? `：${detail}` : "";
}

/**
 * 构造插件 LLM 端口（Memory LlmPort）：读 ST 当前配置一次（模型 + 生成参数快照），
 * 之后的 streamFn 是纯函数（model, context, options）。任务开始时调用一次
 * （ticket 13 的填表任务），ST 配置变更在下次任务生效。
 */
export function createStLlmPort(
  getContext: () => StContext,
  options: Omit<StBackendsLlmAdapterOptions, "config"> = {},
): LlmPort {
  const config = readStChatCompletionConfig(getContext());
  if (!config.source) {
    throw new Error("ST 当前 Chat Completion 源未知——请在 ST 的 API 连接中配置 Chat Completion");
  }
  assertStChatCompletionsRoute(config.source, config.modelName);
  if (!config.modelName) {
    throw new Error("ST 当前生成源未配置模型——请在 ST 的 API 连接中检查模型选择");
  }
  const adapter = new StBackendsLlmAdapter({ ...options, config });
  return {
    model: createStBackendsModel(config),
    streamFn: adapter.streamFn,
  };
}

/**
 * Agent 连接端口工厂（ADR 0010 / spec agent-connections）：生成参数仍读 ST
 * 当前配置快照（决策 Q6，连接不覆盖参数），模型/URL/Key 来自连接；请求走
 * ST 同源代理的 custom 路径，通过请求体携带地址与独立请求头。
 */
export function createAgentConnectionLlmPort(
  connection: AgentConnection,
  getContext: () => StContext,
  options: Omit<StBackendsLlmAdapterOptions, "config" | "label"> = {},
): LlmPort {
  // 生成参数读 ST 快照；
  // 不要求 ST 已配置生成源——连接自带 URL/Key/模型，独立于 ST 主连接可用
  const config = readStChatCompletionConfig(getContext());
  const label = agentConnectionLabel(connection.name);
  if (connection.model.trim() === "") {
    throw new Error(`${label} 未配置模型名`);
  }
  const baseUrl = normalizeBaseUrl(connection.baseUrl);
  if (baseUrl === "") {
    throw new Error(`${label} 未配置 Base URL`);
  }
  assertStChatCompletionsRoute("custom", connection.model.trim());
  const adapter = new StBackendsLlmAdapter({ ...options, config, label: connection.name });
  const model = createStBackendsModel({
    ...config,
    modelName: connection.model.trim(),
    source: "custom",
    customUrl: baseUrl,
    customIncludeHeaders: connectionUpstreamHeaders(connection),
  });
  return {
    model,
    streamFn: adapter.streamFn,
  };
}
