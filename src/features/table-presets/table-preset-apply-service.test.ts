import { SqliteFloorLedger } from "../../infrastructure/memory-runtime/sqlite-floor-ledger.ts";
import { STORY_MEMORY_PRESET } from "./story-memory-preset.ts";
import { captureSpaceStructure } from "./space-structure-capture.ts";
import { buildMemorySpaceTableDigest } from "../agent/digest.ts";
import { describe, expect, it, vi } from "vitest";
import type { MemoryFieldId, MemorySpaceId, MemoryTableId } from "../memory/index.ts";
import type { ResolvedTablePreset } from "./preset-model.ts";
import { SYSTEM_TABLE_PRESET } from "./system-preset.ts";
import { TablePresetApplyService } from "./table-preset-apply-service.ts";
import {
  createServices,
  createTestDatabase,
  installDefaultPreset,
  NOW,
} from "../../infrastructure/indexeddb/test-support.ts";
import { DexieFillTaskRepository } from "../../infrastructure/indexeddb/fill-tasks/fill-task-repository.ts";

/** 应用目标预设：两张表（人物 ← 引用；关系用模板显示策略），含停用字段。 */
const TARGET_PRESET: ResolvedTablePreset = {
  id: "preset-1",
  name: "我的结构",
  description: "两表结构",
  builtIn: false,
  macros: [
    {
      id: "preset-macro",
      name: "人物摘要",
      enabled: true,
      expression: { language: "query", query: { table: "people", fields: ["name"] } },
      output: { format: "text", maxChars: null },
    },
  ],
  tables: [
    {
      key: "people",
      name: "人物",
      description: "",
      prompt: "只记人物",
      enabled: true,
      displayStrategy: { type: "field", fieldKey: "name" },
      fields: [
        {
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          prompt: "",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "secret",
          name: "秘闻",
          type: "long_text",
          required: false,
          prompt: "",
          enabled: false,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "relations",
      name: "关系",
      description: "",
      prompt: "",
      enabled: true,
      displayStrategy: { type: "template", template: "{from} -> {to}" },
      fields: [
        {
          key: "from",
          name: "从",
          type: "single_reference",
          required: true,
          prompt: "",
          enabled: true,
          options: [],
          referenceTableKey: "people",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "to",
          name: "到",
          type: "single_reference",
          required: true,
          prompt: "",
          enabled: true,
          options: [],
          referenceTableKey: "people",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
  ],
};

/** 建库 + 空间 + 系统默认结构；返回接线好的服务与端口。 */
async function setup() {
  const db = createTestDatabase();
  const services = await createServices(db);
  const space = await services.spaces.create("会话");
  await installDefaultPreset(services.memoryStore, space.id);
  const spaceRepository = services.spaceRepository;
  const taskRepository = new DexieFillTaskRepository(db, () => NOW);
  const ledgerRepository = new SqliteFloorLedger(services.memoryStore, () => NOW);
  let tableSeq = 0;
  let fieldSeq = 0;
  const apply = new TablePresetApplyService({
    validateStructure: async (structure) => structure,
    cancelActiveTask: async (id) => {
      const active = await taskRepository.findActive(id);
      if (active) {
        await taskRepository.markInterrupted(active.runId);
      }
    },
    rebuild: {
      rebuild: async (input) => {
        const rebuilt = await services.memoryStore
          .structureRebuild((snapshot) => services.memoryStore.saveSnapshot(snapshot))
          .rebuild(input);
        if (rebuilt) {
          await taskRepository.clear(input.memorySpaceId);
          await ledgerRepository.clear(input.memorySpaceId);
        }
        return rebuilt;
      },
    },
    defaultPreset: () => SYSTEM_TABLE_PRESET,
    currentChatIdentity: () => "char:3:story",
    clearChatScopeMacros: () => undefined,
    createStableSpaceId: () => "new-stable-space",
    createIds: {
      table: () => `applied-table-${++tableSeq}` as MemoryTableId,
      field: () => `applied-field-${++fieldSeq}` as MemoryFieldId,
      group: () => `group-${Math.random().toString(36).slice(2)}`,
    },
    now: () => "2026-10-18T12:00:00.000Z",
  });
  return { db, services, space, spaceRepository, taskRepository, ledgerRepository, apply };
}

describe("TablePresetApplyService（应用预设）", () => {
  it("预设验证回填分类并保留原身份与启用态，应用时关闭新语义副本", async () => {
    const preset: ResolvedTablePreset = {
      ...TARGET_PRESET,
      macros: [
        {
          ...TARGET_PRESET.macros![0]!,
          expression: {
            language: "sql",
            sql: "SELECT * FROM semantic_scores('people', '[]', 'q')",
            usesSemantic: false,
          },
        },
      ],
    };
    const rebuild = vi.fn(async () => true);
    const apply = new TablePresetApplyService({
      validateStructure: async (structure) => ({
        ...structure,
        macros: structure.macros.map((macro) => ({
          ...macro,
          expression: { ...macro.expression, usesSemantic: true },
        })),
      }),
      cancelActiveTask: async () => {},
      rebuild: { rebuild },
      defaultPreset: () => preset,
      currentChatIdentity: () => "chat",
      clearChatScopeMacros: () => {},
      createStableSpaceId: () => "new-stable-space",
      createIds: {
        table: () => crypto.randomUUID() as MemoryTableId,
        field: () => crypto.randomUUID() as MemoryFieldId,
        group: () => crypto.randomUUID(),
      },
      now: () => NOW,
    });
    const normalized = await apply.validate(preset);
    expect(normalized.macros![0]).toMatchObject({
      id: "preset-macro",
      enabled: true,
      expression: { usesSemantic: true },
    });
    await apply.installDefaultStructure("space" as MemorySpaceId);
    expect(rebuild).toHaveBeenCalledWith(
      expect.objectContaining({
        macros: [
          expect.objectContaining({
            enabled: false,
            expression: { ...preset.macros![0]!.expression, usesSemantic: true },
          }),
        ],
      }),
    );
    expect(preset.macros![0]!.enabled).toBe(true);
    expect(preset.macros![0]!.expression).toMatchObject({ usesSemantic: false });
  });

  it("确认后切换对话：在任何重建和宏清理之前拒绝操作", async () => {
    const rebuild = vi.fn(async () => true);
    const clearChatScopeMacros = vi.fn();

    const apply = new TablePresetApplyService({
      validateStructure: async (structure) => structure,
      cancelActiveTask: async () => undefined,
      rebuild: { rebuild },
      defaultPreset: () => SYSTEM_TABLE_PRESET,
      currentChatIdentity: () => "char:9:other",
      clearChatScopeMacros,
      createStableSpaceId: () => "new-stable-space",
      createIds: {
        table: () => "unused" as MemoryTableId,
        field: () => "unused" as MemoryFieldId,
        group: () => "unused",
      },
      now: () => NOW,
    });
    await expect(
      apply.applyPreset("space-A" as MemorySpaceId, TARGET_PRESET, {
        chatIdentity: "char:3:story",
        refreshMacros: async () => undefined,
      }),
    ).rejects.toThrow("对话已切换");
    expect(rebuild).not.toHaveBeenCalled();
    expect(clearChatScopeMacros).not.toHaveBeenCalled();
  });

  it("首次创建：按默认预设写结构并记录初始化来源", async () => {
    const { services } = await setup();
    const fresh = await services.spaces.create("新空间");
    const apply = new TablePresetApplyService({
      validateStructure: async (structure) => structure,
      cancelActiveTask: async () => undefined,
      rebuild: services.memoryStore.structureRebuild((snapshot) =>
        services.memoryStore.saveSnapshot(snapshot),
      ),
      defaultPreset: () => TARGET_PRESET,
      currentChatIdentity: () => undefined,
      clearChatScopeMacros: () => undefined,
      createStableSpaceId: () => "new-stable-space",
      createIds: {
        table: () => `init-table-${Math.random().toString(36).slice(2)}` as MemoryTableId,
        field: () => `init-field-${Math.random().toString(36).slice(2)}` as MemoryFieldId,
        group: () => `group-${Math.random().toString(36).slice(2)}`,
      },
      now: () => "2026-10-18T09:00:00.000Z",
    });

    await apply.installDefaultStructure(fresh.id);

    const tables = (await services.memoryStore.snapshot(fresh.id))!.tables;
    expect(tables.map((table) => table.key).sort()).toEqual(["people", "relations"]);
    const stored = await services.spaces.find(fresh.id);
    expect(stored?.macros).toEqual([expect.objectContaining({ name: "人物摘要", enabled: true })]);
    expect(stored?.macros![0]!.id).not.toBe("preset-macro");
    expect(stored?.initializationSource).toEqual({
      presetId: "preset-1",
      presetName: "我的结构",
      appliedAt: "2026-10-18T09:00:00.000Z",
    });
  });

  it("应用预设：结构重建、记录/历史/证据/任务/进度清空、空间身份保留（AC-08）", async () => {
    const { db, services, space, taskRepository, ledgerRepository, apply } = await setup();
    // 原空间内容：一条记录 + 一次修订（历史）+ 证据 + 任务 + 台账
    const characters = (await services.tableRepository.list(space.id)).find(
      (table) => table.key === "characters",
    )!;
    const fields = await services.fieldRepository.list(space.id, characters.id);
    const name = fields[0]!;
    const record = await services.records.create(space.id, characters.id, {
      payload: { [name.id]: "林夏" },
      fieldEvidence: {
        [name.id]: [{ source_type: "message", source_id: 7, storage_mode: "reference" }],
      },
    });
    await services.records.update(space.id, characters.id, record!.id, {
      expectedRevisionId: record!.revisionId,
      revisionSource: "user",
      patch: { [name.id]: "林夏（改）" },
    });
    await taskRepository.create({
      runId: "run-1",
      memorySpaceId: space.id,
      from: 0,
      to: 3,
      blockSize: 20,
      kind: "floor",
      initText: null,
      chatId: "story",
      status: "running",
      errorMessage: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await ledgerRepository.markProcessed(space.id, [0, 1]);
    const other = await services.spaces.create("另一个空间");
    await installDefaultPreset(services.memoryStore, other.id);

    const clearedChatScopeMacros = vi.fn();
    const refreshMacros = vi.fn(async () => undefined);

    const outcome = await apply.applyPreset(space.id, TARGET_PRESET, {
      chatIdentity: "char:3:story",
      refreshMacros,
    });

    expect(outcome).toEqual({ kind: "applied" });
    expect(refreshMacros).toHaveBeenCalledTimes(1);

    expect(clearedChatScopeMacros).not.toHaveBeenCalled();

    // 结构替换：旧表（含记录/历史/证据）全部消失，新结构就位
    const tables = (await services.tables.list(space.id)).map((table) => table.key);
    expect(tables).toEqual(["people", "relations"]);
    expect((await services.memoryStore.snapshot(space.id))!.records.length).toBe(0);
    expect((await services.memoryStore.snapshot(space.id))!.history.length).toBe(0);
    expect((await services.memoryStore.snapshot(space.id))!.evidence.length).toBe(0);
    // 任务与楼层进度清空
    expect(await db.memoryFillTasks.where("memorySpaceId").equals(space.id).count()).toBe(0);
    expect((await services.memoryStore.snapshot(space.id))!.floorLedger).toEqual([]);
    // 空间身份保留、来源更新为本次预设
    const stored = await services.spaces.find(space.id);
    expect(stored).toMatchObject({ id: space.id, name: "会话" });
    expect(stored?.initializationSource).toEqual({
      presetId: "preset-1",
      presetName: "我的结构",
      appliedAt: "2026-10-18T12:00:00.000Z",
    });
    // 其他空间不受影响
    expect((await services.tables.list(other.id)).length).toBe(8);
  });

  it("应用后新结构可用：引用与显示策略按新 ID 建立、停用字段保留（AC-16）", async () => {
    const { services, space, apply } = await setup();
    await apply.applyPreset(space.id, TARGET_PRESET, {
      chatIdentity: "char:3:story",
      refreshMacros: async () => undefined,
    });

    const tables = (await services.memoryStore.snapshot(space.id))!.tables;
    const people = tables.find((table) => table.key === "people")!;
    const relations = tables.find((table) => table.key === "relations")!;
    const peopleFields = await services.fields.list(space.id, people.id);
    const relationFields = await services.fields.list(space.id, relations.id);
    expect(people.displayStrategy).toEqual({ type: "field", fieldId: peopleFields[0]!.id });
    expect(peopleFields[1]!.enabled).toBe(false);
    expect(relations.displayStrategy).toEqual({
      type: "template",
      template: `{${relationFields[0]!.id}} -> {${relationFields[1]!.id}}`,
    });
    expect(relationFields.map((field) => field.referenceTableId)).toEqual([people.id, people.id]);

    // 新结构可以写入记录（显示策略可用）
    const created = await services.records.create(space.id, people.id, {
      payload: { [peopleFields[0]!.id]: "林夏" },
    });
    expect(created?.displayText).toBe("林夏");
    expect(await services.spaces.find(space.id)).toBeDefined();
  });

  it("同一预设重新初始化：可执行且记录换新初始化来源（AC-09）", async () => {
    const { services, space, apply } = await setup();
    const sync = {
      chatIdentity: "char:3:story",
      refreshMacros: async () => undefined,
    };
    await apply.applyPreset(space.id, TARGET_PRESET, sync);
    const first = await services.spaces.find(space.id);
    const outcome = await apply.applyPreset(space.id, TARGET_PRESET, sync);

    expect(outcome).toEqual({ kind: "applied" });
    const second = await services.spaces.find(space.id);
    expect(second?.initializationSource).toEqual(first?.initializationSource);
    expect((await services.tableRepository.list(space.id)).map((table) => table.key)).toEqual([
      "people",
      "relations",
    ]);
  });

  it("停止写入：进行中任务被置为 interrupted（备份必须在停止之后）", async () => {
    const { space, taskRepository, apply } = await setup();
    await taskRepository.create({
      runId: "run-2",
      memorySpaceId: space.id,
      from: 0,
      to: 3,
      blockSize: 20,
      kind: "floor",
      initText: null,
      chatId: null,
      status: "running",
      errorMessage: null,
      createdAt: NOW,
      updatedAt: NOW,
    });

    await apply.stopSpaceWrites(space.id);

    expect((await taskRepository.find("run-2"))?.status).toBe("interrupted");
  });

  it("重建中途失败：原结构、记录与任务保留，来源未更新（AC-13）", async () => {
    const { services, space, taskRepository, apply } = await setup();
    const characters = (await services.tableRepository.list(space.id)).find(
      (table) => table.key === "characters",
    )!;
    const fields = await services.fieldRepository.list(space.id, characters.id);
    await services.records.create(space.id, characters.id, {
      payload: { [fields[0]!.id]: "林夏" },
    });
    await taskRepository.create({
      runId: "run-3",
      memorySpaceId: space.id,
      from: 0,
      to: 1,
      blockSize: 20,
      kind: "floor",
      initText: null,
      chatId: null,
      status: "failed",
      errorMessage: "boom",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const before = await services.spaces.find(space.id);
    // 注入重复字段 Key，验证 SQLite 导入失败后原快照仍完整可读。
    const client = services.memoryStore.client;
    const importSpace = client.importSpace.bind(client);
    vi.spyOn(client, "importSpace").mockImplementationOnce((unit) =>
      importSpace({
        ...unit,
        fields: [...unit.fields, { ...unit.fields[0]!, id: "duplicate-field" as MemoryFieldId }],
      }),
    );

    await expect(
      apply.applyPreset(space.id, TARGET_PRESET, {
        chatIdentity: "char:3:story",
        refreshMacros: async () => undefined,
      }),
    ).rejects.toThrowError();

    // 原持久化内容保留（结构 / 记录 / 任务 / 来源）
    expect(await services.tables.list(space.id)).toHaveLength(8);
    expect((await services.memoryStore.snapshot(space.id))!.records.length).toBe(1);
    expect(await taskRepository.find("run-3")).toBeDefined();
    expect(await services.spaces.find(space.id)).toEqual(before);
  });

  it("空间不存在：应用抛错、不产生任何写入", async () => {
    const { services, apply } = await setup();
    const missing = "missing-space" as MemorySpaceId;

    await expect(
      apply.applyPreset(missing, TARGET_PRESET, {
        chatIdentity: "char:3:story",
        refreshMacros: async () => undefined,
      }),
    ).rejects.toThrowError(/记忆空间不存在/);
    expect((await services.memoryStore.snapshot(missing))?.tables.length ?? 0).toBe(0);
  });

  it("重建后同步失败：明确回报同步失败，空间保持已重建状态（AC-15）", async () => {
    const { services, space, apply } = await setup();

    const outcome = await apply.applyPreset(space.id, TARGET_PRESET, {
      chatIdentity: "char:3:story",
      refreshMacros: async () => {
        throw new Error("宏炸了");
      },
    });

    expect(outcome.kind).toBe("applied-with-sync-issue");
    if (outcome.kind !== "applied-with-sync-issue") {
      return;
    }
    expect(outcome.message).toContain("宏快照重建失败");
    // 已提交的重建不回滚、不再清空
    expect((await services.tables.list(space.id)).map((table) => table.key)).toEqual([
      "people",
      "relations",
    ]);
  });

  it("对话已切换：不清理新对话的对话级宏，并回报（AC-14）", async () => {
    const db = createTestDatabase();
    const services = await createServices(db);
    const space = await services.spaces.create("会话");
    await installDefaultPreset(services.memoryStore, space.id);
    let identity = "char:3:story";
    const clearChatScopeMacros = vi.fn();
    const rebuild = services.memoryStore.structureRebuild((snapshot) =>
      services.memoryStore.saveSnapshot(snapshot),
    );
    const apply = new TablePresetApplyService({
      validateStructure: async (structure) => structure,
      cancelActiveTask: async () => undefined,
      // 重建期间切走对话：重建提交后当前对话身份已不同
      rebuild: {
        rebuild: async (input) => {
          const rebuilt = await rebuild.rebuild(input);
          identity = "char:9:other";
          return rebuilt;
        },
      },
      defaultPreset: () => SYSTEM_TABLE_PRESET,
      currentChatIdentity: () => identity,
      clearChatScopeMacros,
      createStableSpaceId: () => "new-stable-space",
      createIds: {
        table: () => `swap-table-${Math.random().toString(36).slice(2)}` as MemoryTableId,
        field: () => `swap-field-${Math.random().toString(36).slice(2)}` as MemoryFieldId,
        group: () => `group-${Math.random().toString(36).slice(2)}`,
      },
      now: () => NOW,
    });

    const outcome = await apply.applyPreset(space.id, TARGET_PRESET, {
      chatIdentity: "char:3:story",
      refreshMacros: async () => undefined,
    });

    expect(outcome.kind).toBe("applied-with-sync-issue");
    if (outcome.kind !== "applied-with-sync-issue") {
      return;
    }
    expect(outcome.message).toContain("对话已切换");
    expect(clearChatScopeMacros).not.toHaveBeenCalled();
    // 目标空间仍按预设重建（只作用原空间）
    expect((await services.tableRepository.list(space.id)).map((table) => table.key)).toEqual([
      "people",
      "relations",
    ]);
  });

  it("对话未切换：清除本次操作所属对话的对话级宏", async () => {
    const db = createTestDatabase();
    const services = await createServices(db);
    const space = await services.spaces.create("会话");
    await installDefaultPreset(services.memoryStore, space.id);
    const clearChatScopeMacros = vi.fn();
    const apply = new TablePresetApplyService({
      validateStructure: async (structure) => structure,
      cancelActiveTask: async () => undefined,
      rebuild: services.memoryStore.structureRebuild((snapshot) =>
        services.memoryStore.saveSnapshot(snapshot),
      ),
      defaultPreset: () => SYSTEM_TABLE_PRESET,
      currentChatIdentity: () => "char:3:story",
      clearChatScopeMacros,
      createStableSpaceId: () => "new-stable-space",
      createIds: {
        table: () => `keep-table-${Math.random().toString(36).slice(2)}` as MemoryTableId,
        field: () => `keep-field-${Math.random().toString(36).slice(2)}` as MemoryFieldId,
        group: () => `group-${Math.random().toString(36).slice(2)}`,
      },
      now: () => NOW,
    });

    const outcome = await apply.applyPreset(space.id, TARGET_PRESET, {
      chatIdentity: "char:3:story",
      refreshMacros: async () => undefined,
    });

    expect(outcome).toEqual({ kind: "applied" });
    expect(clearChatScopeMacros).toHaveBeenCalledTimes(1);
  });
});

it("新预设保留共用规则与纪要归属引用，另存可往返，已有其他空间保持原样", async () => {
  const { services, space, apply } = await setup();
  const oldTables = await services.tables.list(space.id);
  const fresh = await services.spaces.create("新预设空间");
  await apply.applyPreset(fresh.id, STORY_MEMORY_PRESET, {
    chatIdentity: "char:3:story",
    refreshMacros: async () => undefined,
  });
  const stored = (await services.spaces.find(fresh.id))!;
  expect(stored.prompt).toBe(STORY_MEMORY_PRESET.prompt);
  const tables = await services.tables.list(fresh.id);
  const fields = (await services.memoryStore.snapshot(fresh.id))!.fields;
  expect(tables).toHaveLength(10);
  expect(fields).toHaveLength(51);
  const chronicle = tables.find((table) => table.key === "chronicle")!;
  const summary = tables.find((table) => table.key === "plot_summaries")!;
  const recap = tables.find((table) => table.key === "plot_recap")!;
  expect(
    fields.find((field) => field.tableId === chronicle.id && field.key === "plot_summary")
      ?.referenceTableId,
  ).toBe(summary.id);
  expect(
    fields.find((field) => field.tableId === recap.id && field.key === "covered_summary")
      ?.referenceTableId,
  ).toBe(summary.id);
  expect(fields.filter((field) => field.type === "datetime")).toHaveLength(7);
  const reader = {
    getSpace: (id: typeof fresh.id) => services.spaces.find(id),
    listTables: services.tables.list.bind(services.tables),
    listFields: services.fields.list.bind(services.fields),
  };
  const captured = await captureSpaceStructure(reader, fresh.id, stored.prompt);
  expect(captured).toEqual({
    prompt: STORY_MEMORY_PRESET.prompt,
    tables: STORY_MEMORY_PRESET.tables,
  });
  const digest = await buildMemorySpaceTableDigest(
    {
      ...reader,
      queryRecords: async () => {
        throw new Error("不应查询记录");
      },
    },
    fresh.id,
  );
  expect(digest.prompt).toBe(STORY_MEMORY_PRESET.prompt);
  expect(digest.tables[0]!.prompt).toBe(STORY_MEMORY_PRESET.tables[0]!.prompt);
  expect(digest.tables[0]!.fields[0]!.prompt).toBe(
    STORY_MEMORY_PRESET.tables[0]!.fields[0]!.prompt,
  );
  expect(await services.tables.list(space.id)).toEqual(oldTables);
});
