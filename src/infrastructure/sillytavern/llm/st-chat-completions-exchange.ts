import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { extractSseData, SseEventParser } from "./sse-parse.ts";
import type { StBackendsModel } from "./st-completion-settings.ts";

const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "thinking"] as const;
type ReasoningField = (typeof REASONING_FIELDS)[number];
type JsonObject = Record<string, unknown>;
type ReasoningDetail = JsonObject & { type: string };

interface ExchangeMetadata {
  source: string;
  customUrl?: string;
  connectionId?: string;
  reasoningField?: ReasoningField;
  reasoningText: string;
  reasoningDetails: ReasoningDetail[];
  googleSignatures: Record<string, string>;
}

type ExchangeMessage = AssistantMessage & { stChatCompletions?: ExchangeMetadata };

interface ObservedToolCall {
  id?: string;
  arguments?: string;
  invalidArguments?: boolean;
  thoughtSignature?: string;
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function objectItems(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(asObject).filter((item) => item !== undefined) : [];
}

function isComplete(message: AssistantMessage): boolean {
  return message.stopReason === "stop" || message.stopReason === "toolUse";
}

function appendReasoningDetails(details: ReasoningDetail[], incoming: unknown): void {
  const priorCount = details.length;
  const merged = new Set<number>();
  for (const item of objectItems(incoming)) {
    if (typeof item.type !== "string") {
      continue;
    }
    const detail = item as ReasoningDetail;
    const field = detail.type === "reasoning.text" ? "text" : "summary";
    if (detail.type === "reasoning.text" || detail.type === "reasoning.summary") {
      const matching = details.slice(0, priorCount).flatMap((earlier, index) => {
        const sameIndex = typeof detail.index === "number" && earlier.index === detail.index;
        const sameId = stringValue(detail.id) !== undefined && earlier.id === detail.id;
        const compatible = ["index", "id", "format"].every(
          (key) => earlier[key] == null || detail[key] == null || earlier[key] === detail[key],
        );
        return earlier.type === detail.type && (sameIndex || sameId) && compatible ? [index] : [];
      });
      const index = matching[0];
      const earlier = index === undefined ? undefined : details[index];
      // A signature closes a text block. An opaque block or a block without an identity is atomic.
      if (
        index !== undefined &&
        earlier &&
        matching.length === 1 &&
        !merged.has(index) &&
        !stringValue(earlier.signature)
      ) {
        const prefix = stringValue(earlier[field]);
        const suffix = stringValue(detail[field]);
        details[index] = {
          ...earlier,
          ...Object.fromEntries(Object.entries(detail).filter(([, value]) => value != null)),
          ...(prefix !== undefined ? { [field]: prefix + (suffix ?? "") } : {}),
        };
        merged.add(index);
        continue;
      }
    }
    details.push(detail);
  }
}

function parseToolArguments(raw: string): JsonObject | undefined {
  // Some gateways use an empty argument string for a parameterless tool.
  if (raw === "") {
    return {};
  }
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Retains wire metadata that Pi does not represent and checks its lenient streaming JSON at EOF. */
export function createStChatCompletionsExchange(model: StBackendsModel, includeReasoning: boolean) {
  const metadata: ExchangeMetadata = {
    source: model.stSource,
    customUrl: model.customUrl,
    connectionId: model.connectionId,
    reasoningText: "",
    reasoningDetails: [],
    googleSignatures: {},
  };
  const callsByIndex = new Map<number, ObservedToolCall>();
  const callsById = new Map<string, ObservedToolCall>();
  let observedToolCount = 0;
  let finishReasonSeen = false;
  let doneSeen = false;
  let responseError: string | undefined;

  function observeToolCall(delta: JsonObject): void {
    const index = typeof delta.index === "number" ? delta.index : undefined;
    const id = stringValue(delta.id);
    let call =
      (index === undefined ? undefined : callsByIndex.get(index)) ??
      (id === undefined ? undefined : callsById.get(id));
    if (!call) {
      call = {};
      observedToolCount++;
    }
    if (index !== undefined) {
      callsByIndex.set(index, call);
    }
    if (id !== undefined) {
      if ((call.id && call.id !== id) || (callsById.has(id) && callsById.get(id) !== call)) {
        responseError ??= "上游响应包含不一致的工具调用 ID";
      }
      call.id = id;
      callsById.set(id, call);
    }
    const fn = asObject(delta.function);
    call.invalidArguments ||= delta.custom != null;
    if (typeof fn?.arguments === "string") {
      call.arguments = (call.arguments ?? "") + fn.arguments;
    } else if (fn?.arguments != null) {
      call.invalidArguments = true;
    }
    const google = asObject(asObject(delta.extra_content)?.google);
    call.thoughtSignature ??= stringValue(google?.thought_signature);
  }

  function observeFrame(frame: string, eof = false): string | undefined {
    const data = extractSseData(frame).trim();
    if (!data) {
      return undefined;
    }
    if (doneSeen) {
      return frame;
    }
    // Preserve ST's handling of a complete final event followed immediately by EOF.
    if (eof) {
      frame += "\n\n";
    }
    if (data === "[DONE]") {
      doneSeen = true;
      // Pi requires finish_reason. Older compatible gateways may send only the sentinel.
      return finishReasonSeen ? frame : `data: {"choices":[{"finish_reason":"stop"}]}\n\n${frame}`;
    }
    let chunk: JsonObject | undefined;
    try {
      chunk = asObject(JSON.parse(data));
    } catch {
      responseError ??= "SSE 数据解析失败";
      return frame;
    }
    const error = asObject(chunk?.error);
    if (
      chunk?.quota_error === true ||
      error?.type === "insufficient_quota" ||
      error?.code === "insufficient_quota"
    ) {
      responseError ??= `模型额度不足（insufficient_quota）${stringValue(error?.message) ? `：${error?.message}` : ""}`;
    } else if (chunk?.error != null) {
      responseError ??= stringValue(error?.message) ?? stringValue(chunk.error);
    }
    const choice = Array.isArray(chunk?.choices) ? asObject(chunk.choices[0]) : undefined;
    const delta = asObject(choice?.delta);
    // TauriTavern 将流错误包装成正文再发送 [DONE]。只按宿主帧 ID 识别，避免误判模型引用的报错。
    if (stringValue(chunk?.id)?.startsWith("tauritavern-error-chunk-")) {
      const detail = stringValue(delta?.content)?.trim() || "TauriTavern API 请求失败";
      // 仅为明确的断流补充 Pi 自动重试所需的网络错误标识。
      const interrupted =
        /^(?:响应读取中断|回應讀取中斷|The response was interrupted while it was being read)/m.test(
          detail,
        );
      responseError ??= interrupted ? `Network error: ${detail}` : detail;
      return undefined;
    }
    finishReasonSeen ||= !!stringValue(choice?.finish_reason);
    if (!delta) {
      return frame;
    }
    objectItems(delta.tool_calls).forEach(observeToolCall);
    if (!includeReasoning) {
      const fields = [...REASONING_FIELDS, "reasoning_details"];
      if (!fields.some((field) => field in delta)) {
        return frame;
      }
      fields.forEach((field) => delete delta[field]);
    } else {
      appendReasoningDetails(metadata.reasoningDetails, delta.reasoning_details);
      const field = REASONING_FIELDS.find((key) => stringValue(delta[key]) !== undefined);
      if (field) {
        const text = delta[field] as string;
        metadata.reasoningField ??= field;
        metadata.reasoningText += text;
        if (field !== "thinking") {
          return frame;
        }
        // Pi exposes reasoning_content as thinking events. Keep the original alias for replay.
        delta.reasoning_content = text;
      } else {
        return frame;
      }
    }
    return `data: ${JSON.stringify(chunk)}\n\n`;
  }

  function observeResponse(response: Response): Response {
    if (!response.ok || !response.body) {
      return response;
    }
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const parser = new SseEventParser();
    function forwardFrame(
      frame: string,
      controller: TransformStreamDefaultController<Uint8Array>,
      eof = false,
    ): void {
      const observed = observeFrame(frame, eof);
      if (observed !== undefined) {
        controller.enqueue(encoder.encode(observed));
      }
    }
    function forward(text: string, controller: TransformStreamDefaultController<Uint8Array>): void {
      for (const frame of parser.pushFrames(text)) {
        forwardFrame(frame, controller);
      }
    }
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          forward(decoder.decode(chunk, { stream: true }), controller);
        },
        flush(controller) {
          forward(decoder.decode(), controller);
          const pending = parser.finishFrame();
          if (pending) {
            forwardFrame(pending, controller, true);
          }
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  function finish(message: AssistantMessage): AssistantMessage {
    if (message.stopReason === "aborted") {
      return message;
    }
    if (
      message.stopReason === "length" &&
      (observedToolCount > 0 || message.content.some((block) => block.type === "toolCall"))
    ) {
      // Pi would otherwise generate synthetic tool failures and start another turn.
      return { ...message, stopReason: "error", errorMessage: "模型输出达到上限，工具调用未完成" };
    }
    if (responseError) {
      return { ...message, stopReason: "error", errorMessage: responseError };
    }
    const signatureEntries: [string, string][] = [];
    if (isComplete(message)) {
      const toolCalls = message.content.filter((block) => block.type === "toolCall");
      if (
        toolCalls.length !== observedToolCount ||
        new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length
      ) {
        return { ...message, stopReason: "error", errorMessage: "上游响应包含无法关联的工具调用" };
      }
      for (const toolCall of toolCalls) {
        const raw = callsById.get(toolCall.id);
        const args =
          raw?.arguments !== undefined && !raw.invalidArguments
            ? parseToolArguments(raw.arguments)
            : undefined;
        if (!raw || !toolCall.name || !args) {
          return {
            ...message,
            stopReason: "error",
            errorMessage: "工具调用参数不是完整有效的 JSON 对象",
          };
        }
        toolCall.arguments = args;
        if (raw.thoughtSignature) {
          signatureEntries.push([toolCall.id, raw.thoughtSignature]);
        }
      }
    }
    if (metadata.reasoningField || metadata.reasoningDetails.length || signatureEntries.length) {
      const output: ExchangeMessage = {
        ...message,
        stChatCompletions: { ...metadata, googleSignatures: Object.fromEntries(signatureEntries) },
      };
      return output;
    }
    return message;
  }

  function matchesConnection(message: AssistantMessage, captured: ExchangeMetadata): boolean {
    return (
      message.model === model.id &&
      message.api === model.api &&
      message.provider === model.provider &&
      captured.source === model.stSource &&
      captured.customUrl === model.customUrl &&
      captured.connectionId === model.connectionId
    );
  }

  function prepareContext(context: Context): Context {
    return {
      ...context,
      messages: context.messages.map((message) => {
        const captured =
          message.role === "assistant" ? (message as ExchangeMessage).stChatCompletions : undefined;
        if (message.role !== "assistant" || !captured) {
          return message;
        }
        const replay =
          matchesConnection(message, captured) && isComplete(message) && includeReasoning;
        // Pi converts cross-model thinking blocks to assistant text and keys its encrypted data by tool ID.
        const content = message.content.flatMap<AssistantMessage["content"][number]>((block) => {
          if (block.type === "thinking") {
            return [];
          }
          if (
            block.type === "toolCall" &&
            !replay &&
            block.thoughtSignature &&
            captured.reasoningDetails.some(
              (detail) => JSON.stringify(detail) === block.thoughtSignature,
            )
          ) {
            const call = { ...block };
            delete call.thoughtSignature;
            return [call];
          }
          return [block];
        });
        return { ...message, content };
      }),
    };
  }

  function decorateRequest(context: Context, payload: JsonObject): void {
    // Pi skips failed or contentless assistants. Match the remaining ordered turns to the wire messages.
    const assistants = prepareContext(context).messages.filter(
      (message): message is AssistantMessage =>
        message.role === "assistant" &&
        message.stopReason !== "error" &&
        message.stopReason !== "aborted" &&
        message.content.some(
          (block) =>
            block.type === "toolCall" ||
            (block.type === "text" && block.text.trim().length > 0) ||
            (block.type === "thinking" &&
              !block.redacted &&
              block.thinking.trim().length > 0 &&
              (model.compat?.requiresThinkingAsText ||
                message.model !== model.id ||
                message.provider !== model.provider ||
                message.api !== model.api)),
        ),
    );
    const wireMessages = objectItems(payload.messages);
    const wireAssistants = wireMessages.filter(
      (message, index) =>
        message.role === "assistant" &&
        !(
          model.compat?.requiresAssistantAfterToolResult &&
          message.content === "I have processed the tool results." &&
          message.tool_calls === undefined &&
          wireMessages[index - 1]?.role === "tool" &&
          wireMessages[index + 1]?.role === "user"
        ),
    );
    const needsReplay = (message: AssistantMessage, captured: ExchangeMetadata): boolean =>
      isComplete(message) &&
      matchesConnection(message, captured) &&
      ((includeReasoning &&
        (captured.reasoningField !== undefined || captured.reasoningDetails.length > 0)) ||
        Object.keys(captured.googleSignatures).length > 0);
    if (assistants.length !== wireAssistants.length) {
      if (
        assistants.some((message) => {
          const captured = (message as ExchangeMessage).stChatCompletions;
          return captured && needsReplay(message, captured);
        })
      ) {
        throw new Error("无法将上游推理数据与已序列化的助手消息对应");
      }
      return;
    }
    assistants.forEach((message, index) => {
      const captured = (message as ExchangeMessage).stChatCompletions;
      const wire = wireAssistants[index];
      if (!wire || !captured || !needsReplay(message, captured)) {
        return;
      }
      const wireCalls = objectItems(wire.tool_calls);
      const wireIds = new Set(wireCalls.map((call) => call.id));
      if (message.content.some((block) => block.type === "toolCall" && !wireIds.has(block.id))) {
        throw new Error("无法将上游推理数据与已序列化的工具调用对应");
      }
      if (includeReasoning) {
        if (captured.reasoningDetails.length > 0) {
          wire.reasoning_details = captured.reasoningDetails;
        } else if (captured.reasoningField) {
          wire[captured.reasoningField] = captured.reasoningText;
        }
      }
      for (const call of wireCalls) {
        const id = stringValue(call.id);
        const signature =
          id && Object.hasOwn(captured.googleSignatures, id) && captured.googleSignatures[id];
        if (signature) {
          const extraContent = asObject(call.extra_content);
          call.extra_content = {
            ...extraContent,
            google: { ...asObject(extraContent?.google), thought_signature: signature },
          };
        }
      }
    });
  }

  return { prepareContext, decorateRequest, observeResponse, finish };
}
