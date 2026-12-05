import type { StBackendsModel, StChatCompletionConfig } from "./st-completion-settings.ts";

/** 包装 Pi 生成的 Chat Completions 载荷，补上 ST 代理和生成参数。 */
export function buildStGenerateBody(
  model: StBackendsModel,
  payload: Record<string, unknown>,
  config: StChatCompletionConfig,
  includeReasoning: boolean,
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
    ...(Array.isArray(payload.tools) && payload.tools.length > 0 ? { tool_choice: "auto" } : {}),
  };
}
