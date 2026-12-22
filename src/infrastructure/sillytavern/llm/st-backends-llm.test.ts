import { describe, expect, it, vi } from "vitest";
import {
  normalizeContext,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { StBackendsModel } from "./st-completion-settings.ts";
import {
  createAgentConnectionLlmPort,
  createStLlmPort,
  ST_CSRF_ENDPOINT,
  ST_GENERATE_ENDPOINT,
  StBackendsLlmAdapter,
  type StBackendsLlmAdapterOptions,
} from "./st-backends-llm.ts";
import type { StContext } from "../chat-adapter.ts";
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";
import { runFillAgentWithRetry } from "../../../features/agent/fill-agent-retry.ts";

/**
 * 适配器集成测试：mock fetch（可流式 SSE、可注入 AbortSignal），断言
 * pi 事件序列 + 请求形状 + 错误映射。测试覆盖验收标准：
 * 请求形状（ST 特有字段）/ SSE→pi 事件 / tools 透传 / 401/429/断流/超时。
 */

const TEST_CONFIG = {
  source: "openai",
  modelName: "gpt-4o",
  temperature: 1.1,
  topP: 0.9,
  frequencyPenalty: 0.2,
  presencePenalty: 0.3,
  maxTokens: 2048,
  contextWindow: 8192,
};

function testModel(): StBackendsModel {
  return {
    id: "gpt-4o",
    name: "gpt-4o",
    api: "openai-completions",
    provider: "sillytavern",
    baseUrl: "/api/backends/chat-completions",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 4096,
    maxTokens: 300,
    stSource: "openai",
  };
}

/** 构造 SSE 响应：全部块入队后不关闭（等 abort 或显式 [DONE]）；传 signal 则挂到 abort
 * （模拟真实 fetch：请求 signal 中止 → 响应体流 error → reader.read() 拒绝） */
function sseResponse(
  chunks: string[],
  init: ResponseInit = {},
  signal?: AbortSignal | null,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal) {
        signal.addEventListener("abort", () =>
          controller.error(new DOMException("Aborted", "AbortError")),
        );
      }
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (!signal) {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
    ...init,
  });
}

/** 请求 abort 时让响应体流中断的 fetch（signal 取请求自身的 init.signal） */
function abortableFetch(chunks: string[]) {
  return (async (_url: string, init?: RequestInit) =>
    sseResponse(chunks, {}, init?.signal)) as typeof fetch;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

interface MockFetchResult {
  fn: typeof fetch;
  calls: Array<{ url: string; init?: RequestInit }>;
}

/** 记录请求的 mock fetch；handler 返回响应或抛错（模拟网络失败） */
function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): MockFetchResult {
  const calls: MockFetchResult["calls"] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fn, calls };
}

function makeAdapter(options: Partial<StBackendsLlmAdapterOptions> = {}, fetchFn?: typeof fetch) {
  const adapter = new StBackendsLlmAdapter({
    config: TEST_CONFIG,
    fetchImpl: fetchFn,
    getCsrfToken: async () => "csrf-abc",
    ...options,
  });
  return adapter;
}

/** 跑一次 streamFn，返回 { events, message } */
async function runStream(
  adapter: StBackendsLlmAdapter,
  context: Context,
  options?: Parameters<StBackendsLlmAdapter["streamFn"]>[2],
): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage }> {
  const stream = await adapter.streamFn(testModel(), normalizeContext(context), options);
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return { events, message: await stream.result() };
}

