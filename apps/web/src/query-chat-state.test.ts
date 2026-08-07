import { describe, expect, it } from "vitest";
import {
  applyChatEvent,
  applyProposalSnapshot,
  chatHistoryMessages,
  createPendingAssistantMessage,
  createUserMessage,
  finalizeInFlight,
  type ChatUiMessage,
} from "./query-chat-state.ts";
import type { ProposalSnapshot } from "./api/chat.ts";

const USER = "user-1";
const PENDING = "assistant-1";

function pendingState(): ChatUiMessage[] {
  return [createUserMessage(USER, "谁受伤了？"), createPendingAssistantMessage(PENDING)];
}

function doneAssistant(id: string, text: string): ChatUiMessage {
  const pending = createPendingAssistantMessage(id);
  return pending.kind === "assistant" ? { ...pending, status: "done", text } : pending;
}

function erroredAssistant(id: string, error: string): ChatUiMessage {
  const pending = createPendingAssistantMessage(id);
  return pending.kind === "assistant" ? { ...pending, status: "error", error } : pending;
}

function assistantOf(
  messages: readonly ChatUiMessage[],
): Extract<ChatUiMessage, { kind: "assistant" }> {
  const message = messages[1];
  if (!message || message.kind !== "assistant") {
    throw new Error("expected assistant message");
  }
  return message;
}

describe("applyChatEvent", () => {
  it("done 携带提交结果时记录到消息（交互式填写自动落库摘要）", () => {
    let messages = pendingState();
    messages = applyChatEvent(messages, PENDING, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
      commit: { status: "committed", created: 1, updated: 0, deleted: 0 },
    });

    expect(assistantOf(messages)).toMatchObject({
      status: "done",
      commit: { status: "committed", created: 1, updated: 0, deleted: 0 },
    });
  });

  it("done 携带提交失败结果时记录错误信息", () => {
    let messages = pendingState();
    messages = applyChatEvent(messages, PENDING, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
      commit: { status: "failed", error: "记录已被他人修改" },
    });

    expect(assistantOf(messages)).toMatchObject({
      status: "done",
      commit: { status: "failed", error: "记录已被他人修改" },
    });
  });

  it("done 无提交结果时消息不带 commit（查询模式 / 未产生提案）", () => {
    let messages = pendingState();
    messages = applyChatEvent(messages, PENDING, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
    });

    const assistant = assistantOf(messages);
    expect(assistant.status).toBe("done");
    expect("commit" in assistant ? assistant.commit : undefined).toBeUndefined();
  });

  it("累积思考与回答增量", () => {
    let messages = pendingState();
    messages = applyChatEvent(messages, PENDING, { type: "thinking_delta", text: "先查表" });
    messages = applyChatEvent(messages, PENDING, { type: "thinking_delta", text: "再过滤" });
    messages = applyChatEvent(messages, PENDING, { type: "message_delta", text: "云烬" });
    messages = applyChatEvent(messages, PENDING, { type: "message_delta", text: "受伤" });

    const assistant = assistantOf(messages);
    expect(assistant).toMatchObject({
      kind: "assistant",
      thinking: "先查表再过滤",
      text: "云烬受伤",
    });
  });

  it("工具调用开始推入卡片，结果按 callId 回填", () => {
    let messages = pendingState();
    messages = applyChatEvent(messages, PENDING, {
      type: "tool_start",
      callId: "call-1",
      name: "query_records",
      args: { table: "characters" },
    });
    const started = assistantOf(messages);
    expect(started).toMatchObject({
      kind: "assistant",
      toolCalls: [{ callId: "call-1", name: "query_records", isError: false }],
    });
    expect(started.toolCalls[0]!.result).toBeUndefined();

    messages = applyChatEvent(messages, PENDING, {
      type: "tool_result",
      callId: "call-1",
      name: "query_records",
      result: { table: "characters", total: 1, records: [] },
      isError: false,
    });
    expect(assistantOf(messages).toolCalls[0]).toMatchObject({
      result: { table: "characters", total: 1, records: [] },
      isError: false,
    });
  });

  it("done / error 切换终态，未知 callId 的结果不生效", () => {
    let messages = pendingState();
    messages = applyChatEvent(messages, PENDING, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
    });
    expect(messages[1]).toMatchObject({ status: "done" });

    messages = applyChatEvent(messages, PENDING, {
      type: "tool_result",
      callId: "ghost",
      name: "query_records",
      result: null,
      isError: true,
    });
    expect(messages[1]).toMatchObject({ status: "done", toolCalls: [] });

    messages = applyChatEvent(messages, "other-pending", { type: "error", message: "超时" });
    expect(messages[1]).toMatchObject({ status: "done" });

    messages = applyChatEvent(messages, PENDING, { type: "error", message: "鉴权失败" });
    expect(messages[1]).toMatchObject({ status: "error", error: "鉴权失败" });
  });
});

