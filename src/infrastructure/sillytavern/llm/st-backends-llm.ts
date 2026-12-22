import { stream as streamChatCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import type { StreamFn } from "@earendil-works/pi-agent-core";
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
  readonly fetchImpl?: typeof fetch;
  readonly getCsrfToken?: (signal: AbortSignal) => Promise<string | undefined>;
  readonly timeoutMs?: number;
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
    const { config, includeReasoning = false } = this.#options;
    const stModel = model as StBackendsModel;
    assertStChatCompletionsRoute(stModel.stSource, model.id);
    const upstream = prepareStBackendsModel(stModel);
    const timeout = AbortSignal.timeout(
      options?.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_ST_GENERATE_TIMEOUT_MS,
    );
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let proxyError: Response | undefined;
    return streamChatCompletions(upstream, context, {
      apiKey: "sillytavern",
      // ST 会重建上游请求。关闭 Pi 自动注入，在 Custom 代理参数里按连接策略传递。
      cacheRetention: "none",
      maxRetries: 0,
      maxTokens: options?.maxTokens ?? config.maxTokens,
      temperature: options?.temperature ?? config.temperature,
      signal,
      onProviderStreamEvent: checkTauriTavernError,
      onPayload: (payload) =>
        buildStGenerateBody(
          upstream,
          payload as Record<string, unknown>,
          config,
          includeReasoning,
          options?.sessionId,
        ),
      onResponse: async () => {
        if (proxyError) {
          throw new Error(await proxyError.text());
        }
      },
      fetch: async (_, init) => {
        const { headers, csrfToken } = await this.#requestHeaders(signal);
        signal.throwIfAborted();
        const response = await this.#fetch(ST_GENERATE_ENDPOINT, {
          method: "POST",
          headers,
          body: init?.body,
          signal,
        });
        if ((response.status === 401 || response.status === 403) && csrfToken === this.#csrfToken) {
          this.#csrfToken = undefined;
        }
        // ST 会把代理错误放在成功响应的 JSON 里，正常 SSE 可能没有 Content-Type。
        if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
          proxyError = response;
        }
        if (response.ok && response.body && !proxyError) {
          return new Response(response.body.pipeThrough(new TransformStream(), { signal }), {
            headers: response.headers,
            status: response.status,
          });
        }
        return response;
      },
    });
  };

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
}

// TauriTavern 将代理错误作为特殊正文块发送，必须在 text_delta 前识别。
function checkTauriTavernError(data: unknown) {
  const chunk = data as { id?: string; choices?: { delta?: { content?: string } }[] } | null;
  if (typeof chunk?.id !== "string" || !chunk.id.startsWith("tauritavern-error-chunk-")) {
    return;
  }
  const detail = chunk.choices?.[0]?.delta?.content?.trim() || "TauriTavern API 请求失败";
  throw new Error(detail);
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
  options: Omit<StBackendsLlmAdapterOptions, "config"> = {},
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
  const adapter = new StBackendsLlmAdapter({ ...options, config });
  const model = createStBackendsModel(
    {
      ...config,
      modelName: connection.model.trim(),
      source: "custom",
      customUrl: baseUrl,
      customIncludeHeaders: connectionUpstreamHeaders(connection),
    },
    connection,
  );
  return {
    model,
    streamFn: adapter.streamFn,
  };
}
