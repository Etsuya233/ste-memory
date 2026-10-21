import { expect, it, vi } from "vitest";
import { createServices, createTestDatabase, NOW } from "../test-support.ts";
import type { MemorySpaceId, MemoryTableId } from "../../../features/memory/index.ts";
import { DexieMemoryBackupRepository } from "./memory-backup-repository.ts";
import { DexieSemanticVectorStore } from "../semantic-vector-store.ts";
import { DexieSpaceStructureRebuild } from "../space/space-structure-rebuild-repository.ts";

async function fixture() {
  const db = createTestDatabase();
  const services = createServices(db);
  const first = await services.spaces.create("原空间");
  const second = await services.spaces.create("保留空间");
  const vectors = new DexieSemanticVectorStore(db);
  const tableId = "semantic-table" as MemoryTableId;
  for (const space of [first, second]) {
    await vectors.target({ memorySpaceId: space.id, tableId, fingerprint: "model-config" });
    await vectors.put({
      memorySpaceId: space.id,
      tableId,
      recordId: "record",
      fingerprint: "model-config",
      inputHash: "body",
      chunks: [],
      updatedAt: NOW,
    });
  }
  const backup = new DexieMemoryBackupRepository(db);
  return { db, services, first, second, backup };
}

async function cacheCounts(h: Awaited<ReturnType<typeof fixture>>, spaceId: MemorySpaceId) {
  return Promise.all([
    h.db.memoryVectorRecords.where("memorySpaceId").equals(spaceId).count(),
    h.db.memoryVectorIndexes.where("memorySpaceId").equals(spaceId).count(),
  ]);
}

it("整库恢复完成后清除全部向量缓存，导出内容不包含缓存", async () => {
  const h = await fixture();
  const snapshot = await h.backup.loadSnapshot();
  expect(Object.keys(snapshot.spaces[0]!)).not.toContain("memoryVectorRecords");
  await h.backup.restoreSnapshot(snapshot);
  expect(await cacheCounts(h, h.first.id)).toEqual([0, 0]);
  expect(await cacheCounts(h, h.second.id)).toEqual([0, 0]);
  expect(await h.services.spaces.list()).toHaveLength(2);
});

it("单空间恢复只清理目标空间的派生索引", async () => {
  const h = await fixture();
  const unit = (await h.backup.loadSnapshot()).spaces.find((unit) => unit.space.id === h.first.id)!;
  await h.backup.restoreSpace(unit);
  expect(await cacheCounts(h, h.first.id)).toEqual([0, 0]);
  expect(await cacheCounts(h, h.second.id)).toEqual([1, 1]);
});

it.each(["delete", "clearRecords", "deleteAllTables"] as const)(
  "空间%s提交后清理本空间向量，保留其他空间",
  async (operation) => {
    const h = await fixture();
    expect(await h.services.spaceRepository[operation](h.first.id)).toBe(true);
    expect(await cacheCounts(h, h.first.id)).toEqual([0, 0]);
    expect(await cacheCounts(h, h.second.id)).toEqual([1, 1]);
  },
);

it("空间重建的索引清理在记忆事务提交后执行", async () => {
  const h = await fixture();
  const rebuild = new DexieSpaceStructureRebuild(h.db, h.services.spaceRepository);
  expect(
    await rebuild.rebuild({
      memorySpaceId: h.first.id,
      prompt: "新规则",
      tables: [],
      fields: [],
      initializationSource: { presetId: "preset", presetName: "新预设", appliedAt: NOW },
    }),
  ).toBe(true);
  expect((await h.services.spaces.find(h.first.id))!.prompt).toBe("新规则");
  expect(await cacheCounts(h, h.first.id)).toEqual([0, 0]);
  expect(await cacheCounts(h, h.second.id)).toEqual([1, 1]);
});

it("恢复后的索引清理失败明确报告，恢复数据保持提交", async () => {
  const h = await fixture();
  const snapshot = await h.backup.loadSnapshot();
  const unit = snapshot.spaces.find((unit) => unit.space.id === h.first.id)!;
  const failure = vi
    .spyOn(DexieSemanticVectorStore.prototype, "clear")
    .mockRejectedValue(new Error("quota"));
  try {
    await expect(
      h.backup.restoreSpace({ ...unit, space: { ...unit.space, name: "已恢复" } }),
    ).rejects.toThrow("记忆空间已恢复，但语义索引清理失败");
    expect((await h.services.spaces.find(h.first.id))!.name).toBe("已恢复");
  } finally {
    failure.mockRestore();
  }
});

it("重建后的索引清理失败不回滚新结构与初始化来源", async () => {
  const h = await fixture();
  const rebuild = new DexieSpaceStructureRebuild(h.db, h.services.spaceRepository);
  const failure = vi
    .spyOn(DexieSemanticVectorStore.prototype, "clear")
    .mockRejectedValue(new Error("quota"));
  try {
    await expect(
      rebuild.rebuild({
        memorySpaceId: h.first.id,
        prompt: "已提交规则",
        tables: [],
        fields: [],
        initializationSource: { presetId: "new", presetName: "新预设", appliedAt: NOW },
      }),
    ).rejects.toThrow("空间结构已重建，但语义索引清理失败");
    expect((await h.services.spaces.find(h.first.id))!.initializationSource!.presetId).toBe("new");
  } finally {
    failure.mockRestore();
  }
});

it("整库恢复的索引清理失败也不撤销已恢复的空间", async () => {
  const h = await fixture();
  const snapshot = await h.backup.loadSnapshot();
  const failure = vi.spyOn(h.db.memoryVectorRecords, "clear").mockRejectedValue(new Error("quota"));
  try {
    await expect(
      h.backup.restoreSnapshot({
        spaces: snapshot.spaces.map((unit) => ({
          ...unit,
          space: { ...unit.space, name: "已整体恢复" },
        })),
      }),
    ).rejects.toThrow("记忆已恢复，但语义索引清理失败");
    expect((await h.services.spaces.find(h.first.id))!.name).toBe("已整体恢复");
  } finally {
    failure.mockRestore();
  }
});