describe("applyProposalSnapshot", () => {
  const pending: ProposalSnapshot = {
    operations: [
      {
        mutationId: "M1",
        op: "create",
        tableKey: "characters",
        tempId: "tmp:1",
        patch: { name: "云烬" },
      },
    ],
  };

  it("done 携带快照时整体覆盖（待审轮：服务端渲染的最新 state）", () => {
    const next = applyProposalSnapshot(pending, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
      proposal: {
        operations: [
          { ...pending.operations[0]!, patch: { name: "林夏" } },
          {
            mutationId: "M2",
            op: "delete",
            tableKey: "characters",
            recordId: "record-9",
            expectedRevisionId: "rev-9",
            patch: {},
          },
        ],
      },
    });
    expect(next?.operations).toHaveLength(2);
    expect(next?.operations[0]?.patch).toEqual({ name: "林夏" });
  });

  it("提交成功（done 无快照）→ 清除", () => {
    const next = applyProposalSnapshot(pending, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
      commit: { status: "committed", created: 1, updated: 0, deleted: 0 },
    });
    expect(next).toBeUndefined();
  });

  it("提交失败 → 保留待审内容（done 携带同内容快照，等效覆盖）", () => {
    const next = applyProposalSnapshot(pending, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
      commit: { status: "failed", error: "记录已被他人修改" },
      proposal: pending,
    });
    expect(next).toEqual(pending);
  });

  it("done 无 commit 无快照（drop 全部后结束）→ 清除", () => {
    const next = applyProposalSnapshot(pending, {
      type: "done",
      stopReason: "stop",
      errorMessage: null,
    });
    expect(next).toBeUndefined();
  });

  it("非 done 事件（思考/回答/工具/error）不影响快照", () => {
    expect(applyProposalSnapshot(pending, { type: "thinking_delta", text: "x" })).toEqual(pending);
    expect(applyProposalSnapshot(pending, { type: "message_delta", text: "x" })).toEqual(pending);
    expect(applyProposalSnapshot(pending, { type: "error", message: "超时" })).toEqual(pending);
    expect(applyProposalSnapshot(pending, { type: "tool_start", callId: "c", name: "x", args: {} })).toEqual(pending);
    expect(
      applyProposalSnapshot(pending, { type: "tool_result", callId: "c", name: "x", result: null, isError: false }),
    ).toEqual(pending);
  });
});

describe("chatHistoryMessages", () => {
  it("只回传 user 与正常完成的 assistant 文本（工具结果与未完成消息不回传）", () => {
    const messages: ChatUiMessage[] = [
      createUserMessage("1", "第一问"),
      doneAssistant("2", "第一答"),
      createUserMessage("3", "第二问"),
      {
        ...createPendingAssistantMessage("4"),
        status: "streaming",
        text: "答到一半",
      } as ChatUiMessage,
      erroredAssistant("5", "失败"),
    ];
    expect(chatHistoryMessages(messages)).toEqual([
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
      { role: "user", content: "第二问" },
    ]);
  });
});

describe("finalizeInFlight", () => {
  it("把进行中的流标记为中断，已完成/已出错的不动", () => {
    const messages: ChatUiMessage[] = [
      createPendingAssistantMessage("2"),
      doneAssistant("3", "好"),
      erroredAssistant("4", "x"),
    ];
    const finalized = finalizeInFlight(messages);
    expect(finalized[0]).toMatchObject({ status: "error", error: "已中断（切换了记忆空间或模式）" });
    expect(finalized[1]).toMatchObject({ status: "done" });
    expect(finalized[2]).toMatchObject({ status: "error", error: "x" });
  });
});