function sseEvent(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function textChunk(text: string, finish: string | null = null): unknown {
  return {
    id: "chatcmpl-1",
    choices: [{ index: 0, delta: { content: text }, finish_reason: finish }],
  };
}

describe("StBackendsLlmAdapter.streamFn（SSE → pi 事件流）", () => {
  it.each(["500", "断流", "网络", "408", "501", "TauriTavern"])(
    "填表按 Pi 默认规则处理 %s 并保留原始轮次事件",
    async (failure) => {
      let calls = 0;
      const bodies: unknown[] = [];
      const adapter = makeAdapter(
        {},
        mockFetch((_url, init) => {
          calls++;
          bodies.push(JSON.parse(init?.body as string));
          if (calls === 1) {
            if (failure === "TauriTavern") {
              return sseResponse([
                sseEvent(textChunk("半截响应")),
                sseEvent({
                  id: "tauritavern-error-chunk-123",
                  choices: [
                    {
                      delta: { content: "[API 错误]\n响应读取中断：网络连接可能不稳定。" },
                      finish_reason: null,
                    },
                  ],
                }),
                "data: [DONE]\n\n",
              ]);
            }
            if (failure === "断流") {
              return sseResponse([sseEvent(textChunk("半截响应"))]);
            }
            if (failure === "网络") {
              throw new TypeError("Failed to fetch");
            }
            return jsonResponse({ error: { message: "暂时不可用" } }, { status: Number(failure) });
          }
          return sseResponse([sseEvent(textChunk("完成", "stop"))]);
        }).fn,
      );
      const events: AgentEvent[] = [];
      const result = await runFillAgentWithRetry(
        new Agent({ initialState: { model: testModel(), tools: [] }, streamFn: adapter.streamFn }),
        [{ role: "user", content: "填写", timestamp: 1 }],
        { onEvent: (event) => events.push(event) },
        1000,
        { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      );
      if (["408", "501", "TauriTavern"].includes(failure)) {
        expect(calls).toBe(1);
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toContain(failure === "TauriTavern" ? "响应读取中断" : failure);
        return;
      }
      expect(result.stopReason).toBe("stop");
      expect(calls).toBe(2);
      expect(bodies[1]).toEqual(bodies[0]);
      expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
      if (failure === "断流") {
        expect(events.some((event) => event.type === "message_update")).toBe(true);
        expect(
          events.flatMap((e) =>
            e.type === "message_end" && e.message.role === "assistant" ? [e.message.content] : [],
          )[0],
        ).toEqual([{ type: "text", text: "半截响应" }]);
      }
    },
  );

  it("中文 429 提示沿用 Pi 分类，使用填表设置的重试次数", async () => {
    const mock = mockFetch(() =>
      jsonResponse({ quota_error: true, error: { message: "额度用完" } }, { status: 429 }),
    );
    const adapter = makeAdapter({}, mock.fn);
    const result = await runFillAgentWithRetry(
      new Agent({ initialState: { model: testModel(), tools: [] }, streamFn: adapter.streamFn }),
      [{ role: "user", content: "填写", timestamp: 1 }],
      {},
      1000,
      { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    );
    expect(result.stopReason).toBe("error");
    expect(mock.calls).toHaveLength(3);
  });
  it("文本流：start → text_start/delta… → text_end → done(stop)，终态消息完整", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent(textChunk("你")),
        sseEvent(textChunk("好")),
        sseEvent(textChunk("", "stop")),
        "data: [DONE]\n\n",
      ]),
    );
    const adapter = makeAdapter({}, fetchMock.fn);
    const { events, message } = await runStream(adapter, {
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
    });

    expect(events.map((e) => e.type)).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
      "done",
    ]);
    expect(message.stopReason).toBe("stop");
    expect(message.content).toEqual([{ type: "text", text: "你好" }]);
    expect(message.usage.totalTokens).toBe(0);

    // 请求形状：ST 特有字段 + CSRF 头
    expect(fetchMock.calls).toHaveLength(1);
    const call = fetchMock.calls[0]!;
    expect(call.url).toBe(ST_GENERATE_ENDPOINT);
    const headers = call.init?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-CSRF-Token"]).toBe("csrf-abc");
    expect(new Headers(call.init?.headers).has("Authorization")).toBe(false);
    const body = JSON.parse(call.init?.body as string);
    expect(body.chat_completion_source).toBe("openai");
    expect(body.type).toBe("normal");
    expect(body.model).toBe("gpt-4o");
    expect(body.stream).toBe(true);
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("保留配置的输出预算，不把 4096 上下文的生成限制为一个 token", async () => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("完成", "stop"))]));
    const adapter = makeAdapter({ config: { ...TEST_CONFIG, contextWindow: 4096 } }, fetchMock.fn);
    const result = await runStream(adapter, { messages: [] }, { maxTokens: 128 });
    expect(result.message.stopReason).toBe("stop");
    const body = JSON.parse(fetchMock.calls[0]!.init?.body as string);
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(128);
  });

  it("工具调用流：toolcall_start/delta/end + done(toolUse)，arguments 跨块累积解析", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({
          id: "chatcmpl-2",
          choices: [
            {
              index: 0,
              delta: {
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: "call_9",
                    type: "function",
                    function: { name: "query_records", arguments: "" },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        sseEvent({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '{"table":"c' } }] },
              finish_reason: null,
            },
          ],
        }),
        sseEvent({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: 'haracters"}' } }] },
              finish_reason: "tool_calls",
            },
          ],
        }),
      ]),
    );
    const adapter = makeAdapter({}, fetchMock.fn);
    const { events, message } = await runStream(adapter, {
      messages: [],
      tools: [{ name: "query_records", description: "查询", parameters: {} }],
    });

    const eventsWithContent = events.filter(
      (event) => event.type !== "toolcall_delta" || event.delta !== "",
    );
    expect(eventsWithContent.map((event) => event.type)).toEqual([
      "start",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_delta",
      "toolcall_end",
      "done",
    ]);
    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toEqual([
      {
        type: "toolCall",
        id: "call_9",
        name: "query_records",
        arguments: { table: "characters" },
      },
    ]);

    // tools 透传
    const body = JSON.parse(fetchMock.calls[0]!.init?.body as string);
    expect(body.tools).toEqual([
      {
        type: "function",
        function: { name: "query_records", description: "查询", parameters: {} },
      },
    ]);
    expect(body.tool_choice).toBe("auto");
  });

  it("仅收到 [DONE] 时按 Pi 缺少结束原因报错", async () => {
    const adapter = makeAdapter({}, mockFetch(() => sseResponse(["data: [DONE]\n\n"])).fn);
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("finish_reason");
  });

  it("TauriTavern 错误帧保留原始原因，不作为回答输出", async () => {
    const error = "[API Error]\nInvalid API key";
    const adapter = makeAdapter(
      {},
      mockFetch(() =>
        sseResponse([
          sseEvent({
            id: "tauritavern-error-chunk-123",
            choices: [{ delta: { content: error }, finish_reason: null }],
          }),
          "data: [DONE]\n\n",
        ]),
      ).fn,
    );
    const { message, events } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain(error);
    expect(events.some((event) => event.type === "text_delta")).toBe(false);
  });

  it("普通回答引用 TauriTavern 错误正文时仍可正常完成", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() =>
        sseResponse([
          sseEvent(textChunk("[API 错误]\n响应读取中断：网络连接可能不稳定。", "stop")),
          "data: [DONE]\n\n",
        ]),
      ).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("stop");
  });

  it("finish_reason=length → stopReason length", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() => sseResponse([sseEvent(textChunk("长", "length"))])).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("length");
  });

  it("工具参数被输出上限截断时，填表报告超限而不执行或继续请求", async () => {
    const execute = vi.fn(async () => ({ content: [], details: undefined }));
    const request = vi
      .fn()
      .mockImplementationOnce(() =>
        sseResponse([
          sseEvent({ choices: [{ delta: { reasoning_content: "先查询。" } }] }),
          sseEvent({
            choices: [
              {
                finish_reason: "length",
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", function: { name: "query_records", arguments: "{" } },
                  ],
                },
              },
            ],
          }),
        ]),
      )
      .mockImplementation(() => sseResponse([sseEvent(textChunk("额外回复", "stop"))]));
    const fetchMock = mockFetch(request);
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const agent = new Agent({
      initialState: {
        model: testModel(),
        tools: [
          {
            name: "query_records",
            label: "查表",
            description: "查表",
            parameters: Type.Object({}),
            execute,
          },
        ],
      },
      finishTurn: ({ message }) =>
        message.stopReason === "length" ? { action: "end" } : undefined,
      streamFn: adapter.streamFn,
    });

    const result = await runFillAgentWithRetry(
      agent,
      [{ role: "user", content: "填写", timestamp: 1 }],
      {},
      1000,
      { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    );

    expect(result.stopReason).toBe("length");

    expect(execute).not.toHaveBeenCalled();
    expect(fetchMock.calls).toHaveLength(1);
    expect(result.messages.some((m) => m.role === "toolResult" && m.isError)).toBe(true);
  });

  it("SSE 跨 chunk 边界 + 多字节 UTF-8 字符正确拼接", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() =>
        sseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"你',
          '"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
        ]),
      ).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.content).toEqual([{ type: "text", text: "你好" }]);
  });
});

