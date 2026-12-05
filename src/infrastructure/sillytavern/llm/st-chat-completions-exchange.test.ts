import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createStChatCompletionsExchange } from "./st-chat-completions-exchange.ts";
import { createStBackendsModel } from "./st-completion-settings.ts";

const model = createStBackendsModel({ source: "custom", modelName: "fixture", contextWindow: 100 });

function event(delta: Record<string, unknown>, finishReason?: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`;
}

function assistant(stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [
      { type: "thinking", thinking: "推理" },
      { type: "toolCall", id: "first", name: "read", arguments: {} },
      { type: "toolCall", id: "second", name: "read", arguments: {} },
    ],
    timestamp: 0,
    stopReason,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

describe("ST Chat Completions exchange", () => {
  it("forwards ordinary multi-line SSE unchanged across UTF-8 byte boundaries", async () => {
    const frame =
      ': heartbeat\r\nid: 1\r\ndata: {"choices": [\r\ndata: {"delta":{"content":"你"},"finish_reason":"stop"}]}\r\n\r\n';
    const bytes = new TextEncoder().encode(frame);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) {
          controller.enqueue(Uint8Array.of(byte));
        }
        controller.close();
      },
    });
    const exchange = createStChatCompletionsExchange(model, true);
    expect(await exchange.observeResponse(new Response(source)).text()).toBe(frame);
  });

  it("drops SSE frames without a payload while preserving signed and terminal events", async () => {
    const exchange = createStChatCompletionsExchange(model, true);
    const signed = event({
      tool_calls: [
        {
          index: 0,
          id: "first",
          function: { name: "read", arguments: "{}" },
          extra_content: { google: { thought_signature: "signature" } },
        },
      ],
    });
    const terminal = `${event({}, "tool_calls")}data: [DONE]\n\n`;
    const stream = `event: ping\n\n${signed}data:\n\n${terminal}data: `;

    expect(await exchange.observeResponse(new Response(stream)).text()).toBe(signed + terminal);
  });

  it.each(['{"table":', '{"table":"notes"}'])(
    "returns an output limit error for a tool response stopped at length with arguments %s",
    async (args) => {
      const exchange = createStChatCompletionsExchange(model, true);
      const stream = event(
        { tool_calls: [{ index: 0, id: "first", function: { name: "read", arguments: args } }] },
        "length",
      );
      await exchange.observeResponse(new Response(stream)).text();
      const message: AssistantMessage = {
        ...assistant("length"),
        content: [{ type: "toolCall", id: "first", name: "read", arguments: {} }],
      };

      expect(exchange.finish(message)).toMatchObject({
        stopReason: "error",
        errorMessage: "模型输出达到上限，工具调用未完成",
      });
    },
  );

  it("preserves ordinary text when the response stops at length", async () => {
    const exchange = createStChatCompletionsExchange(model, true);
    const text = "部分输出";
    await exchange.observeResponse(new Response(event({ content: text }, "length"))).text();
    const message: AssistantMessage = { ...assistant("length"), content: [{ type: "text", text }] };

    expect(exchange.finish(message)).toBe(message);
  });

  it("correlates out-of-order signature fragments by tool index and retains existing wire fields", async () => {
    const exchange = createStChatCompletionsExchange(model, true);
    const stream =
      event({
        reasoning_content: "推理",
        tool_calls: [
          { index: 0, id: "first", function: { name: "read", arguments: '{"table":' } },
          { index: 1, id: "second", function: { name: "read", arguments: "{}" } },
        ],
      }) +
      event(
        {
          tool_calls: [
            { index: 1, extra_content: { google: { thought_signature: "signature-2" } } },
            {
              index: 0,
              function: { arguments: '"notes"}' },
              extra_content: { google: { thought_signature: "signature-1" } },
            },
          ],
        },
        "tool_calls",
      );
    await exchange.observeResponse(new Response(stream)).text();
    const message = exchange.finish(assistant("toolUse"));
    expect(message.stopReason).toBe("toolUse");
    expect(message.content[1]).toMatchObject({ arguments: { table: "notes" } });

    const payload = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "second" },
            { id: "first", extra_content: { other: "preserved", google: { option: "preserved" } } },
          ],
        },
      ],
    };
    exchange.decorateRequest({ messages: [message] }, payload);
    expect(payload.messages[0]).toEqual({
      role: "assistant",
      reasoning_content: "推理",
      tool_calls: [
        { id: "second", extra_content: { google: { thought_signature: "signature-2" } } },
        {
          id: "first",
          extra_content: {
            other: "preserved",
            google: { option: "preserved", thought_signature: "signature-1" },
          },
        },
      ],
    });

    const foreign = createStChatCompletionsExchange({ ...model, connectionId: "other" }, true);
    const foreignPayload = { messages: [{ role: "assistant", tool_calls: [{ id: "first" }] }] };
    foreign.decorateRequest({ messages: [message] }, foreignPayload);
    expect(foreignPayload.messages[0]).toEqual({
      role: "assistant",
      tool_calls: [{ id: "first" }],
    });
    expect(foreign.prepareContext({ messages: [message] }).messages[0]?.content).toEqual(
      message.content.slice(1),
    );
  });

  it("preserves legacy complete events without a trailing SSE separator", async () => {
    const exchange = createStChatCompletionsExchange(model, true);
    const frame = event({ content: "完整" }, "stop");
    expect(await exchange.observeResponse(new Response(frame.trimEnd())).text()).toBe(frame);
  });
});
