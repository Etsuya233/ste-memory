import { describe, expect, it } from "vitest";
// fake-indexeddb 必须先于 dexie 模块求值（test-support 第一行 import "fake-indexeddb/auto"）
import { createTestDatabase } from "../test-support.ts";
import { DexieFillTaskRepository } from "./fill-task-repository.ts";
import {
  isFillTaskTerminal,
  type FillTask,
  type FillTaskStatus,
} from "../../../features/fill-tasks/fill-task.ts";
import type { MemorySpaceId } from "../../../features/memory/index.ts";

const SPACE_A = "space-a" as MemorySpaceId;
const SPACE_B = "space-b" as MemorySpaceId;
const NOW = "2026-07-28T00:00:00.000Z";

function task(overrides: Partial<FillTask> = {}): FillTask {
  return {
    runId: "run-1",
    memorySpaceId: SPACE_A,
    from: 0,
    to: 9,
    blockSize: 20,
    kind: "floor",
    initText: null,
    chatId: null,
    status: "running",
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    // 测试数据构造：overrides 可覆盖 kind/initText（联合成员由调用方保证一致）
    ...overrides,
  } as FillTask;
}

describe("DexieFillTaskRepository（任务行与状态机，ticket 13）", () => {
  it("create/find/findActive：running 占用活动名额，终态后释放", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);

    await tasks.create(task());
    expect(await tasks.find("run-1")).toMatchObject({ status: "running" });
    expect(await tasks.findActive(SPACE_A)).toMatchObject({ runId: "run-1" });
    expect(await tasks.findActive(SPACE_B)).toBeUndefined();

    await tasks.markSucceeded("run-1");
    expect(await tasks.findActive(SPACE_A)).toBeUndefined();
    expect(isFillTaskTerminal("succeeded")).toBe(true);
  });

  it("终态转换带守卫：markSucceeded/markFailed/markInterrupted 仅 running 生效，否则返回 false", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);

    await tasks.create(task());
    expect(await tasks.markInterrupted("run-1")).toBe(true);
    // 已中断（终态）：其余终态标记全部拒绝，行保持 interrupted
    expect(await tasks.markSucceeded("run-1")).toBe(false);
    expect(await tasks.markFailed("run-1", "失败")).toBe(false);
    expect(await tasks.markInterrupted("run-1")).toBe(false);
    expect(await tasks.find("run-1")).toMatchObject({ status: "interrupted" });

    // 已 succeeded 的任务同样拒绝其他终态标记
    await tasks.create(task({ runId: "run-2" }));
    expect(await tasks.markSucceeded("run-2")).toBe(true);
    expect(await tasks.markFailed("run-2", "失败")).toBe(false);
    expect(await tasks.find("run-2")).toMatchObject({ status: "succeeded" });

    // 不存在的任务返回 false
    expect(await tasks.markSucceeded("run-missing")).toBe(false);
  });

  it("markFailed 携带可读错误信息并刷新 updatedAt", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => "2026-07-28T01:00:00.000Z");

    await tasks.create(task());
    expect(await tasks.markFailed("run-1", "消息块 [0, 19] 内没有可处理的消息")).toBe(true);
    expect(await tasks.find("run-1")).toMatchObject({
      status: "failed",
      errorMessage: "消息块 [0, 19] 内没有可处理的消息",
      updatedAt: "2026-07-28T01:00:00.000Z",
    });
  });

  it("并发入队分配递增序号，只有队首可以从 queued 转 running", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);
    const queued = await Promise.all(
      [1, 2, 3].map((index) => tasks.enqueue(task({ runId: `run-${index}`, status: "queued" }))),
    );
    expect(queued.map((item) => item.queuePosition)).toEqual([1, 2, 3]);
    expect(await tasks.markRunning("run-2")).toBe(false);
    expect(await tasks.markRunning("run-1")).toBe(true);
    await tasks.markFailed("run-1", "失败");
    expect(await tasks.markRunning("run-2")).toBe(false);
    await tasks.release("run-1");
    expect(await tasks.markRunning("run-2")).toBe(true);
  });

  it("markInterruptedOnStartup：非终态全部置 interrupted（返回被中断行），终态保持原样，不自动重放", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);

    await tasks.create(task({ runId: "run-running" }));
    await tasks.create(task({ runId: "run-succeeded", status: "succeeded" }));
    await tasks.create(task({ runId: "run-failed", status: "failed", errorMessage: "旧失败" }));
    await tasks.create(task({ runId: "run-interrupted", status: "interrupted" }));

    await tasks.create(task({ runId: "other-chat", memorySpaceId: SPACE_B }));
    const interrupted = await tasks.markInterruptedOnStartup(SPACE_A);
    expect((await tasks.find("other-chat"))?.status).toBe("running");

    // 返回值 = 被本次中断的任务行（供调用方写中断结束日志），终态行不返回
    expect(interrupted.map((row) => row.runId)).toEqual(["run-running"]);
    expect(interrupted[0]).toMatchObject({ status: "interrupted", errorMessage: null });
    expect(await tasks.find("run-running")).toMatchObject({ status: "interrupted" });
    expect(await tasks.find("run-succeeded")).toMatchObject({ status: "succeeded" });
    expect(await tasks.find("run-failed")).toMatchObject({
      status: "failed",
      errorMessage: "旧失败",
    });
    expect(await tasks.find("run-interrupted")).toMatchObject({ status: "interrupted" });
    // 中断后不再占用活动名额
    expect(await tasks.findActive(SPACE_A)).toBeUndefined();
  });

  it("旧任务行（无 kind/initText 字段）读取时缺省视为 floor，initText 补 null", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);
    // 模拟初始化填表之前写入的旧行：直接以缺字段的行形状落库（IndexedDB 行是动态对象）
    const legacy = { ...task() } as Record<string, unknown>;
    delete legacy.kind;
    delete legacy.initText;
    await db.memoryFillTasks.add(legacy as unknown as FillTask); // find / findActive / listRecent 全部补默认（floor + null），不改变旧行数据
    expect(await tasks.find("run-1")).toMatchObject({ kind: "floor", initText: null });
    expect(await tasks.findActive(SPACE_A)).toMatchObject({ kind: "floor", initText: null });
    expect(await tasks.listRecent(SPACE_A, 5)).toMatchObject([{ kind: "floor", initText: null }]);
    // 状态转换读写不丢字段（转换后行仍可被识别为 floor 任务）
    await tasks.markSucceeded("run-1");
    expect(await tasks.find("run-1")).toMatchObject({ kind: "floor", status: "succeeded" });
  });

  it("init 任务行读写：kind/initText 原样持久化，守卫与终态转换通用", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);
    const initTask = task({
      runId: "run-init",
      from: 0,
      to: 0,
      blockSize: 1,
      kind: "init",
      initText: "爱丽丝是咖啡店店员，故事发生在雨城",
    });

    await tasks.create(initTask);
    expect(await tasks.find("run-init")).toEqual(initTask);
    expect(await tasks.findActive(SPACE_A)).toMatchObject({ runId: "run-init", kind: "init" });

    // 终态转换与楼层任务同语义（仅 running 生效）
    expect(await tasks.markSucceeded("run-init")).toBe(true);
    expect(await tasks.find("run-init")).toMatchObject({ kind: "init", status: "succeeded" });
    expect(await tasks.findActive(SPACE_A)).toBeUndefined();
  });

  it("listRecent：按 createdAt 倒序（id 兜底）并截断 limit", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);

    const statuses: readonly FillTaskStatus[] = [
      "succeeded",
      "succeeded",
      "failed",
      "running",
      "interrupted",
    ];
    for (const [index, status] of statuses.entries()) {
      await tasks.create(
        task({
          runId: `run-${index}`,
          status,
          errorMessage: status === "failed" ? "模型炸了" : null,
          createdAt: `2026-07-28T00:00:0${index}.000Z`,
        }),
      );
    }

    const recent = await tasks.listRecent(SPACE_A, 3);
    expect(recent.map((row) => row.runId)).toEqual(["run-4", "run-3", "run-2"]);
    expect(recent[0]).toMatchObject({ status: "interrupted" });
    expect(recent[2]).toMatchObject({ status: "failed", errorMessage: "模型炸了" });
    // 空间隔离
    expect(await tasks.listRecent(SPACE_B, 10)).toEqual([]);
  });

  it("按空间清理任务行，其他空间保留", async () => {
    const db = createTestDatabase();
    const tasks = new DexieFillTaskRepository(db, () => NOW);
    await tasks.create(task());
    await tasks.create(task({ runId: "run-2", memorySpaceId: SPACE_B }));
    await tasks.clear(SPACE_A);
    expect(await tasks.find("run-1")).toBeUndefined();
    expect(await tasks.find("run-2")).toMatchObject({ status: "running" });
  });
});