describe("StBackendsLlmAdapter 思考流（ticket 19）", () => {
  const signedText = { type: "reasoning.text", index: 0, id: "r1", format: "anthropic-claude-v1" };
  const encryptedBlock = { type: "reasoning.encrypted", index: 1, data: "opaque", id: "r2" };

  it.each([
    {
      source: "deepseek",
      deltas: [{ reasoning_content: "先查表。" }, { reasoning_content: " 然后填写。\n" }],
      expectedReasoning: { reasoning_content: "先查表。 然后填写。\n" },
    },
    {
      source: "custom",
      deltas: [{ reasoning_content: "先查表。", reasoning: "先查表。" }],
      expectedReasoning: { reasoning_content: "先查表。" },
    },
    {
      source: "custom",
      deltas: [{ reasoning: "先查表。" }],
      expectedReasoning: { reasoning: "先查表。" },
    },
    {
      source: "openrouter",
      deltas: [
        { reasoning: "先查表。", reasoning_details: [{ ...signedText, text: "先查表。" }] },
        { reasoning_details: [{ ...signedText, text: "再填写。" }] },
        { reasoning_details: [{ ...signedText, signature: "signature" }, encryptedBlock] },
      ],
      expectedReasoning: {
        reasoning_details: [
          { ...signedText, text: "先查表。再填写。", signature: "signature" },
          encryptedBlock,
        ],
      },
    },
    {
      source: "openrouter",
      deltas: [
        {
          reasoning_details: [
            { type: "reasoning.text", id: null, text: "先查表。", signature: "first" },
            { type: "reasoning.text", id: null, text: "再填写。", signature: "second" },
          ],
        },
      ],
      expectedReasoning: {
        reasoning_details: [
          // Pi 将没有标识的同类分片归入同一块。
          { type: "reasoning.text", id: null, text: "先查表。再填写。", signature: "first" },
        ],
      },
    },
    { source: "openai", deltas: [], expectedReasoning: {} },
  ])(
    "$source 填表 Agent 回传工具结果，重发时保留思考与签名",
    async ({ source, deltas, expectedReasoning }) => {
      const request = vi
        .fn()
        .mockImplementationOnce(() =>
          sseResponse([
            ...deltas.map((delta) => sseEvent({ choices: [{ delta }] })),
            sseEvent({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        function: { name: "query_records", arguments: "{}" },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }),
          ]),
        )
        .mockImplementationOnce(() =>
          jsonResponse({ error: { message: "暂时不可用" } }, { status: 503 }),
        )
        .mockImplementationOnce(() => sseResponse([sseEvent(textChunk("完成", "stop"))]));
      const fetchMock = mockFetch(request);
      const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
      const execute = vi.fn(async () => ({
        content: [{ type: "text" as const, text: "两条记录" }],
        details: undefined,
      }));
      const model: StBackendsModel = { ...testModel(), stSource: source };
      const agent = new Agent({
        initialState: {
          model,
          tools: [
            {
              name: "query_records",
              label: "查表",
              description: "查表",
              parameters: Type.Object({}),
              execute,
            },
          ],
        },
        streamFn: adapter.streamFn,
      });

      const result = await runFillAgentWithRetry(
        agent,
        [{ role: "user", content: "填表", timestamp: 1 }],
        {},
        1_000,
        { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      );

      expect(result.answer).toBe("完成");
      expect(execute).toHaveBeenCalledTimes(1);
      expect(fetchMock.calls).toHaveLength(3);
      const secondRequest = JSON.parse(fetchMock.calls[1]!.init?.body as string);
      expect(secondRequest.messages).toEqual([
        { role: "user", content: "填表" },
        {
          role: "assistant",
          ...expectedReasoning,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "query_records", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "两条记录" },
      ]);
      expect(JSON.parse(fetchMock.calls[2]!.init?.body as string)).toEqual(secondRequest);
    },
  );

  it("切换连接但模型相同时，Pi 保留历史正文与思考", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({ choices: [{ delta: { reasoning_content: "先查表。" } }] }),
        sseEvent(textChunk("完成", "stop")),
      ]),
    );
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const model: StBackendsModel = {
      ...testModel(),
      stSource: "custom",
      customUrl: "https://first.example/v1",
    };
    const otherConnection: StBackendsModel = { ...model, customUrl: "https://second.example/v1" };
    const first = await adapter.streamFn(model, normalizeContext({ messages: [] }));
    const reply = await first.result();
    const second = await adapter.streamFn(otherConnection, normalizeContext({ messages: [reply] }));
    await second.result();
    const switched = JSON.parse(fetchMock.calls[1]!.init?.body as string);
    expect(switched.custom_url).toBe(otherConnection.customUrl);
    expect(switched.messages).toEqual([
      { role: "assistant", content: "完成", reasoning_content: "先查表。" },
    ]);
  });

  it("填表连续查表两轮，第三次请求保留系统指令、工具声明和各轮思考", async () => {
    const fetchMock = mockFetch((_, init) => {
      const { messages } = JSON.parse(init!.body as string);
      const turn = messages.filter((m: { role: string }) => m.role === "tool").length + 1;
      if (turn >= 3) {
        return sseResponse([sseEvent(textChunk("完成", "stop"))]);
      }
      const delta = {
        reasoning_content: "步骤" + turn,
        tool_calls: [
          {
            id: "call_" + turn,
            type: "function",
            function: { name: "query_records", arguments: "{}" },
          },
        ],
      };
      return sseResponse([sseEvent({ choices: [{ delta, finish_reason: "tool_calls" }] })]);
    });
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const agent = new Agent({
      initialState: {
        model: testModel(),
        systemPrompt: "按顺序查询",
        tools: [
          {
            name: "query_records",
            label: "查表",
            description: "查表",
            parameters: Type.Object({}),
            execute: async (id) => ({
              content: [{ type: "text", text: "结果 " + id }],
              details: undefined,
            }),
          },
        ],
      },
      streamFn: adapter.streamFn,
    });
    const result = await runFillAgentWithRetry(
      agent,
      [{ role: "user", content: "填表", timestamp: 1 }],
      {},
      5000,
      { enabled: false, maxRetries: 0, baseDelayMs: 1 },
    );
    expect(result.answer).toBe("完成");
    expect(fetchMock.calls).toHaveLength(3);
    const last = JSON.parse(fetchMock.calls[2]!.init?.body as string);
    expect(last.tools).toMatchObject([{ function: { name: "query_records" } }]);
    expect(last.messages).toMatchObject([
      { role: "system", content: "按顺序查询" },
      { role: "user", content: "填表" },
      { role: "assistant", reasoning_content: "步骤1", tool_calls: [{ id: "call_1" }] },
      { role: "tool", tool_call_id: "call_1", content: "结果 call_1" },
      { role: "assistant", reasoning_content: "步骤2", tool_calls: [{ id: "call_2" }] },
      { role: "tool", tool_call_id: "call_2", content: "结果 call_2" },
    ]);
  });

  it("切换模型时 Pi 移除思考，历史正文不混入旧推理", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({ choices: [{ delta: { reasoning_content: "旧思考" } }] }),
        sseEvent(textChunk("历史正文", "stop")),
      ]),
    );
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const { message } = await runStream(adapter, { messages: [] });
    const next = await adapter.streamFn(
      { ...testModel(), id: "other" },
      normalizeContext({ messages: [message] }),
    );
    await next.result();
    const body = JSON.parse(fetchMock.calls[1]!.init?.body as string);
    expect(body.messages).toEqual([{ role: "assistant", content: "历史正文" }]);
  });

  it("Pi delta.reasoning_text：thinking_start/delta/end + ThinkingContent 块；请求带 include_reasoning", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({
          id: "chatcmpl-t",
          choices: [{ index: 0, delta: { reasoning_text: "我在" }, finish_reason: null }],
        }),
        sseEvent({
          choices: [{ index: 0, delta: { reasoning_text: "思考" }, finish_reason: null }],
        }),
        sseEvent({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
    );
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const { events, message } = await runStream(adapter, {
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
    });

    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_delta",
      "thinking_end",
      "done",
    ]);
    expect(message.stopReason).toBe("stop");
    expect(message.content).toMatchObject([{ type: "thinking", thinking: "我在思考" }]);

    const body = JSON.parse(fetchMock.calls[0]!.init?.body as string);
    expect(body.include_reasoning).toBe(true);
  });

  it("reasoning_content 风格：OpenAI 兼容推理模型字段同样累积为独立块", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({
          choices: [{ index: 0, delta: { reasoning_content: "推理" }, finish_reason: null }],
        }),
        sseEvent({
          choices: [{ index: 0, delta: { reasoning_content: "中" }, finish_reason: null }],
        }),
        sseEvent({ choices: [{ index: 0, delta: { content: "回答" }, finish_reason: "stop" }] }),
      ]),
    );
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const { events, message } = await runStream(adapter, { messages: [] });

    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_delta",
      "text_start",
      "text_delta",
      "thinking_end",
      "text_end",
      "done",
    ]);
    expect(message.content).toMatchObject([
      { type: "thinking", thinking: "推理中" },
      { type: "text", text: "回答" },
    ]);
  });

  it("思考与工具调用穿插：contentIndex 隔离，思考块不进入 tool_calls 累积", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({
          choices: [{ index: 0, delta: { reasoning_text: "先想" }, finish_reason: null }],
        }),
        sseEvent({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "query_records", arguments: "" },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        sseEvent({
          choices: [{ index: 0, delta: { reasoning_text: "再想" }, finish_reason: null }],
        }),
        sseEvent({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] },
              finish_reason: "tool_calls",
            },
          ],
        }),
      ]),
    );
    const adapter = makeAdapter({ includeReasoning: true }, fetchMock.fn);
    const { events, message } = await runStream(adapter, {
      messages: [],
      tools: [{ name: "query_records", description: "查询", parameters: {} }],
    });

    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toMatchObject([
      { type: "thinking", thinking: "先想再想" },
      { type: "toolCall", id: "call_1", name: "query_records", arguments: {} },
    ]);

    // 思考事件 contentIndex 恒 0，工具事件 contentIndex 恒 1：不互相污染
    const thinkingIndexes = events
      .filter(
        (e) =>
          e.type === "thinking_start" || e.type === "thinking_delta" || e.type === "thinking_end",
      )
      .map((e) => (e as { contentIndex: number }).contentIndex);
    expect(thinkingIndexes).toEqual([0, 0, 0, 0]);
    const toolIndexes = events
      .filter(
        (event) =>
          event.type === "toolcall_start" ||
          event.type === "toolcall_end" ||
          (event.type === "toolcall_delta" && event.delta !== ""),
      )
      .map((e) => (e as { contentIndex: number }).contentIndex);
    expect(toolIndexes).toEqual([1, 1, 1]);
  });

  it("includeReasoning=false 传给 ST，若上游仍返回思考则由 Pi 解析", async () => {
    const fetchMock = mockFetch(() =>
      sseResponse([
        sseEvent({
          choices: [{ index: 0, delta: { reasoning_text: "仍然返回" }, finish_reason: null }],
        }),
        sseEvent({
          choices: [{ index: 0, delta: { content: "正常回答" }, finish_reason: "stop" }],
        }),
      ]),
    );
    const adapter = makeAdapter({}, fetchMock.fn);
    const { events, message } = await runStream(adapter, { messages: [] });

    expect(message.content).toMatchObject([
      { type: "thinking", thinking: "仍然返回" },
      { type: "text", text: "正常回答" },
    ]);
    expect(events.some((e) => e.type.startsWith("thinking"))).toBe(true);

    const body = JSON.parse(fetchMock.calls[0]!.init?.body as string);
    expect(body.include_reasoning).toBe(false);
  });
});

