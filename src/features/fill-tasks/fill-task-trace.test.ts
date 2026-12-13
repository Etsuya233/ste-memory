import { describe, expect, it, vi } from "vitest";
import type { MemorySpaceId } from "../memory/index.ts";
import { FillTaskTraceStore } from "./fill-task-trace.ts";
import type { FillTask } from "./fill-task.ts";
import { assistantMessage, textMessage } from "./stream-fn-support.ts";

const spaceId = "space" as MemorySpaceId;
const task: FillTask = {
  kind: "floor",
  runId: "run",
  memorySpaceId: spaceId,
  chatId: "chat",
  from: 0,
  to: 3,
  blockSize: 2,
  status: "running",
  initText: null,
  errorMessage: null,
  createdAt: "",
  updatedAt: "",
};

describe("FillTaskTraceStore", () => {
  it("保留错误工具的原始返回，包括空 details 外的错误内容", () => {
    const store = new FillTaskTraceStore();
    store.startBatch(task, 1, 0, 1);
    const emit = store.onEvent.bind(store, task.runId);
    const tool = { toolName: "mutate", toolCallId: "write" };
    emit({ type: "turn_start" });
    emit({ type: "tool_execution_start", ...tool, args: { tempId: "a" } });
    const result = { content: [{ type: "text", text: "事务模式不接受 tempId" }], details: {} };
    emit({ type: "tool_execution_end", ...tool, result, isError: true });
    expect(store.get(spaceId, task.runId)?.batches[0]?.turns[0]?.segments[0]).toMatchObject({
      kind: "tool",
      running: false,
      isError: true,
      result,
    });
  });

  it("详情跨多次队首切换仍保留，关闭后只缓存最近三项，切聊天清空", () => {
    const store = new FillTaskTraceStore();
    const close = store.subscribe(vi.fn(), { spaceId, runId: task.runId });
    expect(store.runIds(spaceId)).toEqual([task.runId]);
    expect(store.runIds("other" as MemorySpaceId)).toEqual([]);
    for (const runId of [task.runId, "a", "b", "c", "d"]) {
      store.startBatch({ ...task, runId }, 1, 0, 1);
      store.finish(runId);
    }
    expect(store.runIds(spaceId)).toEqual([task.runId, "b", "c", "d"]);
    expect(store.get(spaceId, task.runId)?.finishedAt).toBeDefined();
    close();
    expect(store.runIds(spaceId)).toEqual(["b", "c", "d"]);
    store.clear();
    expect(store.runIds(spaceId)).toEqual([]);
  });

  it("实时合并增量，不重复追加最终消息，按调用 ID 对应异步工具结果", () => {
    const store = new FillTaskTraceStore();
    const emit = store.onEvent.bind(store, task.runId);
    const segments = () => store.get(spaceId, task.runId)!.batches[0]!.turns[0]!.segments;
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.startBatch(task, 1, 0, 1);
    emit({ type: "turn_start" });
    const message = assistantMessage([textMessage("查询")], "toolUse");
    for (const delta of ["查", "询"]) {
      emit({
        type: "message_update",
        message,
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
      });
    }
    expect(segments()).toEqual([{ kind: "text", text: "查询" }]);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    listener.mockClear();
    emit({ type: "message_end", message });
    for (const toolCallId of ["a", "b"]) {
      emit({
        type: "tool_execution_start",
        toolName: "query_records",
        toolCallId,
        args: { table: "people" },
      });
    }
    const before = segments();
    emit({
      type: "tool_execution_end",
      toolName: "query_records",
      toolCallId: "b",
      result: { details: { count: 2 } },
      isError: false,
    });
    expect(before[2]).toMatchObject({ running: true });
    expect(segments()).toMatchObject([
      { kind: "text", text: "查询" },
      { kind: "tool", callId: "a", running: true },
      { kind: "tool", callId: "b", running: false, result: { count: 2 } },
    ]);
    expect(listener).not.toHaveBeenCalled();
  });

  it("保留失败尝试，重试沿用轮次，非流式输出和新批次单独展示", () => {
    const store = new FillTaskTraceStore();
    const emit = store.onEvent.bind(store, task.runId);
    store.startBatch(task, 1, 0, 1);
    emit({ type: "turn_start" });
    emit({ type: "turn_end", message: assistantMessage([], "error", "502"), toolResults: [] });
    emit({ type: "turn_start" });
    emit({ type: "message_end", message: assistantMessage([textMessage("已完成")], "stop") });
    emit({ type: "turn_start" });
    store.startBatch(task, 2, 2, 3);
    emit({ type: "turn_start" });
    store.finish(task.runId);
    const finished = store.get(spaceId, task.runId);
    expect(finished?.batches).toMatchObject([
      {
        batch: 1,
        turns: [
          { turn: 1, attempt: 1, error: "502" },
          { turn: 1, attempt: 2, segments: [{ kind: "text", text: "已完成" }] },
          { turn: 2, attempt: 1 },
        ],
      },
      { batch: 2, turns: [{ turn: 1, attempt: 1 }] },
    ]);
    emit({ type: "turn_start" });
    expect(store.get(spaceId, task.runId)).toBe(finished);
    expect(store.get("other" as MemorySpaceId, task.runId)).toBeUndefined();
    store.clear();
    emit({ type: "turn_start" });
    expect(store.get(spaceId, task.runId)).toBeUndefined();
  });
});
