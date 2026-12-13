import type { Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInProcessSqliteMemoryClient } from "../sqlite/node-client.ts";
import { SqliteMemoryStore, type SqliteRepositories } from "./sqlite-memory-store.ts";
import type { SqliteMemoryClient } from "../sqlite/types.ts";
import type { MemorySpaceBackup } from "../../features/backup/backup-file.ts";
import {
  MemoryRecordService,
  MemoryRecordSaveError,
  MemoryCommitPersistenceError,
  type MemoryRecord,
  type MemoryEvidenceId,
  type MemoryRecordId,
  type MemoryRecordHistoryId,
  type MemoryRevisionId,
} from "../../features/memory/index.ts";

const stamp = "2026-10-24T00:00:00.000Z";
function fixture(): MemorySpaceBackup {
  return {
    schemaVersion: 3 as const,
    floorLedger: [],
    space: {
      macros: [],
      id: "space",
      stableId: "space",
      name: "空间",
      initializationSource: null,
      createdAt: stamp,
      updatedAt: stamp,
    },
    tables: [
      {
        id: "characters",
        memorySpaceId: "space",
        key: "characters",
        name: "角色",
        description: "",
        prompt: "",
        enabled: true,
        position: 0,
        displayStrategy: { type: "field", fieldId: "name" },
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
    fields: [
      {
        id: "name",
        memorySpaceId: "space",
        tableId: "characters",
        key: "name",
        name: "姓名",
        type: "short_text",
        required: true,
        prompt: "",
        enabled: true,
        position: 0,
        options: [],
        referenceTableId: null,
        maxChars: 20,
        valuePattern: null,
        valuePatternMessage: null,
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
    records: [],
    history: [],
    evidence: [],
  } as unknown as MemorySpaceBackup;
}
function row(id: string, name: string): MemoryRecord {
  return {
    id,
    stableId: id,
    memorySpaceId: "space",
    tableId: "characters",
    payload: { name },
    fieldEvidence: {},
    displayText: name,
    source: { type: "manual" },
    revisionId: `revision-${id}`,
    revisionSource: "user",
    createdAt: stamp,
    updatedAt: stamp,
  } as unknown as MemoryRecord;
}

describe("SqliteMemoryStore with real SQLite committed snapshots", () => {
  let client: SqliteMemoryClient;
  let store: SqliteMemoryStore;
  let unit: MemorySpaceBackup;
  let sequence: number;
  const id = () => unit.space.id;
  const tableId = () => unit.tables[0]!.id;
  function writer(repositories: SqliteRepositories) {
    return new MemoryRecordService(
      repositories.tables,
      repositories.fields,
      repositories.records,
      () => `record-${++sequence}` as MemoryRecordId,
      () => `history-${++sequence}` as MemoryRecordHistoryId,
      () => `revision-${++sequence}` as MemoryRevisionId,
      () => stamp,
    );
  }
  beforeEach(async () => {
    client = await createInProcessSqliteMemoryClient();
    store = new SqliteMemoryStore(client, {
      saveSnapshot: async () => {},
      assertCanEdit: () => {},
      reportRefreshError: console.error,
    });
    unit = fixture();
    sequence = 0;
    await store.replace(unit);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
  });

  it("pins a managed commit, refreshes display text and ignores console edits", async () => {
    const snapshot = { ...unit, records: [row("r", "甲")] };
    await store.replace(snapshot);
    const port = store.evaluationSql(snapshot);
    const slow = vi.spyOn(client, "openEvaluation");
    await client.executeConsole(id(), "UPDATE characters SET name='控制台'");
    const fresh = { ...snapshot, records: [{ ...snapshot.records[0]!, displayText: "最新" }] };
    const sessionId = await port.openEvaluation(fresh);
    expect(slow).not.toHaveBeenCalled();
    const read = async (session: string) =>
      (
        await port.evaluateMacro({
          sessionId: session,
          sql: 'SELECT name,"$display_text" FROM characters',
          sources: [],
        })
      ).rows;
    expect(await read(sessionId)).toEqual([["甲", "最新"]]);
    expect(
      (await client.exec({ spaceId: id(), sql: "SELECT name FROM characters" }))[0]?.name,
    ).toBe("控制台");
    expect(
      (
        await client.exec({
          spaceId: id(),
          view: "write",
          sql: 'SELECT "$display_text" AS label FROM characters',
        })
      )[0]?.label,
    ).toBe("甲");
    const token = await store.begin(id());
    await client.putEntity(id(), "record", row("r", "乙"));
    const pending = await port.openEvaluation(fresh);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(await read(pending)).toEqual([["甲", "最新"]]);
    await store.commitTask(id(), token);
    const stale = await port.openEvaluation(fresh);
    expect(slow).toHaveBeenCalledTimes(2);
    expect(await read(stale)).toEqual([["甲", "最新"]]);
    expect(await read(sessionId)).toEqual([["甲", "最新"]]);
    const next = (await store.snapshot(id()))!;
    const current = await store.evaluationSql(next).openEvaluation(next);
    expect(slow).toHaveBeenCalledTimes(2);
    expect(await read(current)).toEqual([["乙", "乙"]]);
    await store.replace(unit);
    const reloaded = await port.openEvaluation(fresh);
    expect(slow).toHaveBeenCalledTimes(3);
    expect(await read(reloaded)).toEqual([["甲", "最新"]]);
    for (const sid of [sessionId, pending, stale, current, reloaded]) {
      await port.closeEvaluation(sid);
    }
  });

  it("keeps the read-only authorizer, semantic sources and limits on a native copy", async () => {
    const snapshot: MemorySpaceBackup = {
      ...unit,
      tables: [
        {
          ...unit.tables[0]!,
          vectorIndex: {
            enabled: true,
            source: "custom",
            updateMode: "manual",
            groups: [{ id: "g", key: "people", name: "人物", fieldIds: [unit.fields[0]!.id] }],
          },
        },
      ],
      records: [row("a", "甲"), row("b", "乙")],
    };
    await store.replace(snapshot);
    const slow = vi.spyOn(client, "openEvaluation");
    const port = store.evaluationSql(snapshot);
    const sessionId = await port.openEvaluation(snapshot);
    expect(slow).not.toHaveBeenCalled();
    const read = (sql: string) =>
      port.evaluateSemanticSql({ sessionId, sql, sources: [], maxRows: 1 });
    await expect(read("SELECT * FROM __entities")).rejects.toThrow();
    await expect(read("DELETE FROM characters")).rejects.toThrow();
    expect(await read('SELECT name FROM characters ORDER BY "$record_id"')).toMatchObject({
      status: "complete",
      rows: [["甲"]],
      truncated: true,
    });
    const sql = `SELECT c.name, s.score FROM characters c JOIN semantic_scores('characters','["people"]','谁') s ON c."$record_id"=s.record_id`;
    const first = await read(sql);
    expect(first.status).toBe("needs-semantic-source");
    if (first.status === "needs-semantic-source") {
      expect(
        await port.evaluateSemanticSql({
          sessionId,
          sql,
          sources: [
            { ...first.request, rows: [{ recordId: "b", groupKey: "people", score: 0.75 }] },
          ],
        }),
      ).toMatchObject({ status: "complete", rows: [["乙", 0.75]] });
    }
    await port.closeEvaluation(sessionId);
    await expect(read("SELECT 1")).rejects.toThrow();
  });

  it("limits Agent display updates to one successful or failed read inside a task", async () => {
    const token = await store.begin(id());
    const record = row("r", "原文");
    await client.putEntity(id(), "record", record);
    const read = {
      spaceId: id(),
      view: "write" as const,
      sql: 'SELECT "$display_text" AS label FROM characters',
    };
    const displayUpdates = [{ ...record, displayText: "新模板" }];
    expect(await client.exec({ ...read, displayUpdates })).toEqual([{ label: "新模板" }]);
    expect(await client.exec(read)).toEqual([{ label: "原文" }]);
    await expect(
      client.exec({ ...read, displayUpdates, sql: "DELETE FROM characters" }),
    ).rejects.toThrow();
    expect(await client.exec(read)).toEqual([{ label: "原文" }]);
    await store.commitTask(id(), token);
    const next = (await store.snapshot(id()))!;
    const slow = vi.spyOn(client, "openEvaluation");
    await client.closeEvaluation(await store.evaluationSql(next).openEvaluation(next));
    expect(slow).not.toHaveBeenCalled();
  });

  it("never publishes or copies raw host edits to the write projection", async () => {
    const snapshot = { ...unit, records: [row("r", "原文")] };
    await store.replace(snapshot);
    await client.exec({
      spaceId: id(),
      view: "write",
      access: "host",
      sql: "UPDATE characters SET name='临时'",
    });
    await client.publish(id());
    expect(await client.exec({ spaceId: id(), sql: "SELECT name FROM characters" })).toEqual([
      { name: "原文" },
    ]);
    const slow = vi.spyOn(client, "openEvaluation");
    const sessionId = await store.evaluationSql(snapshot).openEvaluation(snapshot);
    expect(slow).toHaveBeenCalledOnce();
    expect(
      (await client.evaluateMacro({ sessionId, sql: "SELECT name FROM characters", sources: [] }))
        .rows,
    ).toEqual([["原文"]]);
    await client.closeEvaluation(sessionId);
  });

  it("falls back for detached snapshots, rollback and failed native copies", async () => {
    const other = { ...unit, records: [row("other", "独立")] };
    const slow = vi.spyOn(client, "openEvaluation");
    const port = store.evaluationSql(unit);
    const detached = await store.evaluationSql(other).openEvaluation(other);
    expect(
      (
        await port.evaluateMacro({
          sessionId: detached,
          sql: "SELECT name FROM characters",
          sources: [],
        })
      ).rows,
    ).toEqual([["独立"]]);
    await port.closeEvaluation(detached);
    const token = await store.begin(id());
    await client.putEntity(id(), "record", row("x", "未提交"));
    await store.rollbackTask(id(), token);
    await port.closeEvaluation(await port.openEvaluation(unit));
    expect(slow).toHaveBeenCalledTimes(1);
    const capi = (client as unknown as { sqlite: Sqlite3Static }).sqlite.capi;
    const fail = vi.spyOn(capi, "sqlite3_backup_step").mockReturnValueOnce(capi.SQLITE_BUSY);
    const finish = vi.spyOn(capi, "sqlite3_backup_finish");
    const fallback = await port.openEvaluation(unit);
    expect(fail).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
    expect(slow).toHaveBeenCalledTimes(2);
    await port.closeEvaluation(fallback);
    fail.mockReturnValueOnce(capi.SQLITE_BUSY);
    await store.replace(other);
    expect(await client.exec({ spaceId: id(), sql: "SELECT name FROM characters" })).toEqual([
      { name: "独立" },
    ]);
    expect(fail).toHaveBeenCalledTimes(2);
  });

  it("keeps the first batch committed when the next batch rolls back", async () => {
    const save = vi.fn(async () => {});
    store.saveSnapshot = save;
    const first = await store.begin(id());
    const created = (await writer(store.repositories("write", first)).create(id(), tableId(), {
      payload: { name: "第一批" },
    }))!;
    await store.commitTask(id(), first);
    expect(save).toHaveBeenCalledTimes(1);

    const next = await store.begin(id());
    const batch = writer(store.repositories("write", next));
    expect(
      await store.repositories("write", next).records.find(id(), tableId(), created.id),
    ).toEqual(created);
    await batch.update(id(), tableId(), created.id, {
      expectedRevisionId: created.revisionId,
      revisionSource: "agent",
      patch: { name: "未提交更新" },
    });
    await batch.create(id(), tableId(), { payload: { name: "未提交新增" } });
    expect(await store.repositories().records.list(id(), tableId())).toEqual([created]);
    await store.rollbackTask(id(), next);
    expect(await store.repositories().records.list(id(), tableId())).toEqual([created]);
    expect(save).toHaveBeenCalledTimes(1);
    const third = await store.begin(id());
    await store.rollbackTask(id(), third);
  });

  it("task create and update are visible only to the task connection until commit", async () => {
    const committed = store.repositories();
    const token = await store.begin(id());
    const task = store.repositories("write", token);
    const records = writer(task);
    const created = (await records.create(id(), tableId(), { payload: { name: "林" } }))!;
    expect(await task.records.find(id(), tableId(), created.id)).toEqual(created);
    expect(await committed.records.list(id(), tableId())).toEqual([]);
    const updated = (await records.update(id(), tableId(), created.id, {
      expectedRevisionId: created.revisionId,
      revisionSource: "agent",
      patch: { name: "林更新" },
    }))!;
    expect(updated.payload).toEqual({ name: "林更新" });
    expect(await committed.records.list(id(), tableId())).toEqual([]);
    const save = vi.fn(async (snapshot: MemorySpaceBackup) => {
      expect(snapshot.records[0]!.payload).toEqual({ name: "林更新" });
      expect(await committed.records.find(id(), tableId(), created.id)).toEqual(updated);
      const next = await store.begin(id());
      await store.rollbackTask(id(), next);
    });
    store.saveSnapshot = save;
    await store.commitTask(id(), token);
    expect(save).toHaveBeenCalledOnce();
    expect(await committed.records.list(id(), tableId())).toEqual([updated]);
  });

  it("rollback discards all task records, history and evidence without changing the local snapshot", async () => {
    const original = row("original", "原角色");
    await store.repositories().records.create(original, []);
    const before = await store.snapshot(id());
    const token = await store.begin(id());
    const task = store.repositories("write", token);
    const records = writer(task);
    await records.update(id(), tableId(), original.id, {
      expectedRevisionId: original.revisionId,
      revisionSource: "agent",
      patch: { name: "暂存修改" },
    });
    await records.create(id(), tableId(), { payload: { name: "新角色" } });
    await task.records.create(row("evidenced", "带证据角色"), [
      {
        evidence_id: "new-evidence" as MemoryEvidenceId,
        source_type: "sync_floor",
        source_id: 2,
        storage_mode: "reference",
        extraProps: {},
      },
    ]);
    expect(await task.records.list(id(), tableId())).toHaveLength(3);
    expect(await task.records.listHistory({ memorySpaceId: id() })).toHaveLength(1);
    await store.rollbackTask(id(), token);
    expect(await store.snapshot(id())).toEqual(before);
    expect(await store.repositories().records.list(id(), tableId())).toEqual([original]);
  });

  it("one failed tool savepoint rolls back its writes while the task can continue", async () => {
    const token = await store.begin(id());
    const task = store.repositories("write", token);
    await task.records.create(row("first", "第一步"), []);
    await expect(
      store.write(
        id(),
        async () => {
          await client.putEntity(id(), "record", row("invalid-step", "未完成"));
          throw new Error("当前工具失败");
        },
        token,
      ),
    ).rejects.toThrow("当前工具失败");
    expect(await task.records.find(id(), tableId(), row("invalid-step", "").id)).toBeUndefined();
    expect(await task.records.list(id(), tableId())).toHaveLength(1);
    await task.records.create(row("last", "修正成功"), []);
    await store.commitTask(id(), token);
    expect(
      (await store.repositories().records.list(id(), tableId())).map((record) => record.id).sort(),
    ).toEqual(["first", "last"]);
  });

  it("database constraint failure rolls back new evidence and permits the next tool call", async () => {
    const token = await store.begin(id());
    const task = store.repositories("write", token);
    const evidence = {
      evidence_id: "evidence" as MemoryEvidenceId,
      source_type: "sync_floor",
      source_id: 1,
      storage_mode: "reference" as const,
      extraProps: {},
    };
    await expect(task.records.create(row("invalid", ""), [evidence])).rejects.toThrow();
    expect(await task.records.findEvidence(id(), "sync_floor", 1)).toBeUndefined();
    expect(await task.records.list(id(), tableId())).toEqual([]);
    await task.records.create(row("valid", "有效角色"), [evidence]);
    await store.commitTask(id(), token);
    expect(await store.repositories().records.findEvidence(id(), "sync_floor", 1)).toEqual(
      evidence,
    );
  });

  it("save callback failure preserves committed data and releases the writer", async () => {
    const token = await store.begin(id());
    await store.repositories("write", token).records.create(row("saved", "已提交"), []);
    store.saveSnapshot = async () => {
      throw new Error("聊天文件保存失败");
    };
    await expect(store.commitTask(id(), token)).rejects.toThrow("聊天文件保存失败");
    expect((await store.snapshot(id()))!.records).toEqual([row("saved", "已提交")]);
    store.saveSnapshot = async () => {};
    await store.repositories().records.create(row("next", "下一次"), []);
    expect(await store.repositories().records.list(id(), tableId())).toHaveLength(2);
  });

  it("public SQL views follow short edits and the shared manual/automatic fill commit publication", async () => {
    const schema = await client.describeDatabase("space");
    const binding = {
      chatIdentity: "chat",
      spaceId: "space",
      schemaKey: schema.schemaKey,
      namespace: "phone",
    };
    await client.registerDatabaseViews({
      ...binding,
      views: [
        {
          name: "phone_people",
          select: 'SELECT "$record_id", name FROM characters ORDER BY "$record_id"',
        },
      ],
    });
    const published = vi.fn();
    store.subscribe(published);
    await store.repositories().records.create(row("a", "手动编辑"), []);
    expect(
      (await client.queryDatabase({ ...binding, sql: "SELECT * FROM phone_people" })).rows,
    ).toEqual([["a", "手动编辑"]]);
    const token = await store.begin(id());
    await store.repositories("write", token).records.create(row("b", "填表提交"), []);
    expect(
      (await client.queryDatabase({ ...binding, sql: "SELECT * FROM phone_people" })).rows,
    ).toHaveLength(1);
    expect(published).toHaveBeenCalledTimes(1);
    await store.commitTask(id(), token);
    expect(published).toHaveBeenCalledTimes(2);
    expect(
      (await client.queryDatabase({ ...binding, sql: "SELECT * FROM phone_people" })).rows,
    ).toEqual([
      ["a", "手动编辑"],
      ["b", "填表提交"],
    ]);
    expect((await client.describeDatabase("space")).schemaKey).toBe(schema.schemaKey);
  });
  it("ordinary short writes preserve committed state when saving fails", async () => {
    store.saveSnapshot = async () => {
      throw new Error("保存失败");
    };
    await expect(store.repositories().records.create(row("saved", "已提交"), [])).rejects.toThrow(
      "保存失败",
    );
    expect(await store.repositories().records.list(id(), tableId())).toEqual([
      row("saved", "已提交"),
    ]);
    const next = await store.begin(id());
    await store.rollbackTask(id(), next);
  });

  it("retries snapshot persistence without replaying a committed record write", async () => {
    store.saveSnapshot = async () => {
      throw new Error("文件写回失败");
    };
    await expect(
      writer(store.repositories()).create(id(), tableId(), { payload: { name: "只创建一次" } }),
    ).rejects.toThrow("文件写回失败");
    const before = (await store.snapshot(id()))!;
    const persist = vi.fn(async () => {});
    store.saveSnapshot = persist;
    await store.write(id(), async () => undefined);
    const after = (await store.snapshot(id()))!;
    expect(after.records).toEqual(before.records);
    expect(after.history).toEqual(before.history);
    expect(after.records).toHaveLength(1);
    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith(after);
  });

  it("record creation exposes its exact committed record when file persistence fails", async () => {
    const records = writer(store.repositories());
    const failure = new Error("对话文件不可写");
    store.saveSnapshot = async () => {
      throw failure;
    };
    let caught: unknown;
    try {
      await records.create(id(), tableId(), { payload: { name: "已创建" } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemoryRecordSaveError);
    const saved = caught as MemoryRecordSaveError;
    expect(saved.message).toBe(failure.message);
    expect(saved.cause).toBeInstanceOf(MemoryCommitPersistenceError);
    expect((saved.cause as Error).cause).toBe(failure);
    expect((await store.snapshot(id()))!.records).toEqual([saved.record]);
    expect(saved.record.payload).toEqual({ name: "已创建" });
    // Retrying persistence uses the committed snapshot and creates no second record.
    store.saveSnapshot = async () => {};
    await store.saveSnapshot((await store.snapshot(id()))!);
    expect(await store.repositories().records.list(id(), tableId())).toHaveLength(1);
  });

  it("record update carries its committed revision without reading after writer release", async () => {
    const repositories = store.repositories();
    const records = writer(repositories);
    const original = (await records.create(id(), tableId(), { payload: { name: "修改前" } }))!;
    const find = vi.spyOn(repositories.records, "find");
    store.saveSnapshot = async () => {
      // The host may unload this chat immediately after the writer is released.
      find.mockRejectedValue(new Error("原对话已卸载，禁止回查"));
      throw new Error("对话文件写回失败");
    };
    let caught: unknown;
    try {
      await records.update(id(), tableId(), original.id, {
        expectedRevisionId: original.revisionId,
        revisionSource: "user",
        patch: { name: "修改后" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemoryRecordSaveError);
    const saved = caught as MemoryRecordSaveError;
    expect(saved.message).toBe("对话文件写回失败");
    expect(saved.record.id).toBe(original.id);
    expect(saved.record.revisionId).not.toBe(original.revisionId);
    expect(saved.record.payload).toEqual({ name: "修改后" });
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.records).toEqual([saved.record]);
    expect(snapshot.history).toHaveLength(1);
    await store.unload(id());
    expect(saved.record.payload).toEqual({ name: "修改后" });
  });

  it("a rejected optimistic lock stays a conflict when saving the unchanged snapshot fails", async () => {
    const repositories = store.repositories();
    const records = writer(repositories);
    const original = (await records.create(id(), tableId(), { payload: { name: "原值" } }))!;
    const commit = repositories.records.commit.bind(repositories.records);
    vi.spyOn(repositories.records, "commit").mockImplementation((mutations, evidence) =>
      commit(
        mutations.map((mutation) =>
          mutation.kind === "replace"
            ? {
                ...mutation,
                previous: { ...mutation.previous, revisionId: "stale" as MemoryRevisionId },
              }
            : mutation,
        ),
        evidence,
      ),
    );
    store.saveSnapshot = async () => {
      throw new Error("对话文件写回失败");
    };
    await expect(
      records.update(id(), tableId(), original.id, {
        expectedRevisionId: original.revisionId,
        revisionSource: "user",
        patch: { name: "未写入" },
      }),
    ).rejects.toMatchObject({ type: "memory_record_revision_conflict" });
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.records).toEqual([original]);
    expect(snapshot.history).toHaveLength(0);
  });

  it("active task excludes ordinary writes, competing tasks, source replacement and unload", async () => {
    const token = await store.begin(id());
    await expect(
      store.repositories().records.create(row("outside", "外部修改"), []),
    ).rejects.toThrow("正在填写或保存");
    await expect(store.begin(id())).rejects.toThrow("正在填写或保存");
    await expect(store.replace(unit)).rejects.toThrow("正在填写或保存");
    await expect(store.unload(id())).rejects.toThrow("正在填写或保存");
    await expect(
      store.repositories("write", Symbol("wrong")).records.create(row("wrong", "错误令牌"), []),
    ).rejects.toThrow("会话已结束");
    await store.repositories("write", token).records.create(row("task", "任务修改"), []);
    await store.rollbackTask(id(), token);
    await store.repositories().records.create(row("ordinary", "普通修改"), []);
    expect(await store.repositories().records.list(id(), tableId())).toEqual([
      row("ordinary", "普通修改"),
    ]);
  });

  it("finished task repositories reject late writes even after the space becomes idle", async () => {
    const token = await store.begin(id());
    const stale = store.repositories("write", token);
    await stale.records.create(row("discarded", "已取消"), []);
    await store.rollbackTask(id(), token);
    await expect(stale.records.create(row("late", "迟到结果"), [])).rejects.toThrow("会话已结束");
    expect(await store.repositories().records.list(id(), tableId())).toEqual([]);
    const next = await store.begin(id());
    await expect(stale.records.create(row("late-again", "迟到结果"), [])).rejects.toThrow(
      "会话已结束",
    );
    await store.rollbackTask(id(), next);
  });

  it("task revisions collapse repeated updates to one baseline history and preserve prior archives", async () => {
    const original = row("original", "最初版本");
    await store.repositories().records.create(original, []);
    const ordinary = writer(store.repositories());
    const baselineRecord = (await ordinary.update(id(), tableId(), original.id, {
      expectedRevisionId: original.revisionId,
      revisionSource: "user",
      patch: { name: "任务开始版本" },
    }))!;
    const token = await store.begin(id());
    const baseline = await client.exportSpace(id(), "write");
    const task = store.repositories("write", token);
    const records = writer(task);
    const first = (await records.update(id(), tableId(), original.id, {
      expectedRevisionId: baselineRecord.revisionId,
      revisionSource: "agent",
      patch: { name: "中间版本" },
    }))!;
    await records.update(id(), tableId(), original.id, {
      expectedRevisionId: first.revisionId,
      revisionSource: "agent",
      patch: { name: "最终版本" },
    });
    const finalRevision = "task-revision" as MemoryRevisionId;
    const archivedAt = "2026-10-24T01:00:00.000Z";
    await store.consolidateTask(baseline, token, finalRevision, archivedAt);
    await store.commitTask(id(), token);
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.history).toHaveLength(baseline.history.length + 1);
    expect(snapshot.history).toEqual(expect.arrayContaining([...baseline.history]));
    const taskHistory = snapshot.history.find((history) => history.revisionId === finalRevision)!;
    expect(taskHistory).toMatchObject({
      payload: baselineRecord.payload,
      fieldEvidence: baselineRecord.fieldEvidence,
      previousRevisionId: baselineRecord.revisionId,
      previousRevisionSource: "user",
      revisionSource: "agent",
      archivedAt,
    });
    expect(snapshot.records[0]).toMatchObject({
      payload: { name: "最终版本" },
      revisionId: finalRevision,
      revisionSource: "agent",
    });
  });

  it("new records updated repeatedly retain final task revision without intermediate history", async () => {
    const token = await store.begin(id());
    const baseline = await client.exportSpace(id(), "write");
    const task = store.repositories("write", token);
    const records = writer(task);
    const created = (await records.create(id(), tableId(), { payload: { name: "新建" } }))!;
    const updated = (await records.update(id(), tableId(), created.id, {
      expectedRevisionId: created.revisionId,
      revisionSource: "agent",
      patch: { name: "新建后修改" },
    }))!;
    await records.update(id(), tableId(), created.id, {
      expectedRevisionId: updated.revisionId,
      revisionSource: "agent",
      patch: { name: "最终状态" },
    });
    await store.consolidateTask(baseline, token, "task-new" as MemoryRevisionId, stamp);
    await store.commitTask(id(), token);
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.records).toHaveLength(1);
    expect(snapshot.records[0]).toMatchObject({
      id: created.id,
      stableId: created.id,
      payload: { name: "最终状态" },
      revisionId: "task-new",
    });
    expect(snapshot.history).toEqual([]);
  });

  it("new records deleted in the task leave no records, history or orphan evidence while baseline evidence survives", async () => {
    const preserved = {
      evidence_id: "baseline-evidence" as MemoryEvidenceId,
      source_type: "sync_floor",
      source_id: 10,
      storage_mode: "reference" as const,
      extraProps: {},
    };
    await store.repositories().records.create(row("baseline", "旧角色"), [preserved]);
    const token = await store.begin(id());
    const baseline = await client.exportSpace(id(), "write");
    const task = store.repositories("write", token);
    const transientEvidence = {
      evidence_id: "transient-evidence" as MemoryEvidenceId,
      source_type: "sync_floor",
      source_id: 20,
      storage_mode: "reference" as const,
      extraProps: {},
    };
    const transient = {
      ...row("temporary", "临时角色"),
      fieldEvidence: { name: [transientEvidence] },
    };
    await task.records.create(transient, [transientEvidence]);
    const records = writer(task);
    const updated = (await records.update(id(), tableId(), transient.id, {
      expectedRevisionId: transient.revisionId,
      revisionSource: "agent",
      patch: { name: "临时修改" },
    }))!;
    await records.delete(id(), tableId(), transient.id, updated.revisionId, "agent");
    await store.consolidateTask(baseline, token, "task-delete-new" as MemoryRevisionId, stamp);
    await store.commitTask(id(), token);
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.records).toEqual(baseline.records);
    expect(snapshot.history).toEqual(baseline.history);
    expect(snapshot.evidence).toEqual([preserved]);
  });

  it("updating an existing record back to its original value preserves original revision and timestamps", async () => {
    const original = row("original", "原值");
    await store.repositories().records.create(original, []);
    const token = await store.begin(id());
    const baseline = await client.exportSpace(id(), "write");
    const task = store.repositories("write", token);
    const records = writer(task);
    const first = (await records.update(id(), tableId(), original.id, {
      expectedRevisionId: original.revisionId,
      revisionSource: "agent",
      patch: { name: "暂存修改" },
    }))!;
    await records.update(id(), tableId(), original.id, {
      expectedRevisionId: first.revisionId,
      revisionSource: "agent",
      patch: { name: "原值" },
    });
    await store.consolidateTask(baseline, token, "unused-task-revision" as MemoryRevisionId, stamp);
    await store.commitTask(id(), token);
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.records).toEqual([original]);
    expect(snapshot.history).toEqual([]);
  });

  it("SQL结束后可卸载，文件保存持有独立快照继续完成", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered!: () => void;
    const saving = new Promise<void>((resolve) => {
      entered = resolve;
    });
    store.saveSnapshot = async () => {
      entered();
      await gate;
    };
    const pendingWrite = store.repositories().records.create(row("saved", "已提交"), []);
    await saving;
    await store.whenIdle(id());
    expect(await store.repositories().records.list(id(), tableId())).toEqual([
      row("saved", "已提交"),
    ]);
    await store.unload(id());
    expect(store.hasSpace(id())).toBe(false);
    open();
    await pendingWrite;
  });

  it("persists macro writes in the committed snapshot and replaces macros with structure", async () => {
    const macros = [
      {
        id: "m1",
        name: "人物",
        enabled: true,
        expression: { language: "query" as const, query: { table: "characters" } },
        output: { format: "text" as const, maxChars: null },
      },
    ];
    const committed = vi.fn(async () => {});
    store.saveSnapshot = committed;
    await store.repositories().spaces.setMacros(id(), macros, stamp);
    expect((await store.snapshot(id()))!.space.macros).toEqual(macros);
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({ space: expect.objectContaining({ macros }) }),
    );
    const stableId = (await store.snapshot(id()))!.space.stableId;
    await store.repositories().spaces.clearRecords(id());
    expect((await store.snapshot(id()))!.space.stableId).toBe(stableId);
    expect((await store.snapshot(id()))!.space.macros).toEqual(macros);
    await store
      .structureRebuild((snapshot) => store.saveSnapshot(snapshot))
      .rebuild({
        stableId: "rebuilt-stable-space",
        memorySpaceId: id(),
        tables: unit.tables,
        fields: unit.fields,
        macros: [],
        initializationSource: { presetId: "preset", presetName: "预设", appliedAt: stamp },
      });
    expect((await store.snapshot(id()))!.space.macros).toEqual([]);
    expect((await store.snapshot(id()))!.space).toMatchObject({
      id: id(),
      stableId: "rebuilt-stable-space",
    });
  });

  it("结构重建提交后释放writer，旧文件回调完成不得释放后续writer", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered!: () => void;
    const saving = new Promise<void>((resolve) => {
      entered = resolve;
    });
    store.saveSnapshot = async () => {
      entered();
      await gate;
    };
    const rebuild = store
      .structureRebuild((snapshot) => store.saveSnapshot(snapshot))
      .rebuild({
        stableId: "rebuilt-stable-space",
        memorySpaceId: id(),
        tables: unit.tables,
        fields: unit.fields,
        initializationSource: { presetId: "preset", presetName: "测试预设", appliedAt: stamp },
      });
    await saving;
    await store.whenIdle(id());
    const next = await store.begin(id());
    open();
    expect(await rebuild).toBe(true);
    await expect(
      store.repositories().records.create(row("concurrent", "并发修改"), []),
    ).rejects.toThrow("正在填写或保存");
    await store.rollbackTask(id(), next);
  });

  it("retains an import transaction error when structure replacement does not commit", async () => {
    await store.repositories().records.create(row("old", "保留记录"), []);
    const before = await store.snapshot(id());
    const failure = new Error("invalid replacement");
    vi.spyOn(client, "importSpace").mockRejectedValueOnce(failure);
    await expect(
      store
        .structureRebuild((snapshot) => store.saveSnapshot(snapshot))
        .rebuild({
          stableId: "rebuilt-stable-space",
          memorySpaceId: id(),
          tables: unit.tables,
          fields: unit.fields,
          initializationSource: { presetId: "replacement", presetName: "新预设", appliedAt: stamp },
        }),
    ).rejects.toBe(failure);
    expect(await store.snapshot(id())).toEqual(before);
  });

  it("订阅同步抛错或异步刷新拒绝不影响文件保存，卸载不自动恢复", async () => {
    const errors = vi.fn();
    const independent = new SqliteMemoryStore(client, {
      saveSnapshot: async () => {},
      assertCanEdit: () => {},
      reportRefreshError: errors,
    });
    await independent.replace(unit);
    independent.subscribe(() => {
      throw new Error("macro");
    });
    independent.subscribe(async () => {
      throw new Error("vector");
    });
    const save = vi.fn(async () => {});
    independent.saveSnapshot = save;
    await independent.repositories().records.create(row("event", "事件"), []);
    expect(save).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledTimes(2);
    await independent.unload(id());
    expect(independent.hasSpace(id())).toBe(false);
    expect(await independent.snapshot(id())).toBeUndefined();
  });

  it("候选待保存时拒绝旧空间编辑和新任务，生命周期卸载仍可执行", async () => {
    store.assertCanEdit = () => {
      throw new Error("请先保存候选");
    };
    await expect(store.begin(id())).rejects.toThrow("候选");
    await expect(store.repositories().records.create(row("blocked", "阻止"), [])).rejects.toThrow(
      "候选",
    );
    await store.unload(id());
    expect(store.hasSpace(id())).toBe(false);
  });
  it("SQLite 在跨业务表写入时拒绝重复稳定记录身份，并保留已提交记录", async () => {
    const secondTable = {
      ...unit.tables[0]!,
      id: "second-table",
      key: "second",
      displayStrategy: null,
    } as (typeof unit.tables)[number];
    await store.replace({ ...unit, tables: [...unit.tables, secondTable] });
    await store.repositories().records.create(row("first", "原记录"), []);
    const duplicate = {
      ...row("second", "副本"),
      stableId: "first",
      tableId: secondTable.id,
      payload: {},
    };
    await expect(store.repositories().records.create(duplicate, [])).rejects.toThrow(
      "UNIQUE constraint failed",
    );
    const snapshot = (await store.snapshot(id()))!;
    expect(snapshot.records.map((record) => record.id)).toEqual(["first"]);
  });
});