describe("StBackendsLlmAdapter 错误路径", () => {
  it("最终工具参数 JSON 被截断时，Agent 不执行无参工具", async () => {
    let requests = 0;
    const fetchMock = mockFetch(() =>
      ++requests > 1
        ? sseResponse([sseEvent(textChunk("完成", "stop"))])
        : sseResponse([
            sseEvent({
              choices: [
                {
                  finish_reason: "tool_calls",
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        function: { name: "submit_proposal", arguments: "{" },
                      },
                    ],
                  },
                },
              ],
            }),
          ]),
    );
    const adapter = makeAdapter({}, fetchMock.fn);
    const execute = vi.fn(async () => ({ content: [], details: undefined }));
    const agent = new Agent({
      initialState: {
        model: testModel(),
        tools: [
          {
            name: "submit_proposal",
            label: "完成",
            description: "完成",
            parameters: Type.Object({}),
            execute,
          },
        ],
      },
      streamFn: adapter.streamFn,
    });
    const result = await runFillAgentWithRetry(
      agent,
      [{ role: "user", content: "填写", timestamp: 1 }],
      {},
      1000,
      { enabled: true, maxRetries: 0, baseDelayMs: 1 },
    );
    expect(result.stopReason).toBe("stop");
    expect(execute).not.toHaveBeenCalled();
    expect(fetchMock.calls).toHaveLength(2);
  });
  it("401 → error 事件 + 鉴权提示；CSRF 缓存被清（下次重取）", async () => {
    const getCsrfToken = vi.fn(async () => "token-1");
    const fetchMock = mockFetch(() =>
      jsonResponse({ error: { message: "Unauthorized" } }, { status: 401 }),
    );
    const adapter = makeAdapter({ getCsrfToken }, fetchMock.fn);
    const { events, message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("Unauthorized");
    expect(events.at(-1)?.type).toBe("error");
    // 第二次调用重新取令牌
    const fetchMock2 = mockFetch(() => sseResponse([sseEvent(textChunk("ok", "stop"))]));
    const adapter2 = makeAdapter({ getCsrfToken }, fetchMock2.fn);
    await runStream(adapter2, { messages: [] });
    expect(getCsrfToken).toHaveBeenCalledTimes(2);
  });

  it("HTTP 429 错误由 Pi 直接解析", async () => {
    const quota = makeAdapter(
      {},
      mockFetch(() =>
        jsonResponse(
          { error: { message: "insufficient_quota" }, quota_error: true },
          { status: 429 },
        ),
      ).fn,
    );
    const { message: quotaMessage } = await runStream(quota, { messages: [] });
    expect(quotaMessage.errorMessage).toContain("insufficient_quota");

    const plain = makeAdapter(
      {},
      mockFetch(() => jsonResponse({ error: { message: "rate limited" } }, { status: 429 })).fn,
    );
    const { message: plainMessage } = await runStream(plain, { messages: [] });
    expect(plainMessage.errorMessage).toContain("rate limited");
  });

  it("500 带 ST 错误体 → 上游 message 透出", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() => jsonResponse({ error: { message: "Upstream exploded" } }, { status: 500 }))
        .fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.errorMessage).toContain("Upstream exploded");
  });

  it("网络错误（fetch 抛 TypeError）→ error 事件不抛异常", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() => {
        throw new TypeError("Failed to fetch");
      }).fn,
    );
    const { events, message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("Failed to fetch");
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("流中断（EOF 无 [DONE] 无 finish_reason）→ 断流提示", async () => {
    const adapter = makeAdapter({}, mockFetch(() => sseResponse([sseEvent(textChunk("一半"))])).fn);
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("finish_reason");
  });

  it("SSE 数据非 JSON → 解析失败提示", async () => {
    const adapter = makeAdapter({}, mockFetch(() => sseResponse(["data: not-json\n\n"])).fn);
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("malformed server-sent event JSON");
  });

  it('流中上游错误 chunk（{"error":…}）→ 真实原因透出而非断流误报', async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() =>
        sseResponse([
          sseEvent(textChunk("开头")),
          sseEvent({ error: { message: "upstream blew up mid-stream" } }),
        ]),
      ).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("upstream blew up mid-stream");
    expect(message.errorMessage).not.toContain("响应流意外中断");
  });

  it("429 上游错误体 type=insufficient_quota（流式原样转发）→ 保留上游原文", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() =>
        jsonResponse(
          { error: { message: "You exceeded your current quota", type: "insufficient_quota" } },
          { status: 429 },
        ),
      ).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.errorMessage).toContain("You exceeded your current quota");
  });

  it("signal 在调用前已 aborted → 直接 aborted 不发起请求", async () => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("不该有"))]));
    const controller = new AbortController();
    controller.abort();
    const adapter = makeAdapter({}, fetchMock.fn);
    const { message } = await runStream(adapter, { messages: [] }, { signal: controller.signal });
    expect(message.stopReason).toBe("aborted");
    expect(fetchMock.calls).toHaveLength(0);
  });

  it("AbortSignal 取消 → aborted", async () => {
    const controller = new AbortController();
    const adapter = makeAdapter(
      {},
      abortableFetch([sseEvent(textChunk("开")), sseEvent(textChunk("始"))]),
    );
    const stream = await adapter.streamFn(testModel(), normalizeContext({ messages: [] }), {
      signal: controller.signal,
    });
    const events: AssistantMessageEvent[] = [];
    const reader = stream[Symbol.asyncIterator]();
    let first = await reader.next();
    while (!first.done) {
      events.push(first.value);
      if (first.value.type === "text_delta") {
        break;
      }
      first = await reader.next();
    }
    controller.abort();
    for (let next = await reader.next(); !next.done; next = await reader.next()) {
      events.push(next.value);
    }
    const message = await stream.result();
    expect(message.stopReason).toBe("aborted");
    expect(message.errorMessage).toMatch(/abort/i);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("超时（timeoutMs）→ aborted", async () => {
    const adapter = makeAdapter({ timeoutMs: 30 }, abortableFetch([sseEvent(textChunk("等"))]));
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.stopReason).toBe("aborted");
    expect(message.errorMessage).toMatch(/abort/i);
  });

  it.each(["取消", "超时"])("获取 CSRF 令牌期间可以%s", async (reason) => {
    const requests = mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const controller = new AbortController();
    const adapter = makeAdapter({ getCsrfToken: undefined, timeoutMs: 100 }, requests.fn);
    const stream = await adapter.streamFn(testModel(), normalizeContext({ messages: [] }), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(requests.calls[0]?.url).toBe(ST_CSRF_ENDPOINT));
    if (reason === "取消") {
      controller.abort();
    }

    const result = await stream.result();
    expect(result.stopReason).toBe("aborted");
    expect(result.errorMessage).toMatch(/abort/i);
    expect(requests.calls).toHaveLength(1);
    expect(requests.calls[0]?.init?.signal?.aborted).toBe(true);
  });

  it("CSRF 令牌为 'disabled'（ST 关闭 CSRF）时不带 X-CSRF-Token", async () => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("ok", "stop"))]));
    const adapter = makeAdapter({ getCsrfToken: async () => "disabled" }, fetchMock.fn);
    await runStream(adapter, { messages: [] });
    const headers = fetchMock.calls[0]!.init?.headers as Record<string, string>;
    expect(headers["X-CSRF-Token"]).toBeUndefined();
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("缺省 CSRF 获取走 GET /csrf-token（响应 {token}）", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === ST_CSRF_ENDPOINT) {
        return jsonResponse({ token: "csrf-real" });
      }
      return sseResponse([sseEvent(textChunk("ok", "stop"))]);
    }) as typeof fetch;
    const adapter = makeAdapter({ getCsrfToken: undefined }, fn);
    await runStream(adapter, { messages: [] });
    expect(calls[0]!.url).toBe(ST_CSRF_ENDPOINT);
    const headers = calls[1]!.init?.headers as Record<string, string>;
    expect(headers["X-CSRF-Token"]).toBe("csrf-real");
  });
});

