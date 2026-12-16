import { describe, expect, it } from "vitest";
import type { VectorTask } from "../../../features/vector-index/types.ts";
import { canRetry, groupedTasks, vectorMatches } from "./vector-list-model.ts";

function sample(id: string, fields: Partial<VectorTask> = {}) {
  return {
    id,
    memorySpaceId: "a",
    source: "manual",
    tableId: "people",
    tableName: "人物表",
    recordDisplayText: "林夏",
    groupName: "人物经历",
    status: "queued",
    ...fields,
  } as VectorTask;
}

describe("向量队列列表", () => {
  it("全局等待数覆盖其他对话，按对话展开时保留调度顺序", () => {
    const tasks = Array.from({ length: 67 }, (_, i) =>
      sample(String(i), { memorySpaceId: (i < 42 ? "a" : "b") as VectorTask["memorySpaceId"] }),
    );
    tasks.push(sample("failed", { status: "failed" }));
    const waiting = vectorMatches(tasks, { status: "queued", source: "", tableId: "", search: "" });
    expect(waiting).toHaveLength(67);
    const groups = [...groupedTasks(waiting, "memorySpaceId").values()];
    expect(groups.map((group) => group.length)).toEqual([42, 25]);
    expect(groups.flat()).toEqual(tasks.slice(0, 67));
  });
  it("状态、来源、表格与分组搜索共同生效", () => {
    const tasks = [
      sample("1", { status: "failed" }),
      sample("2"),
      sample("3", { source: "automatic" }),
      sample("4", { groupName: "其他" }),
    ];
    const filter = {
      status: "queued",
      source: "manual",
      tableId: "people",
      search: " 经历 ",
    } as const;
    expect(vectorMatches(tasks, filter).map((item) => item.id)).toEqual(["2"]);
    expect(vectorMatches(tasks, { ...filter, tableId: "locations" })).toEqual([]);
  });
  it("仅当前对话的失败任务和等待确认的中断任务允许重试", () => {
    const failed = sample("failed", { status: "failed" });
    expect(canRetry(failed, failed.memorySpaceId)).toBe(true);
    expect(canRetry(failed, "other" as VectorTask["memorySpaceId"])).toBe(false);
    expect(canRetry(sample("waiting"), failed.memorySpaceId)).toBe(false);
    expect(canRetry(sample("paused", { requiresConfirmation: true }), failed.memorySpaceId)).toBe(
      true,
    );
  });
});
