import "fake-indexeddb/auto";
import { Dexie } from "dexie";
import { describe, expect, it, vi } from "vitest";
import { QueryChatStore } from "./session-store.ts";
import type { MemorySpaceId } from "../memory/index.ts";
import { createTestDatabase } from "../../infrastructure/indexeddb/test-support.ts";
import { IndexedDbAssistantSessions } from "../../infrastructure/indexeddb/assistant-session-repository.ts";

const a = { chatKey: "chat-a", spaceId: "space-a" as MemorySpaceId };
const b = { chatKey: "chat-b", spaceId: "space-b" as MemorySpaceId };

describe("按聊天保存已完成的助手历史", () => {
  it("两个标签页使用各自的聊天，切换时不恢复草稿或运行状态", async () => {
    const db = createTestDatabase();
    const repo = new IndexedDbAssistantSessions(db);
    const first = new QueryChatStore(repo),
      second = new QueryChatStore(repo);
    await first.open(a);
    const one = first.create(a);
    first.rename(one.id, "人物");
    first.setDraft(one.id, "未发送");
    await first.flush();
    first.startRun(one.id, "尚未完成");
    await second.open(b);
    expect(second.getSessions()).toEqual([]);
    const two = second.create(b);
    second.rename(two.id, "地点");
    await second.flush();
    expect(first.get(one.id).status).toBe("running");
    expect(await db.assistantSessions.get(one.id)).not.toHaveProperty("status");
    await first.open(b);
    expect(first.getSessions().map((s) => s.title)).toEqual(["地点"]);
    await first.open(a);
    expect(first.get(one.id)).toMatchObject({
      title: "人物",
      draft: "",
      messages: [],
      status: "idle",
    });
    await first.clearSpaceHistory(a.spaceId);
    expect(await repo.list(a)).toEqual([]);
    expect(await repo.list(b)).toHaveLength(1);
    db.close();
  });
  it("保存失败后可以重试最新历史，删除不会复活旧记录", async () => {
    const repo = new IndexedDbAssistantSessions(createTestDatabase());
    const store = new QueryChatStore(repo);
    await store.open(a);
    vi.spyOn(repo, "put").mockRejectedValueOnce(new Error("磁盘满"));
    const one = store.create(a);
    await expect(store.flush()).rejects.toThrow("磁盘满");
    await store.retrySave();
    expect(await repo.list(a)).toHaveLength(1);
    await store.delete(one.id);
    expect(await repo.list(a)).toEqual([]);
  });
  it("旧聊天的延迟读取不能覆盖新聊天", async () => {
    const repo = new IndexedDbAssistantSessions(createTestDatabase());
    const store = new QueryChatStore(repo);
    const pending = Promise.withResolvers<never[]>();
    vi.spyOn(repo, "list").mockReturnValueOnce(pending.promise);
    const old = store.open(a);
    await Promise.resolve();
    await store.open(b);
    const session = store.create(b);
    pending.resolve([]);
    await old;
    expect(store.get(session.id).chatKey).toBe("chat-b");
  });
});

it("升级旧会话保留历史，清除未完成回复和提案权限", async () => {
  const db = createTestDatabase();
  const old = new Dexie(db.name);
  old.version(17).stores({ assistantSessions: "id, spaceId, [chatKey+spaceId], updatedAt" });
  const done = { kind: "assistant", status: "done", segments: [], id: "answer" };
  await old
    .table("assistantSessions")
    .put({
      ...a,
      id: "legacy",
      title: "人物",
      status: "running",
      draft: "草稿",
      proposal: { operations: [{}] },
      storageRevision: 3,
      messages: [done, { status: "streaming" }],
      transcript: [{ role: "user", content: "查询", timestamp: 1 }],
    });
  old.close();
  const saved = await db.assistantSessions.get("legacy");
  expect(saved?.messages).toEqual([done]);
  expect(saved?.transcript[0]).toMatchObject({ content: "查询" });
  expect(saved).not.toHaveProperty("draft");
  expect(saved).not.toHaveProperty("proposal");
  expect(saved).not.toHaveProperty("status");
  await db.delete();
});