describe("createStLlmPort（读 ST 当前配置）", () => {
  function fakeContext(overrides: Partial<StContext> = {}): StContext {
    return {
      chatId: "story",
      chatCompletionSettings: {
        chat_completion_source: "openai",
        temp_openai: 0.7,
        top_p_openai: 0.9,
        freq_pen_openai: 0,
        pres_pen_openai: 0,
        openai_max_tokens: 1024,
        openai_max_context: 8192,
      },
      getChatCompletionModel: (settings) =>
        settings.chat_completion_source === "openai" ? "gpt-4o" : "",
      ...overrides,
    };
  }

  it("端口模型带 ST 配置（模型名/source/上下文预算）", () => {
    const port = createStLlmPort(() => fakeContext());
    expect(port.model.id).toBe("gpt-4o");
    expect((port.model as StBackendsModel).stSource).toBe("openai");
    expect(port.model.contextWindow).toBe(8192);
    expect(port.model.maxTokens).toBe(1024);
    expect(typeof port.streamFn).toBe("function");
  });

  it.each([undefined, "", 0, -1, "abc", 1.5])(
    "ST 输出预算为 %j 时，请求省略 max_tokens",
    async (value) => {
      const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("好", "stop"))]));
      const port = createStLlmPort(
        () =>
          fakeContext({
            chatCompletionSettings: { chat_completion_source: "openai", openai_max_tokens: value },
          }),
        { fetchImpl: fetchMock.fn, getCsrfToken: async () => "t" },
      );
      await (await port.streamFn(port.model, normalizeContext({ messages: [] }))).result();
      expect(JSON.parse(fetchMock.calls[0]!.init?.body as string)).not.toHaveProperty("max_tokens");
    },
  );

  it("生成源未知 → 中文报错", () => {
    expect(() => createStLlmPort(() => fakeContext({ chatCompletionSettings: {} }))).toThrow(
      /Chat Completion 源未知/,
    );
  });

  it.each(["claude", "makersuite"])("拒绝使用 %s 原生协议的主连接", (source) => {
    const context = fakeContext({ chatCompletionSettings: { chat_completion_source: source } });
    expect(() => createStLlmPort(() => context)).toThrow(/OpenAI.*Chat Completions/i);
  });

  it("模型未配置 → 中文报错", () => {
    expect(() => createStLlmPort(() => fakeContext({ getChatCompletionModel: () => "" }))).toThrow(
      /未配置模型/,
    );
  });

  it("端口 streamFn 可直接跑通（请求体带 stSource）", async () => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("好", "stop"))]));
    const port = createStLlmPort(() => fakeContext(), {
      fetchImpl: fetchMock.fn,
      getCsrfToken: async () => "t",
    });
    const stream = await port.streamFn(
      port.model,
      normalizeContext({
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      }),
    );
    const message = await stream.result();
    expect(message.stopReason).toBe("stop");
    const body = JSON.parse(fetchMock.calls[0]!.init?.body as string);
    expect(body.chat_completion_source).toBe("openai");
    expect(body.model).toBe("gpt-4o");
    expect(body.max_tokens).toBe(1024);
  });
});
describe("StBackendsLlmAdapter 上游错误", () => {
  it("上游错误原文不附加连接名称", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() =>
        jsonResponse({ error: { message: "Invalid API key provided" } }, { status: 401 }),
      ).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.errorMessage).not.toContain("Agent 连接 [DeepSeek 主用]");
    expect(message.errorMessage).toContain("Invalid API key provided");
  });

  it("跟随 ST 当前连接时保留原始鉴权错误", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() => jsonResponse({ error: { message: "Unauthorized" } }, { status: 401 })).fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.errorMessage).not.toContain("Agent 连接");
    expect(message.errorMessage).toContain("Unauthorized");
  });

  it("流内错误原文不附加连接名称", async () => {
    const adapter = makeAdapter(
      {},
      mockFetch(() => sseResponse([sseEvent({ error: { message: "context length exceeded" } })]))
        .fn,
    );
    const { message } = await runStream(adapter, { messages: [] });
    expect(message.errorMessage).not.toContain("Agent 连接 [本地 vLLM]");
    expect(message.errorMessage).toContain("context length exceeded");
  });
});

