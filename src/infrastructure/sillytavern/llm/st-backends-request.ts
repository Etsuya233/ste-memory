import { parse } from "yaml";
import type { StBackendsModel, StChatCompletionConfig } from "./st-completion-settings.ts";

const providers = new Map<string, "opencode" | "commandcode" | "openai">([
  ["opencode.ai", "opencode"],
  ["api.commandcode.ai", "commandcode"],
  ["api.openai.com", "openai"],
]);
const sessionHeaders = {
  opencode: "x-opencode-session",
  commandcode: "CommandCode-Session-Id",
};

/** ST Custom 支持 YAML 对象或按顺序合并的对象列表。解析失败时不在错误中回显密钥。 */
function parseHeaders(source?: string): Record<string, unknown> {
  if (!source?.trim()) {
    return {};
  }
  const value: unknown = parse(source, { prettyErrors: false });
  const groups: unknown[] = Array.isArray(value) ? value : [value];
  return Object.fromEntries(
    groups.flatMap((group) =>
      group && typeof group === "object" && !Array.isArray(group) ? Object.entries(group) : [],
    ),
  );
}

function sessionParameters(model: StBackendsModel, sessionId?: string) {
  // ST 原生源不会合并 custom_include_*，也不能替它切换服务地址和凭据。
  if (!sessionId || model.stSource !== "custom") {
    return {};
  }
  const mode =
    !model.sessionMode || model.sessionMode === "auto"
      ? providers.get(new URL(model.baseUrl).hostname)
      : model.sessionMode;
  if (mode === "openai") {
    return { custom_include_body: JSON.stringify({ prompt_cache_key: sessionId }) };
  }
  if (!mode || mode === "off") {
    return {};
  }
  const name = mode === "custom" ? model.sessionHeader : sessionHeaders[mode];
  if (!name) {
    return {};
  }
  const headers = parseHeaders(model.customIncludeHeaders);
  if (Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) {
    return {};
  }
  return { custom_include_headers: JSON.stringify({ ...headers, [name]: sessionId }) };
}

/** 包装 Pi 生成的 Chat Completions 载荷，补上 ST 代理和生成参数。 */
export function buildStGenerateBody(
  model: StBackendsModel,
  payload: Record<string, unknown>,
  config: StChatCompletionConfig,
  includeReasoning: boolean,
  sessionId?: string,
): Record<string, unknown> {
  const messages = Array.isArray(payload.messages)
    ? (payload.messages as Record<string, unknown>[]).map((message) =>
        message.role === "assistant" && message.content === null
          ? { ...message, content: undefined }
          : message,
      )
    : payload.messages;
  return {
    ...payload,
    messages,
    type: "normal",
    chat_completion_source: model.stSource,
    include_reasoning: includeReasoning,
    top_p: config.topP,
    frequency_penalty: config.frequencyPenalty,
    presence_penalty: config.presencePenalty,
    custom_url: model.customUrl,
    custom_include_headers: model.customIncludeHeaders,
    ...sessionParameters(model, sessionId),
    ...(Array.isArray(payload.tools) && payload.tools.length > 0 ? { tool_choice: "auto" } : {}),
  };
}
