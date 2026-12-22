import type { Model } from "@earendil-works/pi-ai";
import {
  normalizeBaseUrl,
  readSessionSettings,
  type SessionSettings,
} from "../../../features/settings/agent-connections.ts";
import type { StContext } from "../chat-adapter.ts";

/**
 * ST 当前对话生成配置（openai.js oai_settings 子集，st-context.js
 * chatCompletionSettings 暴露）。字段名与 ST 内部一致——这是未文档化契约的
 * 一部分，集中隔离在本模块；只声明 LLM 适配器需要的字段，其余不关心。
 */
export interface StChatCompletionSettings {
  /** 当前 Chat Completion source（chat_completion_source 枚举值） */
  chat_completion_source?: unknown;
  temp_openai?: unknown;
  top_p_openai?: unknown;
  freq_pen_openai?: unknown;
  pres_pen_openai?: unknown;
  /** 用户配置的输出 token 预算（openai.js default_settings: 300） */
  openai_max_tokens?: unknown;
  /** 用户配置的上下文 token 预算（default_settings: 4096） */
  openai_max_context?: unknown;
  custom_url?: unknown;
  custom_include_headers?: unknown;
}

/** ST 未提供有效上下文大小时使用的模型元数据。 */
export const ST_DEFAULT_MAX_CONTEXT = 4096;

// ST 1.18.0 中生成代理直接转发 Chat Completions SSE 的源。
// 这里的 URL 供 Pi 判断兼容性，实际端点由 ST 决定。
const ST_CHAT_COMPLETIONS_BASE_URLS = new Map([
  ["openai", "https://api.openai.com/v1"],
  ["openrouter", "https://openrouter.ai/api/v1"],
  ["custom", "https://sillytavern.invalid"],
  ["ai21", "https://api.ai21.com/studio/v1"],
  ["mistralai", "https://api.mistral.ai/v1"],
  ["perplexity", "https://api.perplexity.ai"],
  ["groq", "https://api.groq.com/openai/v1"],
  ["chutes", "https://llm.chutes.ai/v1"],
  ["electronhub", "https://api.electronhub.ai/v1"],
  ["nanogpt", "https://nano-gpt.com/api/v1"],
  ["deepseek", "https://api.deepseek.com/beta"],
  ["aimlapi", "https://api.aimlapi.com/v1"],
  ["xai", "https://api.x.ai/v1"],
  ["pollinations", "https://gen.pollinations.ai/v1"],
  ["moonshot", "https://api.moonshot.ai/v1"],
  ["fireworks", "https://api.fireworks.ai/inference/v1"],
  ["zai", "https://api.z.ai/api/paas/v4"],
  ["siliconflow", "https://api.siliconflow.com/v1"],
  ["minimax", "https://api.minimax.io/v1"],
]);

// 这些旧模型在 ST 的通用代理中会跳过工具，改走文本补全。
const ST_LEGACY_TEXT_MODELS = new Set([
  "gpt-3.5-turbo-instruct",
  "gpt-3.5-turbo-instruct-0914",
  "text-davinci-003",
  "text-davinci-002",
  "text-davinci-001",
  "text-curie-001",
  "text-babbage-001",
  "text-ada-001",
  "code-davinci-002",
  "code-davinci-001",
  "code-cushman-002",
  "code-cushman-001",
  "text-davinci-edit-001",
  "code-davinci-edit-001",
  "text-embedding-ada-002",
  "text-similarity-davinci-001",
  "text-similarity-curie-001",
  "text-similarity-babbage-001",
  "text-similarity-ada-001",
  "text-search-davinci-doc-001",
  "text-search-curie-doc-001",
  "text-search-babbage-doc-001",
  "text-search-ada-doc-001",
  "code-search-babbage-code-001",
  "code-search-ada-code-001",
]);

export function assertStChatCompletionsRoute(source: string, modelName: string): void {
  if (!ST_CHAT_COMPLETIONS_BASE_URLS.has(source)) {
    throw new Error(
      `ST 生成源 ${source} 不支持此 Agent 的 OpenAI 兼容 Chat Completions 工具调用，请选择兼容的连接`,
    );
  }
  if (ST_LEGACY_TEXT_MODELS.has(modelName)) {
    throw new Error(
      `ST 模型 ${modelName} 使用文本补全，请选择支持 Chat Completions 工具调用的模型`,
    );
  }
}

/**
 * pi 模型对象 + ST chat_completion_source。
 *
 * source 随模型走（run 内不变）：st-extension 的 LLM 端口在任务开始时构造
 * 一次模型，请求体需要的 `chat_completion_source` 从模型上取——streamFn 因此
 * 保持 pi 契约的纯函数形状（model, context, options），不隐式读 ST 环境。
 */
export interface StBackendsModel extends Model<"openai-completions">, SessionSettings {
  /** ST chat_completion_source 枚举值（'openai' | 'custom' | …，chat-completions.js switch 派发键） */
  readonly stSource: string;
  /** ST custom 代理路径的上游地址。 */
  readonly customUrl?: string;
  /** 已序列化的请求头快照，后续工具调用沿用同一份请求头。 */
  readonly customIncludeHeaders?: string;
}

