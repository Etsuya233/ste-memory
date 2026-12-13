import type { AgentEvent } from "@earendil-works/pi-agent-core";

/**
 * 时间线片段（ADR 0013）：一条 Agent 回复按真实发生顺序排列的条目。
 * - thinking：思考片段（累积文本，纯文本渲染）；
 * - text：文本片段（累积文本，Markdown 渲染）；
 * - tool：工具调用卡（callId、工具名、参数、结果/错误、执行中标记 running）。
 */
export type AgentSegment =
  | { readonly kind: "thinking"; readonly text: string }
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly callId: string;
      readonly name: string;
      readonly args: unknown;
      /** 执行中标记：tool_start 置 true，tool_result 到达置 false（结果可能合法为 undefined）。 */
      readonly running: boolean;
      readonly result: unknown | undefined;
      readonly isError: boolean;
    };

/** Agent 展示事件（由本模块从 pi AgentEvent 翻译）。 */
export type AgentSegmentEvent =
  | { readonly type: "thinking_delta"; readonly text: string }
  | { readonly type: "message_delta"; readonly text: string }
  | {
      readonly type: "tool_start";
      readonly callId: string;
      readonly name: string;
      readonly args: unknown;
    }
  | {
      readonly type: "tool_result";
      readonly callId: string;
      readonly name: string;
      readonly result: unknown;
      readonly isError: boolean;
    };

/**
 * 片段构建规则（ADR 0013）：增量追加进末端片段（同类型合并）；类型切换开新片段；
 * 工具卡独立条目、结果按 callId 回填。事件流无轮次边界，分段全部由类型切换驱动。
 */
function appendDelta(
  segments: readonly AgentSegment[],
  kind: "thinking" | "text",
  text: string,
): readonly AgentSegment[] {
  const last = segments[segments.length - 1];
  if (last !== undefined && last.kind === kind) {
    return [...segments.slice(0, -1), { ...last, text: last.text + text }];
  }
  return [...segments, { kind, text }];
}

export function applySegmentEvent(
  segments: readonly AgentSegment[],
  event: AgentSegmentEvent,
): readonly AgentSegment[] {
  switch (event.type) {
    case "thinking_delta":
      return appendDelta(segments, "thinking", event.text);
    case "message_delta":
      return appendDelta(segments, "text", event.text);
    case "tool_start":
      return [
        ...segments,
        {
          kind: "tool",
          callId: event.callId,
          name: event.name,
          args: event.args,
          running: true,
          result: undefined,
          isError: false,
        },
      ];
    case "tool_result": {
      const index = segments.findIndex(
        (segment) => segment.kind === "tool" && segment.callId === event.callId,
      );
      const tool = segments[index];
      if (tool?.kind !== "tool") {
        return segments;
      }
      return segments.with(index, {
        ...tool,
        running: false,
        result: event.result,
        isError: event.isError,
      });
    }
  }
}
/** pi AgentEvent → 展示事件（未映射的事件类型返回空数组，不产生噪音）。 */
export function translateAgentEvent(event: AgentEvent): readonly AgentSegmentEvent[] {
  switch (event.type) {
    case "message_update": {
      const delta = event.assistantMessageEvent;
      if (delta.type === "text_delta") {
        return [{ type: "message_delta", text: delta.delta }];
      }
      if (delta.type === "thinking_delta") {
        return [{ type: "thinking_delta", text: delta.delta }];
      }
      return [];
    }
    case "tool_execution_start":
      return [
        { type: "tool_start", callId: event.toolCallId, name: event.toolName, args: event.args },
      ];
    case "tool_execution_end":
      return [
        {
          type: "tool_result",
          callId: event.toolCallId,
          name: event.toolName,
          // Pi 抛错时 details 可能是空对象，错误原文只出现在 content 中。
          result: event.isError ? event.result : toolResultDetails(event.result),
          isError: event.isError,
        },
      ];
    default:
      return [];
  }
}

/** 工具执行结果取结构化 details（query_records 的 QueryRecordsToolResult），没有则回退原值。 */
function toolResultDetails(result: unknown): unknown {
  if (typeof result === "object" && result !== null && "details" in result) {
    return (result as { readonly details: unknown }).details;
  }
  return result;
}
