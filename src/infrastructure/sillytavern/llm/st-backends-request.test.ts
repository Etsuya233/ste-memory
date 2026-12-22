import { describe, expect, it } from "vitest";
import { buildStGenerateBody } from "./st-backends-request.ts";
import { createStBackendsModel, readStChatCompletionConfig } from "./st-completion-settings.ts";

const config = {
  source: "openai",
  modelName: "gpt-4o",
  topP: 0.9,
  frequencyPenalty: 0.2,
  presencePenalty: 0.3,
  contextWindow: 8192,
};

describe("buildStGenerateBody", () => {
  it.each([
    ["https://opencode.ai/zen/go/v1", "x-opencode-session"],
    ["https://api.commandcode.ai/provider/v1", "CommandCode-Session-Id"],
  ])("跟随 ST Custom %s 合并 YAML 请求头，手动设置的同名头优先", (customUrl, name) => {
    const snapshot = readStChatCompletionConfig({
      chatCompletionSettings: {
        chat_completion_source: "custom",
        custom_url: customUrl,
        custom_include_headers:
          "- X-Project: first\n- X-Project: last\n  Authorization: Bearer test",
      },
      getChatCompletionModel: () => "test",
    });
    const model = createStBackendsModel(snapshot);
    const body = buildStGenerateBody(model, {}, snapshot, false, "assistant-1");
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      "X-Project": "last",
      Authorization: "Bearer test",
      [name]: "assistant-1",
    });
    const customIncludeHeaders = name.toUpperCase() + ": manual";
    expect(
      buildStGenerateBody({ ...model, customIncludeHeaders }, {}, snapshot, false, "assistant-2")
        .custom_include_headers,
    ).toBe(customIncludeHeaders);
  });

  it("ST 原生 OpenAI 源不接收 Custom 参数", () => {
    const body = buildStGenerateBody(createStBackendsModel(config), {}, config, false, "session");
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      type: "normal",
      chat_completion_source: "openai",
      include_reasoning: false,
      top_p: config.topP,
      frequency_penalty: config.frequencyPenalty,
      presence_penalty: config.presencePenalty,
    });
  });

  it("保留 Pi 的消息、工具和预算，并补齐 ST 生成参数", () => {
    const payload = {
      messages: [{ role: "user", content: "查询" }],
      model: "gpt-4o",
      temperature: 0.1,
      max_completion_tokens: 128,
      stream: true,
      tools: [{ type: "function", function: { name: "query_records" } }],
    };
    const body = buildStGenerateBody(createStBackendsModel(config), payload, config, true);

    expect(body).toMatchObject({
      ...payload,
      type: "normal",
      chat_completion_source: "openai",
      include_reasoning: true,
      top_p: 0.9,
      frequency_penalty: 0.2,
      presence_penalty: 0.3,
      tool_choice: "auto",
    });
    expect(body).not.toHaveProperty("max_tokens");
    expect(payload).not.toHaveProperty("type");
  });

  it("跟随 ST Custom 时使用任务开始时的上游地址和请求头", () => {
    const settings = {
      chat_completion_source: "custom",
      custom_url: "https://api.deepseek.com/v1/chat/completions/",
      custom_include_headers: '{"X-Tenant":"original"}',
      openai_max_tokens: "128",
    };
    const snapshot = readStChatCompletionConfig({
      chatCompletionSettings: settings,
      getChatCompletionModel: () => "deepseek-reasoner",
    });
    settings.custom_url = "https://another.example/v1";
    settings.custom_include_headers = '{"X-Tenant":"new"}';
    const model = createStBackendsModel(snapshot);

    expect(model.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(snapshot.maxTokens).toBe(128);
    expect(buildStGenerateBody(model, { messages: [], tools: [] }, snapshot, false)).toMatchObject({
      chat_completion_source: "custom",
      custom_url: "https://api.deepseek.com/v1",
      custom_include_headers: '{"X-Tenant":"original"}',
      include_reasoning: false,
    });
    expect(buildStGenerateBody(model, { tools: [] }, snapshot, false)).not.toHaveProperty(
      "tool_choice",
    );
  });

  it("未配置时 JSON 不携带预算或 ST Custom 字段", () => {
    const emptyConfig = { source: "openai", modelName: "gpt-4o", contextWindow: 4096 };
    const body = buildStGenerateBody(createStBackendsModel(emptyConfig), {}, emptyConfig, false);
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      type: "normal",
      chat_completion_source: "openai",
      include_reasoning: false,
    });
  });

  it.each([
    ["o3-mini", "openai", undefined, "max_completion_tokens"],
    ["gpt-5", "openai", undefined, "max_completion_tokens"],
    ["gpt-5-mini", "openai", undefined, "max_completion_tokens"],
    ["gpt-5.1", "openai", undefined, "max_completion_tokens"],
    ["gpt-5.4-mini", "custom", "https://api.openai.com/v1", "max_completion_tokens"],
    ["gpt-5.4-mini", "custom", "https://proxy.example/v1", "max_tokens"],
    ["gpt-50.1", "openai", undefined, "max_tokens"],
    ["o3.1", "openai", undefined, "max_tokens"],
    ["o3-mini", "deepseek", undefined, "max_tokens"],
  ])("模型 %s 经 %s（%s）使用 %s", (modelName, source, customUrl, expectedField) => {
    const model = createStBackendsModel({ ...config, modelName, source, customUrl });
    expect(model.compat?.maxTokensField).toBe(expectedField);
  });
});