/** 从 getContext() 读出的、构造 LLM 端口所需配置（读一次，快照式） */
export interface StChatCompletionConfig {
  /** ST chat_completion_source 枚举值；未知/缺失为空串（由调用方决定抛错时机） */
  readonly source: string;
  /** 当前 source 的模型名（ST getChatCompletionModel 映射，未配置为空串） */
  readonly modelName: string;
  readonly customUrl?: string;
  readonly customIncludeHeaders?: string;
  /** 生成参数；缺失/非法 → undefined（请求体省略该字段，上游用默认值） */
  readonly temperature?: number;
  readonly topP?: number;
  readonly frequencyPenalty?: number;
  readonly presencePenalty?: number;
  /** ST 提供的输出 token 预算；缺失或无效时由上游决定。 */
  readonly maxTokens?: number;
  /** 用户上下文 token 预算；缺失/非法 → ST 默认 4096 */
  readonly contextWindow: number;
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function numberOrDefault(value: unknown, fallback: number): number {
  const parsed = numberOrUndefined(value);
  return parsed !== undefined && parsed > 0 ? parsed : fallback;
}

/**
 * 读取 ST 当前对话生成配置（薄层映射，只取适配器需要的字段）。
 * 读取失败（非 ST 环境/字段缺失）不抛错——由 createStLlmPort 决定何时报错，
 * 保证任何环境下模块不崩。
 */
export function readStChatCompletionConfig(context: StContext): StChatCompletionConfig {
  const settings: StChatCompletionSettings & Record<string, unknown> =
    context.chatCompletionSettings ?? {};
  const source =
    typeof settings.chat_completion_source === "string" ? settings.chat_completion_source : "";
  const modelName =
    typeof context.getChatCompletionModel === "function"
      ? context.getChatCompletionModel(settings)
      : "";
  const maxTokens = numberOrUndefined(settings.openai_max_tokens);
  return {
    source,
    modelName: typeof modelName === "string" ? modelName : "",
    customUrl:
      source === "custom" && typeof settings.custom_url === "string"
        ? normalizeBaseUrl(settings.custom_url) || undefined
        : undefined,
    customIncludeHeaders:
      source === "custom" && typeof settings.custom_include_headers === "string"
        ? settings.custom_include_headers
        : undefined,
    temperature: numberOrUndefined(settings.temp_openai),
    topP: numberOrUndefined(settings.top_p_openai),
    frequencyPenalty: numberOrUndefined(settings.freq_pen_openai),
    presencePenalty: numberOrUndefined(settings.pres_pen_openai),
    maxTokens:
      maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0
        ? maxTokens
        : undefined,
    contextWindow: numberOrDefault(settings.openai_max_context, ST_DEFAULT_MAX_CONTEXT),
  };
}

/** 按当前 ST 配置构造 pi 模型对象（model.id = 模型名，直接进请求体） */
export function createStBackendsModel(
  config: StChatCompletionConfig,
  session?: SessionSettings,
): StBackendsModel {
  return prepareStBackendsModel({
    id: config.modelName,
    name: config.modelName,
    api: "openai-completions",
    provider: "sillytavern",
    baseUrl: ST_CHAT_COMPLETIONS_BASE_URLS.get(config.source) ?? "https://sillytavern.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: config.contextWindow,
    // pi 的模型元数据必须有数值。未知时以上下文窗口为上界；请求单独读取 config。
    maxTokens: config.maxTokens ?? config.contextWindow,
    stSource: config.source,
    customUrl: config.customUrl,
    customIncludeHeaders: config.customIncludeHeaders,
    ...readSessionSettings(session?.sessionMode, session?.sessionHeader),
  });
}

/** 使用上游地址识别兼容性，同时保证 SDK 能构造请求 URL。 */
export function prepareStBackendsModel(model: StBackendsModel): StBackendsModel {
  const candidate = model.customUrl ?? model.baseUrl;
  const endpoint = URL.canParse(candidate) ? new URL(candidate) : undefined;
  const baseUrl =
    endpoint && (endpoint.protocol === "https:" || endpoint.protocol === "http:")
      ? endpoint.href
      : (ST_CHAT_COMPLETIONS_BASE_URLS.get(model.stSource) ?? "https://sillytavern.invalid");
  const usesCompletionTokens =
    (model.stSource === "openai" || model.stSource === "custom") &&
    new URL(baseUrl).hostname === "api.openai.com" &&
    /^(?:o[1-9]|gpt-5(?:\.\d+)?)(?:-|$)/.test(model.id);
  return {
    ...model,
    baseUrl,
    compat: {
      supportsStore: false,
      supportsUsageInStreaming: false,
      supportsStrictMode: false,
      maxTokensField: usesCompletionTokens ? "max_completion_tokens" : "max_tokens",
      ...model.compat,
    },
  };
}
