import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { SteMemoryDatabase } from "../../infrastructure/indexeddb/database.ts";
import { IndexedDbCheckpoints } from "../../infrastructure/indexeddb/checkpoint-repository.ts";
import {
  ChatSnapshotPersistence,
  type ChatFileTarget,
  type ChatSnapshotFileStore,
} from "../chat-mirror/chat-snapshot-persistence.ts";
import { createChatMirrorFile, decodeChatMirrorFile } from "../chat-mirror/chat-mirror-codec.ts";
import { createBackupFile } from "../backup/backup-codec.ts";
import { legacySnapshotFixture } from "../memory-snapshot/snapshot-test-fixture.ts";
import { migrateMemorySpaceSnapshot } from "../memory-snapshot/snapshot-migration.ts";
import { CheckpointService } from "./checkpoint-service.ts";
import {
  capturePrefix,
  canonicalJson,
  decodeCheckpoint,
  encodeCheckpoint,
  prefixCompatible,
  projectMessages,
  sha256,
} from "./checkpoint-codec.ts";
import {
  DEFAULT_CHECKPOINT_SETTINGS,
  emptyCheckpointState,
  retainCheckpoints,
  type CheckpointSettings,
} from "./checkpoint-model.ts";
import type { MemorySpaceBackup } from "../backup/index.ts";

const databases: SteMemoryDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.delete()));
});
function snapshot(): MemorySpaceBackup {
  return migrateMemorySpaceSnapshot({
    version: "legacy-macros",
    snapshot: legacySnapshotFixture(),
  });
}
function messages(count: number) {
  return projectMessages(
    Array.from({ length: count }, (_, i) => ({
      mes: `剧情 ${i} 🌧️`,
      name: i % 2 ? "用户" : "角色",
      is_user: i % 2 === 1,
      is_system: false,
    })),
  );
}
function harness(options: Partial<CheckpointSettings> = {}) {
  const db = new SteMemoryDatabase(`checkpoints-${crypto.randomUUID()}`);
  databases.push(db);
  const local = new IndexedDbCheckpoints(db);
  let target: ChatFileTarget = {
    kind: "character",
    identity: "char:1:source",
    chatId: "source",
    avatarUrl: "alice.png",
  };
  let generation = 0;
  let chat = messages(10);
  let settings = { ...DEFAULT_CHECKPOINT_SETTINGS, ...options };
  let metadata: Record<string, unknown> = {};
  const files: ChatSnapshotFileStore = {
    read: async () => metadata.steMemoryMirror,
    submit: vi.fn(async (_target, file, binding) => {
      metadata = structuredClone({ steMemory: binding, steMemoryMirror: file });
    }),
    restore: () => {},
    verify: async () => structuredClone(metadata),
  };
  const persistence = new ChatSnapshotPersistence(files, () => "test");
  const unit = snapshot();
  const binding = { version: 2 as const, spaceId: unit.space.id, chatIdentity: target.identity };
  persistence.remember(target, unit, binding);
  persistence.updatePrefix(target.identity, capturePrefix(chat));
  const restore = vi.fn(async () => {});
  let sequence = 0;
  const service = new CheckpointService({
    persistence,
    store: local,
    settings: () => settings,
    target: () => target,
    generation: () => generation,
    messages: () => chat,
    assertWritable: () => {},
    restore,
    createId: () => `point-${++sequence}`,
    now: () => "2026-11-03T00:00:00.000Z",
  });
  return {
    db,
    local,
    persistence,
    files,
    service,
    restore,
    binding,
    unit,
    metadata: () => metadata,
    target: () => target,
    setSettings: (value: Partial<CheckpointSettings>) => {
      settings = { ...settings, ...value };
    },
    setMessages: (value: ReturnType<typeof messages>) => {
      chat = value;
    },
    switch: (value: ChatFileTarget) => {
      target = value;
      generation++;
    },
    commit: async (value: MemorySpaceBackup) =>
      persistence.saveCommitted(
        target,
        { ...binding, spaceId: value.space.id, chatIdentity: target.identity },
        value,
      ),
  };
}