describe("createAgentConnectionLlmPort（ADR 0010：Agent 连接端口工厂）", () => {
  function fakeContext(overrides: Partial<StContext> = {}): StContext {
    return {
      chatId: "story",
      chatCompletionSettings: {
        chat_completion_source: "openai",
        temp_openai: 0.7,
        openai_max_tokens: 1024,
        openai_max_context: 8192,
      },
      getChatCompletionModel: () => "gpt-4o",
      ...overrides,
    };
  }

  it("端口模型带连接信息：模型名/URL/Key + ST 快照参数", () => {
    const port = createAgentConnectionLlmPort(
      {
        id: "c1",
        name: "DeepSeek 主用",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-1",
        model: "deepseek-chat",
      },
      () => fakeContext(),
    );
    expect(port.model.id).toBe("deepseek-chat");
    expect((port.model as StBackendsModel).stSource).toBe("custom");
    expect((port.model as StBackendsModel).customUrl).toBe("https://api.deepseek.com/v1");
    expect((port.model as StBackendsModel).customIncludeHeaders).toBe(
      JSON.stringify({ Authorization: "Bearer sk-1" }),
    );
    // 生成参数仍来自 ST 快照（决策 Q6：连接不覆盖参数）
    expect(port.model.contextWindow).toBe(8192);
    expect(port.model.maxTokens).toBe(1024);
    expect(typeof port.streamFn).toBe("function");
  });

  it.each([
    ["https://opencode.ai/zen/v1", undefined, "x-opencode-session"],
    ["https://api.commandcode.ai/inference/v1", "auto", "CommandCode-Session-Id"],
    ["https://api.openai.com/v1", undefined, "prompt_cache_key"],
    ["http://lan/v1", "commandcode", "CommandCode-Session-Id"],
    ["http://lan/v1", "opencode", "x-opencode-session"],
    ["http://lan/v1", "custom", "X-Route"],
    ["http://lan/v1", "openai", "prompt_cache_key"],
    ["https://api.openai.com/v1", "off", undefined],
    ["https://api.commandcode.ai.example.com/v1", undefined, undefined],
    ["http://lan/opencode.ai", undefined, undefined],
  ] as const)("生成经 %s，模式 %s 只向上游传递会话标识 %s", async (baseUrl, sessionMode, field) => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("好", "stop"))]));
    const port = createAgentConnectionLlmPort(
      {
        id: "c",
        name: "test",
        baseUrl,
        apiKey: "k",
        model: "m",
        sessionMode,
        sessionHeader: "X-Route",
      },
      () => fakeContext(),
      { fetchImpl: fetchMock.fn, getCsrfToken: async () => "csrf" },
    );
    for (const sessionId of ["first", "second"]) {
      const stream = await port.streamFn(port.model, normalizeContext({ messages: [] }), {
        sessionId,
      });
      expect((await stream.result()).stopReason).toBe("stop");
      const init = fetchMock.calls.at(-1)!.init!;
      expect(init.headers).toEqual({ "Content-Type": "application/json", "X-CSRF-Token": "csrf" });
      const body = JSON.parse(init.body as string);
      expect(body).not.toHaveProperty("prompt_cache_key");
      expect(JSON.parse(body.custom_include_headers)).toEqual({
        Authorization: "Bearer k",
        ...(field && field !== "prompt_cache_key" ? { [field]: sessionId } : {}),
      });
      expect(body.custom_include_body).toBe(
        field === "prompt_cache_key" ? JSON.stringify({ prompt_cache_key: sessionId }) : undefined,
      );
    }
  });

  it("URL 规范化在工厂完成：粘贴完整 /chat/completions 地址不双拼", () => {
    const port = createAgentConnectionLlmPort(
      {
        id: "c1",
        name: "x",
        baseUrl: "https://api.deepseek.com/v1/chat/completions/",
        apiKey: "sk-1",
        model: "m",
      },
      () => fakeContext(),
    );
    expect((port.model as StBackendsModel).customUrl).toBe("https://api.deepseek.com/v1");
  });

  it("无 Key 连接：显式空 Authorization 隔离宿主凭据", () => {
    const port = createAgentConnectionLlmPort(
      {
        id: "c1",
        name: "本地",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "",
        model: "local-model",
      },
      () => fakeContext(),
    );
    expect((port.model as StBackendsModel).customIncludeHeaders).toBe(
      JSON.stringify({ Authorization: "" }),
    );
  });

  it("streamFn 通过 custom 代理发送连接请求头，并在工具调用间保留快照", async () => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("好", "stop"))]));
    const headers = { authorization: "Basic custom", "X-Tenant": "generation-tenant" };
    const port = createAgentConnectionLlmPort(
      {
        id: "c1",
        name: "DeepSeek 主用",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-1",
        model: "deepseek-chat",
        customHeaders: headers,
      },
      () => fakeContext(),
      { fetchImpl: fetchMock.fn, getCsrfToken: async () => "t" },
    );
    headers["X-Tenant"] = "changed-after-task-start";
    const stream = await port.streamFn(
      port.model,
      normalizeContext({
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      }),
    );
    const message = await stream.result();
    expect(message.stopReason).toBe("stop");
    expect(fetchMock.calls[0]!.url).toBe(ST_GENERATE_ENDPOINT);
    const body = JSON.parse(fetchMock.calls[0]!.init?.body as string);
    expect(body.custom_url).toBe("https://api.deepseek.com/v1");
    expect(JSON.parse(body.custom_include_headers)).toEqual({
      Authorization: "Basic custom",
      "X-Tenant": "generation-tenant",
    });
    const second = await port.streamFn(
      port.model,
      normalizeContext({
        messages: [{ role: "user", content: "next", timestamp: 2 }],
      }),
    );
    await second.result();
    expect(JSON.parse(fetchMock.calls[1]!.init?.body as string).custom_include_headers).toBe(
      body.custom_include_headers,
    );
    expect(body.reverse_proxy).toBeUndefined();
    expect(body.proxy_password).toBeUndefined();
    expect(body.model).toBe("deepseek-chat");
    expect(body.chat_completion_source).toBe("custom");
  });

  it("ST 无生成配置时，独立 Agent 连接照常发送且省略输出预算", async () => {
    const fetchMock = mockFetch(() => sseResponse([sseEvent(textChunk("好", "stop"))]));
    const port = createAgentConnectionLlmPort(
      { id: "c1", name: "x", baseUrl: "https://x", apiKey: "", model: "m" },
      () => fakeContext({ chatCompletionSettings: {} }),
      { fetchImpl: fetchMock.fn, getCsrfToken: async () => "t" },
    );
    expect(port.model.id).toBe("m");
    expect((port.model as StBackendsModel).customUrl).toBe("https://x");
    // ST 未配置时的兜底默认值（openai_max_context 缺失 → 4096）
    expect(port.model.contextWindow).toBe(4096);
    await (await port.streamFn(port.model, normalizeContext({ messages: [] }))).result();
    expect(JSON.parse(fetchMock.calls[0]!.init?.body as string)).not.toHaveProperty("max_tokens");
  });

  it("连接缺模型名 → 报错指向连接本身（而非误导性 ST 提示）", () => {
    expect(() =>
      createAgentConnectionLlmPort(
        {
          id: "c1",
          name: "DeepSeek 主用",
          baseUrl: "https://api.deepseek.com/v1",
          apiKey: "",
          model: "",
        },
        () => fakeContext(),
      ),
    ).toThrow(/Agent 连接 \[DeepSeek 主用\].*模型/);
  });

  it("连接缺 Base URL → 报错指向连接本身", () => {
    expect(() =>
      createAgentConnectionLlmPort(
        { id: "c1", name: "DeepSeek 主用", baseUrl: "", apiKey: "", model: "m" },
        () => fakeContext(),
      ),
    ).toThrow(/Agent 连接 \[DeepSeek 主用\].*URL/);
  });
});
