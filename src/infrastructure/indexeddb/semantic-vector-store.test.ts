import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { SteMemoryDatabase } from "./database.ts";
import { DexieSemanticVectorStore } from "./semantic-vector-store.ts";
import type { MemorySpaceId, MemoryTableId } from "../../features/memory/index.ts";
import type { VectorRecord } from "../../features/semantic-retrieval/semantic-retrieval-service.ts";

const databases: SteMemoryDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.delete()));
});

describe("derived vector storage", () => {
  it("replaces an entire record and clears only the selected table", async () => {
    const db = new SteMemoryDatabase(`vectors-${crypto.randomUUID()}`);
    databases.push(db);
    const store = new DexieSemanticVectorStore(db);
    const space = "space" as MemorySpaceId,
      first = "first" as MemoryTableId,
      second = "second" as MemoryTableId;
    const row: VectorRecord = {
      memorySpaceId: space,
      tableId: first,
      recordId: "row",
      fingerprint: "model",
      inputHash: "input",
      updatedAt: "now",
      chunks: [
        {
          text: "detail",
          fieldIds: [],
          position: 0,
          inputHash: "hash",
          vector: new Float32Array([1, 2]),
        },
      ],
    };
    await store.put(row);
    await store.put({ ...row, chunks: [] });
    await store.put({ ...row, tableId: second });
    await store.target({ memorySpaceId: space, tableId: first, fingerprint: "model" });
    expect(await store.list(space, first)).toHaveLength(1);
    expect((await store.list(space, first))[0]?.chunks).toEqual([]);
    await store.clear(space, first);
    expect(await store.list(space, first)).toEqual([]);
    expect((await store.list(space, second))[0]?.chunks[0]?.vector).toBeInstanceOf(Float32Array);
    expect(await db.memoryVectorIndexes.count()).toBe(0);
  });
});