describe("回溯协议与消息前缀", () => {
  it.each(["", "abc", "你好 🌧️", "a".repeat(1000000)])("SHA-256 与标准实现一致 %#", (text) => {
    expect(sha256(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
  });
  it("固定键排序跨运行环境稳定", () => {
    expect(canonicalJson({ z: 1, A: 2, 中: 3, a: { b: 1, a: 2 } })).toBe(
      '{"A":2,"a":{"a":2,"b":1},"z":1,"中":3}',
    );
  });
  it("保留语义字段，追加和hide不影响前缀，编辑/删除/swipe有效正文变化会失效", () => {
    const original = [
      {
        mes: "旧正文",
        name: "角色",
        is_user: false,
        is_system: false,
        extra: { isSmallSys: false },
      },
    ];
    const prefix = capturePrefix(projectMessages(original));
    expect(
      prefixCompatible(
        prefix,
        projectMessages([
          { ...original[0], extra: { isSmallSys: true } },
          { mes: "新增", name: "用户", is_user: true },
        ]),
      ),
    ).toBe(true);
    expect(prefixCompatible(prefix, projectMessages([{ ...original[0], mes: "另一swipe" }]))).toBe(
      false,
    );
    expect(prefixCompatible(prefix, projectMessages([{ ...original[0], is_system: true }]))).toBe(
      true,
    );
    expect(prefixCompatible(prefix, projectMessages([{ ...original[0], is_system: false }]))).toBe(
      true,
    );
    expect(
      prefixCompatible(prefix, projectMessages([{ ...original[0], extra: { type: "comment" } }])),
    ).toBe(false);
    expect(prefixCompatible(prefix, [])).toBe(false);
    expect(() => projectMessages([{ name: "损坏" }])).toThrow("损坏");
  });
  it("修订历史投影仅修改新快照，压缩往返保持当前记录/证据/修订，普通备份保留历史", async () => {
    const unit = snapshot();
    expect(unit.history.length).toBeGreaterThan(0);
    const reduced = await encodeCheckpoint(unit, false);
    const restored = await decodeCheckpoint(reduced.payload, reduced.hash);
    expect(restored.history).toEqual([]);
    expect(restored.records).toEqual(unit.records);
    expect(restored.evidence).toEqual(unit.evidence);
    expect(unit.history.length).toBeGreaterThan(0);
    expect(createBackupFile({ spaces: [unit] }, "test", "now").data.spaces[0]!.history).toEqual(
      unit.history,
    );
    const full = await encodeCheckpoint(unit, true);
    expect((await decodeCheckpoint(full.payload, full.hash)).history).toEqual(unit.history);
    expect(full.hash).not.toBe(reduced.hash);
    await expect(decodeCheckpoint(reduced.payload, "0".repeat(64))).rejects.toThrow("摘要");
  });
  it("v3加载空历史，v4目录完整性与未知版本严格拒绝", () => {
    const file = createChatMirrorFile(snapshot(), snapshot().space.id, "now", "test");
    const legacy = { ...file } as Record<string, unknown>;
    delete legacy.checkpoints;
    expect(decodeChatMirrorFile({ ...legacy, version: 3 })?.checkpoints.catalog.entries).toEqual(
      [],
    );
    expect(decodeChatMirrorFile({ ...file, version: 5 })).toBeNull();
    expect(decodeChatMirrorFile({ ...file, checkpoints: { version: 999 } })).toBeNull();
  });
});

describe("回溯双处存储与成功任务", () => {
  it("文件1份、本机3份独立裁剪，同内容共用文件载荷", async () => {
    const h = harness({ chatRetention: 1, localRetention: 3 });
    for (let i = 0; i < 4; i++) {
      await h.service.create(`点 ${i}`);
    }
    expect(h.persistence.checkpointState(h.target().identity)!.catalog.entries).toHaveLength(1);
    expect(
      Object.keys(h.persistence.checkpointState(h.target().identity)!.catalog.snapshots),
    ).toHaveLength(1);
    expect(await h.local.list(h.target().identity)).toHaveLength(3);
    expect(await h.service.list()).toHaveLength(3);
    h.setSettings({ chatRetention: 0, localRetention: 0 });
    await h.service.applyRetention();
    expect(await h.service.list()).toEqual([]);
    await expect(h.service.create()).rejects.toThrow("均为 0");
  });
  it("local-only自动点推进并持久化基准，重填同层不重复累计", async () => {
    const h = harness({ chatRetention: 0, localRetention: 4, floorInterval: 2 });
    const first = {
      ...h.unit,
      floorLedger: [0, 1].map((floor) => ({
        floor,
        status: "processed" as const,
        updatedAt: "now",
      })),
    };
    await h.commit(first);
    await h.service.taskSucceeded(first.space.id, false);
    expect(await h.local.list(h.target().identity)).toHaveLength(1);
    expect(h.persistence.checkpointState(h.target().identity)!.catalog.automaticBaseline).toEqual([
      0, 1,
    ]);
    await h.service.taskSucceeded(first.space.id, false);
    expect(await h.local.list(h.target().identity)).toHaveLength(1);
    expect(
      (
        h.metadata().steMemoryMirror as {
          checkpoints: { catalog: { automaticBaseline: number[] } };
        }
      ).checkpoints.catalog.automaticBaseline,
    ).toEqual([0, 1]);
  });
  it("本机配额失败保留文件点，重试同点；文件失败保留本机点", async () => {
    const h = harness();
    vi.spyOn(h.local, "put").mockRejectedValueOnce(new Error("QuotaExceeded"));
    await expect(h.service.create()).rejects.toThrow("本机历史");
    expect(h.persistence.checkpointState(h.target().identity)!.catalog.entries).toHaveLength(1);
    await expect(h.service.create()).rejects.toThrow("先重试");
    await h.service.retry();
    expect(await h.service.list()).toHaveLength(1);
    vi.mocked(h.files.submit).mockRejectedValueOnce(new Error("保存离线"));
    await expect(h.service.create()).rejects.toThrow("聊天文件历史");
    expect(await h.local.list(h.target().identity)).toHaveLength(2);
    await h.service.retry();
    expect(await h.service.list()).toHaveLength(2);
  });
  it.each([0, 1])("本机历史失败后改保留为%d，重试遵守最新上限", async (retention) => {
    const h = harness();
    await h.service.create("已成功");
    vi.spyOn(h.local, "put").mockRejectedValueOnce(new Error("本机失败"));
    await expect(h.service.create("待重试")).rejects.toThrow("本机");
    const pendingId = h.persistence
      .checkpointState(h.target().identity)!
      .catalog.entries.at(-1)!.id;
    h.setSettings({ localRetention: retention });
    await h.service.applyRetention();
    await h.service.retry();
    const points = await h.local.list(h.target().identity);
    expect(points).toHaveLength(retention);
    if (retention) {
      expect(points[0]!.entry.id).toBe(pendingId);
    }
    expect(h.service.canRetry()).toBe(false);
  });

  it("压缩失败重试固定原快照和点身份，同时保留之后的当前提交", async () => {
    const h = harness();
    const originalCompression = globalThis.CompressionStream;
    vi.stubGlobal(
      "CompressionStream",
      class {
        constructor() {
          throw new Error("压缩失败");
        }
      },
    );
    try {
      await expect(h.service.create("原快照")).rejects.toThrow("压缩失败");
    } finally {
      vi.stubGlobal("CompressionStream", originalCompression);
    }
    expect(h.service.canRetry()).toBe(true);
    expect(h.service.error()).toContain("压缩失败");
    const record = h.unit.records[0]!;
    const later = {
      ...h.unit,
      records: [{ ...record, payload: { ...record.payload, field: "之后修改" } }],
    };
    await h.commit(later);
    h.setSettings({ includeRevisionHistory: true });
    await h.service.retry();
    const point = (await h.service.list())[0]!.entry;
    expect(point.id).toBe("point-1");
    expect(point.includesRevisionHistory).toBe(false);
    expect((await h.service.export(point.id)).records[0]!.payload).toEqual(record.payload);
    expect(h.persistence.current(h.target().identity)!.snapshot.records[0]!.payload.field).toBe(
      "之后修改",
    );
  });

  it("设置变化后的裁剪失败保留本机重试阶段", async () => {
    const h = harness();
    await h.service.create();
    const put = h.local.put.bind(h.local);
    vi.spyOn(h.local, "put").mockImplementationOnce(async (point, count) => {
      await put(point, count);
      h.setSettings({ localRetention: 1 });
    });
    vi.spyOn(h.local, "prune").mockRejectedValueOnce(new Error("裁剪失败"));
    await expect(h.service.create()).rejects.toThrow("裁剪失败");
    expect(h.service.canRetry()).toBe(true);
    await h.service.retry();
    expect(await h.local.list(h.target().identity)).toHaveLength(1);
    expect(h.service.canRetry()).toBe(false);
  });

  it("任务依赖不能缩短父状态依赖，失败提交不扩大活动前缀", () => {
    const h = harness();
    h.service.freezeTask(h.unit.space.id);
    h.setMessages(messages(12));
    h.persistence.updatePrefix(h.target().identity, capturePrefix(messages(12)));
    const guard = h.service.captureWrite(h.unit.space.id, true);
    guard.check();
    guard.committed();
    expect(h.persistence.checkpointState(h.target().identity)!.prefix?.length).toBe(12);
    h.service.finishTask(h.unit.space.id);
    h.setMessages(messages(15));
    const failed = h.service.captureWrite(h.unit.space.id);
    failed.check();
    expect(h.persistence.checkpointState(h.target().identity)!.prefix?.length).toBe(12);
  });
  it("预览后追加消息、目录修改或删除local-only点均拒绝旧确认", async () => {
    const h = harness({ chatRetention: 0 });
    await h.service.create();
    const id = (await h.service.list())[0]!.entry.id;
    const preview = await h.service.preview(id);
    await h.local.remove(h.target().identity, id);
    await expect(h.service.restore(preview)).rejects.toThrow("删除或淘汰");
    await h.service.create();
    const second = await h.service.preview((await h.service.list())[0]!.entry.id);
    h.setMessages(messages(11));
    await expect(h.service.restore(second)).rejects.toThrow("对话已变化");
    expect(h.restore).not.toHaveBeenCalled();
  });
  it("来源头像不同拒绝同identity本机历史，分支从源聊天local-only较早点预览和恢复", async () => {
    const h = harness({ chatRetention: 1 });
    await h.service.create("较早");
    const earlier = (await h.service.list())[0]!.entry;
    h.setMessages(messages(20));
    h.persistence.updatePrefix(h.target().identity, capturePrefix(messages(20)));
    await h.service.create("后续");
    const source = h.target();
    const state = h.persistence.checkpointState(source.identity)!;
    h.switch({
      kind: "character",
      identity: "char:1:branch",
      chatId: "branch",
      avatarUrl: "alice.png",
    });
    h.setMessages(messages(10));
    h.persistence.updateCheckpoints(h.target().identity, state);
    h.persistence.remember(h.target(), h.unit, h.binding);
    const origin = { identity: source.identity, lineageId: state.catalog.lineageId };
    const list = await h.service.list(origin);
    expect(list.find((view) => view.entry.id === earlier.id)).toMatchObject({
      compatible: true,
      locations: ["local"],
    });
    const preview = await h.service.preview(earlier.id, origin);
    await h.service.restore(preview, true);
    expect(h.restore).toHaveBeenCalledOnce();
    h.switch({
      kind: "character",
      identity: source.identity,
      chatId: source.chatId,
      avatarUrl: "another.png",
    });
    expect((await h.service.list()).some((view) => view.entry.id === earlier.id)).toBe(false);
  });
  it("损坏或更高版本的历史载荷明确报错且仍可原样导出", async () => {
    const h = harness();
    await h.service.create();
    const point = (await h.service.list())[0]!.entry;
    const state = h.persistence.checkpointState(h.target().identity)!;
    const payload = state.catalog.snapshots[point.snapshotHash]!;
    h.persistence.updateCheckpoints(h.target().identity, {
      ...state,
      catalog: {
        ...state.catalog,
        snapshots: { [point.snapshotHash]: { ...payload, data: "损坏压缩内容" } },
      },
    });
    await expect(h.service.export(point.id)).rejects.toThrow();
    expect((await h.service.exportRaw(point.id)).payload.data).toBe("损坏压缩内容");
    h.persistence.updateCheckpoints(h.target().identity, {
      ...state,
      catalog: {
        ...state.catalog,
        snapshots: { [point.snapshotHash]: { ...payload, schemaVersion: 999 } },
      },
    });
    await expect(h.service.export(point.id)).rejects.toThrow();
    expect((await h.service.exportRaw(point.id)).payload.schemaVersion).toBe(999);
  });

  it("旧pending可放弃且不删除已成功副本", async () => {
    const h = harness();
    vi.mocked(h.files.submit).mockRejectedValueOnce(new Error("离线"));
    await expect(h.service.create()).rejects.toThrow("离线");
    h.service.discardPending();
    expect(await h.local.list(h.target().identity)).toHaveLength(1);
    await h.service.create();
    expect(await h.service.list()).toHaveLength(2);
  });
  it("零份保留清理无引用载荷", () => {
    expect(retainCheckpoints(emptyCheckpointState("lineage").catalog, 0).snapshots).toEqual({});
  });
});
