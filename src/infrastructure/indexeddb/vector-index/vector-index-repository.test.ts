import "../test-support.ts";
import { Dexie } from "dexie";
import { describe, expect, it, vi } from "vitest";
import type {
  MemoryRecordId,
  MemorySpaceId,
  MemoryTableId,
} from "../../../features/memory/index.ts";
import { createTestDatabase } from "../test-support.ts";
import { DexieVectorIndexRepository } from "./vector-index-repository.ts";

describe("DexieVectorIndexRepository", () => {
  it("通过复合索引读取同一记录的各组任务", async () => {
    const db = createTestDatabase();
    const repository = new DexieVectorIndexRepository(db);
    const scope = {
      memorySpaceId: "space" as MemorySpaceId,
      tableId: "table" as MemoryTableId,
      recordId: "record" as MemoryRecordId,
    };
    await db.vectorTasks.bulkAdd(
      [
        { ...scope, id: "1", groupId: "summary" },
        { ...scope, id: "2", groupId: "details" },
        { ...scope, id: "3", memorySpaceId: "other-space" as MemorySpaceId, groupId: "summary" },
        { ...scope, id: "4", tableId: "other-table" as MemoryTableId, groupId: "summary" },
        { ...scope, id: "5", recordId: "other-record" as MemoryRecordId, groupId: "summary" },
      ].map((target) => ({
        ...target,
        recordDisplayText: "记录",
        groupName: "分组",
        fingerprint: "fingerprint",
        input: "输入",
        model: "m",
        version: "v",
        dimensions: 2,
        source: "manual",
        force: false,
        predecessorId: null,
        status: "queued",
        waitReason: null,
        error: null,
        createdAt: "2026-01-01",
        startedAt: null,
        endedAt: null,
      })),
    );

    const where = vi.spyOn(db.vectorTasks, "where");
    expect((await repository.listTasks(scope)).map((task) => task.id)).toEqual(["1", "2"]);
    expect(where).toHaveBeenCalledExactlyOnceWith("[memorySpaceId+tableId+recordId]");
  });

  it("升级后可按空间、表与所选组读取已有向量", async () => {
    const name = "ste-memory-v15-vector-groups";
    const old = new Dexie(name);
    old.version(15).stores({
      recordVectors: "id, memorySpaceId, [memorySpaceId+tableId], [memorySpaceId+tableId+recordId]",
    });
    await old.table("recordVectors").bulkAdd(
      [
        ["one", "table", "summary"],
        ["one", "table", "details"],
        ["one", "table", "other"],
        ["one", "other-table", "summary"],
        ["two", "table", "summary"],
      ].map(([memorySpaceId, tableId, groupId]) => ({
        id: `${memorySpaceId}/${tableId}/${groupId}`,
        memorySpaceId,
        tableId,
        recordId: "record",
        groupId,
        fingerprint: "fingerprint",
        values: [1, 2],
        model: "m",
        version: "v",
        updatedAt: "2026-01-01",
      })),
    );
    old.close();

    const db = createTestDatabase(name);
    const repository = new DexieVectorIndexRepository(db);
    const scope = { memorySpaceId: "one" as MemorySpaceId, tableId: "table" as MemoryTableId };
    const selected = await repository.listVectors({ ...scope, groupIds: ["summary", "details"] });
    expect(selected.map((vector) => vector.id).sort()).toEqual([
      "one/table/details",
      "one/table/summary",
    ]);
    expect(await repository.listVectors({ ...scope, groupIds: ["summary"] })).toMatchObject([
      { id: "one/table/summary", values: [1, 2] },
    ]);
    expect(await repository.listVectors({ ...scope, groupIds: [] })).toEqual([]);
    expect(await db.recordVectors.count()).toBe(5);
  });

  it("按空间清理向量和持久抑制，保留其他空间", async () => {
    const db = createTestDatabase();
    const repository = new DexieVectorIndexRepository(db);
    const one = "one" as MemorySpaceId;
    const two = "two" as MemorySpaceId;
    await repository.saveSuppression({
      id: "one\u0000table\u0000record\u0000group\u0000fingerprint",
      memorySpaceId: one,
      fingerprint: "fingerprint",
      reason: "cancelled",
    });
    await repository.saveSuppression({
      id: "two\u0000table\u0000record\u0000group\u0000fingerprint",
      memorySpaceId: two,
      fingerprint: "fingerprint",
      reason: "failed",
    });
    await repository.saveVector({
      id: "one\u0000table\u0000record\u0000group",
      memorySpaceId: one,
      tableId: "table" as never,
      recordId: "record" as never,
      groupId: "group",
      fingerprint: "fingerprint",
      values: [1, 2],
      model: "m",
      version: "v",
      updatedAt: "2026-01-01",
    });
    await repository.deleteSuppressions({ memorySpaceId: one });
    await repository.deleteVectors({ memorySpaceId: one });
    expect(await repository.listSuppressions()).toHaveLength(1);
    expect(await repository.listVectors({ memorySpaceId: one })).toHaveLength(0);
    expect((await repository.listSuppressions())[0]?.memorySpaceId).toBe(two);
  });
});

it("仅指定recordId时跨表限定该记录，删除保留同空间其他记录与其他空间", async () => {
  const db = createTestDatabase();
  const repository = new DexieVectorIndexRepository(db);
  for (const [space, table, record] of [
    ["one", "first", "target"],
    ["one", "second", "target"],
    ["one", "first", "other"],
    ["two", "first", "target"],
  ]) {
    await repository.saveVector({
      id: `${space}/${table}/${record}`,
      memorySpaceId: space as MemorySpaceId,
      tableId: table as never,
      recordId: record as never,
      groupId: "group",
      fingerprint: "fingerprint",
      values: [1, 0],
      model: "m",
      version: "v",
      updatedAt: "2026-01-01",
    });
  }
  const emptyRecordScope = { memorySpaceId: "one" as MemorySpaceId, recordId: "" as never };
  expect(await repository.listVectors(emptyRecordScope)).toEqual([]);
  await repository.deleteVectors(emptyRecordScope);
  expect(
    await repository.listVectors({ memorySpaceId: "one" as MemorySpaceId, tableId: "" as never }),
  ).toEqual([]);
  expect(await db.recordVectors.count()).toBe(4);
  const scope = { memorySpaceId: "one" as MemorySpaceId, recordId: "target" as never };
  expect((await repository.listVectors(scope)).map((vector) => vector.id).sort()).toEqual([
    "one/first/target",
    "one/second/target",
  ]);
  await repository.deleteVectors(scope);
  expect((await db.recordVectors.toArray()).map((vector) => vector.id).sort()).toEqual([
    "one/first/other",
    "two/first/target",
  ]);
});
