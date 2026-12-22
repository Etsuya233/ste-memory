import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { SqliteFloorLedger } from "../../infrastructure/memory-runtime/sqlite-floor-ledger.ts";
import { ChatSnapshotPersistence } from "../chat-mirror/chat-snapshot-persistence.ts";
import { describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import {
  MUTATE_TOOL_NAME,
  QUERY_RECORDS_TOOL_NAME,
  SUBMIT_PROPOSAL_TOOL_NAME,
} from "../agent/index.ts";
import {
  MemoryCommitPersistenceError,
  MemoryRecordService,
  MemoryRecordQueryService,
  type MemoryEvidenceId,
  type MemoryRecordHistoryId,
  type MemoryRecordId,
  type MemoryRevisionId,
  type MemorySpaceId,
  type MemorySpaceReader,
} from "../memory/index.ts";
import type { StreamFn } from "@earendil-works/pi-agent-core";
// fake-indexeddb 必须先于 dexie 模块求值（test-support 第一行 import "fake-indexeddb/auto"）
import {
  createTestDatabase,
  createTestLogDatabase,
  createServices,
  installDefaultPreset,
  type TestServices,
} from "../../infrastructure/indexeddb/test-support.ts";
import { DexieFillTaskRepository } from "../../infrastructure/indexeddb/fill-tasks/fill-task-repository.ts";
import type { SteMemoryDatabase } from "../../infrastructure/indexeddb/database.ts";
import {
  FillTaskConflictError,
  FillTaskRangeError,
  FillTaskStateError,
  type FillTaskSource,
  type FillTask,
} from "./fill-task.ts";
import { FillTaskService, type FillTaskPromptContext } from "./fill-task-service.ts";
import { FillTaskTraceStore } from "./fill-task-trace.ts";
import type { SavedFillBatch } from "./fill-task-session.ts";
import type { composePresetMessages } from "../agent-presets/preset-composer.ts";
import type { AgentPromptPreset } from "../agent-presets/preset-model.ts";
import {
  assistantMessage,
  fakeModel,
  gatedStreamFn,
  hangingStreamFn,
  lastToolResult,
  scriptedStreamFn,
  textMessage,
  thinkingMessage,
  toolCallMessage,
} from "./stream-fn-support.ts";
import type { FillSourceMessage } from "./fill-task.ts";
import type { LogEntry, LogRepository } from "../logging/log.ts";
import { DexieLogRepository } from "../../infrastructure/indexeddb/logs/log-repository.ts";
import type { CleaningRule } from "../cleaning/cleaning-rules.ts";

const NOW = "2026-07-30T01:02:03.000Z";

/** 6 条消息的假聊天：楼层 0..5（同步楼层 = ST 消息数组下标，0 基）。 */
const CHAT_LENGTH = 6;

function defaultMessagesInRange(from: number, to: number): readonly FillSourceMessage[] {
  const messages: FillSourceMessage[] = [];
  for (let floor = from; floor <= to && floor < CHAT_LENGTH; floor += 1) {
    messages.push({
      floor,
      content: floor === 1 ? "[reg] 原始内容 **带标记**" : `消息 ${floor + 1}`,
      name: floor % 2 === 0 ? "爱丽丝" : "鲍勃",
      options: { needCleaning: true },
    });
  }
  return messages;
}

/** 测试预设：内容/角色列表 → AgentPromptPreset（id/name 与组合器无关） */
function testPreset(
  messages: readonly { role: "system" | "user" | "assistant"; content: string }[],
): AgentPromptPreset {
  return {
    id: "p1",
    name: "测试预设",
    messages: messages.map((m, i) => ({
      id: `m${i}`,
      name: "",
      role: m.role,
      content: m.content,
      enabled: true,
    })),
  };
}

/** 占位符展开快照（缺省空值；测试按需覆盖）。 */
function snapshot(overrides: Partial<Parameters<typeof composePresetMessages>[1]> = {}) {
  return {
    names: { user: "小明", char: "爱丽丝" },
    charCard: "",
    userCard: "",
    worldbookText: "",
    msgText: "",
    ...overrides,
  };
}

/** 消息纯文本（LLM 消息 content 可能是字符串或文本块数组）。 */
function textOf(message: { readonly role: string; readonly content: unknown }): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return (message.content as readonly { type: string; text?: string }[])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("");
}

/** 填表 Agent 脚本：每块 mutate(create characters 云烬) → preview → submit → 自然结束。 */
function readBlock(context: Context) {
  const range = /读取第 (\d+) 到 (\d+) 楼/.exec(JSON.stringify(context.messages));
  return range
    ? [toolCallMessage("read", "read_floors", { from: Number(range[1]), to: Number(range[2]) })]
    : [];
}
function readThenStop(context: Context) {
  const calls = readBlock(context);
  return calls.length && !lastToolResult(context)
    ? assistantMessage(calls, "toolUse")
    : assistantMessage([textMessage("无需变更")], "stop");
}
function scriptedFillAgent() {
  return scriptedStreamFn((context) => {
    if (!lastToolResult(context)) {
      return assistantMessage(
        [
          ...readBlock(context),
          toolCallMessage("call-1", MUTATE_TOOL_NAME, {
            op: "create",
            table: "characters",
            patch: { name: "云烬" },
          }),
          toolCallMessage("call-3", SUBMIT_PROPOSAL_TOOL_NAME, {}),
        ],
        "toolUse",
      );
    }
    return assistantMessage([textMessage("已提交")], "stop");
  });
}

function emptyProposalAgent() {
  return scriptedStreamFn(readThenStop);
}

function failingAgent(errorMessage: string) {
  return scriptedStreamFn(() =>
    assistantMessage([textMessage(errorMessage)], "error", errorMessage),
  );
}

/** 模型请求成功但缺少提交确认，触发批次级失败，供历史重试与回滚测试使用。 */
function unconfirmedBatch(batch = 1) {
  const success = scriptedFillAgent().respond;
  let current = 0;
  return (context: Context): AssistantMessage => {
    if (!lastToolResult(context)) {
      current++;
      if (current === batch) {
        return assistantMessage(
          [
            ...readBlock(context),
            toolCallMessage("unfinished", MUTATE_TOOL_NAME, {
              op: "create",
              table: "characters",
              patch: { name: "未提交" },
            }),
          ],
          "toolUse",
        );
      }
    }
    return success(context);
  };
}

/** 台账注入失败替身：验证进度失败不撤销已保存记忆。 */
class FailingLedgerRepository extends SqliteFloorLedger {
  override async markProcessed(
    _memorySpaceId: MemorySpaceId,
    _floors: readonly number[],
  ): Promise<void> {
    throw new Error("台账写入失败（测试注入）");
  }
}

interface Harness {
  readonly service: FillTaskService;
  readonly db: SteMemoryDatabase;
  readonly services: TestServices;
  readonly spaceId: MemorySpaceId;
  readonly tasks: DexieFillTaskRepository;
  readonly ledger: SqliteFloorLedger;
  readonly logs: LogRepository;
  readonly persistence: ChatSnapshotPersistence;
  readonly retrySave: () => Promise<void>;
}

let harnessSeq = 0;

async function createHarness(
  options: {
    readonly streamFn?: StreamFn;
    readonly trace?: FillTaskTraceStore;
    readonly createLlmThrows?: boolean;
    readonly source?: FillTaskSource;
    readonly createPromptContext?: (
      storyText: string,
    ) => Promise<FillTaskPromptContext | undefined>;
    readonly logs?: LogRepository;
    readonly logError?: (message: string, error: unknown) => void;
    readonly readCleaningRule?: () => CleaningRule | undefined;
    /** 台账 markProcessed 注入失败；缺省使用真实 Dexie 台账。 */
    readonly failLedgerMarkProcessed?: boolean;
    readonly onSave?: () => Promise<void>;
    readonly saveError?: boolean;
    readonly canStartAutomaticTask?: (task: FillTask) => boolean;
    readonly onSavedSuccess?: (batch: SavedFillBatch) => Promise<void>;
    readonly onAutomaticSuccess?: (task: FillTask) => Promise<void>;
  } = {},
): Promise<Harness> {
  const db = createTestDatabase(`ste-fill-${++harnessSeq}-`);
  const services = await createServices(db, () => NOW);
  const { spaces, tables, fields } = services;
  const space = await spaces.create("会话");
  await installDefaultPreset(services.memoryStore, space.id);
  const spaceId = space.id;

  const tasks = new DexieFillTaskRepository(db, () => NOW);
  const ledger = new SqliteFloorLedger(services.memoryStore, () => NOW);
  const logs = options.logs ?? new DexieLogRepository(createTestLogDatabase(), { now: () => NOW });
  const source: FillTaskSource =
    options.source ??
    ({
      chatMessageCount: () => CHAT_LENGTH,
      chatId: () => "story",
      messagesInRange: defaultMessagesInRange,
    } as const);

  const reader: MemorySpaceReader = {
    getSpace: async () => undefined,
    listTables: (memorySpaceId) => tables.list(memorySpaceId),
    listFields: (memorySpaceId, tableId) => fields.list(memorySpaceId, tableId),
    queryRecords: (memorySpaceId, input) =>
      new MemoryRecordQueryService(
        services.tableRepository,
        services.fieldRepository,
        services.recordRepository,
      ).query(memorySpaceId, input),
  };
  let recordSeq = 0;
  let historySeq = 0;
  let revisionSeq = 0;
  let evidenceSeq = 0;
  let runSeq = 0;
  const target = {
    kind: "character" as const,
    identity: "character:story",
    chatId: "story",
    avatarUrl: "character.png",
  };
  const binding = { version: 2 as const, spaceId, chatIdentity: target.identity };
  let submittedMetadata: Record<string, unknown> = {};
  const persistence = new ChatSnapshotPersistence(
    {
      read: async () => undefined,
      verify: async () => submittedMetadata,
      submit: async (_target, file, binding) => {
        submittedMetadata = structuredClone({ steMemory: binding, steMemoryMirror: file });
        await options.onSave?.();
        if (options.saveError) {
          throw new Error("聊天文件保存失败");
        }
      },
      restore: () => {},
    },
    () => "test",
  );
  services.memoryStore.saveSnapshot = (unit) => persistence.saveCommitted(target, binding, unit);
  const service = new FillTaskService({
    assertCanEditSpace: (id) => services.memoryStore.assertCanEdit(id),
    trace: options.trace,
    canStartAutomaticTask: options.canStartAutomaticTask,
    tasks,
    ledger,
    source,
    beginTask: async (task, signal) => {
      signal.throwIfAborted();
      const memoryStore = services.memoryStore;
      const token = await memoryStore.begin(task.memorySpaceId);
      const baseline = await memoryStore.client.exportSpace(task.memorySpaceId, "write");
      const taskRepositories = memoryStore.repositories("write", token);
      const writer = new MemoryRecordService(
        taskRepositories.tables,
        taskRepositories.fields,
        taskRepositories.records,
        () => `record-${++recordSeq}` as MemoryRecordId,
        () => `history-${++historySeq}` as MemoryRecordHistoryId,
        () => `revision-${++revisionSeq}` as MemoryRevisionId,
        () => NOW,
        taskRepositories.records,
        () => `evidence-${++evidenceSeq}` as MemoryEvidenceId,
      );
      let ended = false;
      // 一个批次独占写视图；普通reader始终读取最新已提交快照。
      return {
        reader: {
          ...reader,
          queryRecords: (spaceId, input) =>
            new MemoryRecordQueryService(
              taskRepositories.tables,
              taskRepositories.fields,
              taskRepositories.records,
            ).query(spaceId, input),
        },
        ports: {
          tables: taskRepositories.tables,
          fields: taskRepositories.fields,
          records: taskRepositories.records,
        },
        evidence: taskRepositories.records,
        recordWriter: writer,
        commitAndSave: async (batch) => {
          signal.throwIfAborted();
          await memoryStore.consolidateTask(
            baseline,
            token,
            `revision-${++revisionSeq}` as MemoryRevisionId,
            NOW,
          );
          if (task.kind === "floor") {
            const batchLedger = options.failLedgerMarkProcessed
              ? new FailingLedgerRepository(memoryStore, () => NOW, token)
              : new SqliteFloorLedger(memoryStore, () => NOW, token);
            await batchLedger.markProcessed(task.memorySpaceId, batch.floors);
          }
          ended = true;
          try {
            const snapshot = await memoryStore.commitTask(task.memorySpaceId, token);
            return { chatKey: target.identity, snapshot, newFloors: batch.floors };
          } catch (error) {
            if (!(error instanceof MemoryCommitPersistenceError)) {
              throw error;
            }
          }
        },
        rollback: async (failedFloors) => {
          if (ended) {
            return;
          }
          ended = true;
          try {
            await memoryStore.rollbackTask(
              task.memorySpaceId,
              token,
              failedFloors && { floors: failedFloors, updatedAt: NOW },
            );
          } catch (error) {
            if (!(error instanceof MemoryCommitPersistenceError)) {
              throw error;
            }
          }
        },
        release: async () => {
          if (ended) {
            return;
          }
          ended = true;
          await memoryStore.rollbackTask(task.memorySpaceId, token);
        },
      };
    },
    createLlm: () => {
      if (options.createLlmThrows) {
        throw new Error("Chat Completion 源未知：请在 ST 中配置可用源");
      }
      return { streamFn: options.streamFn ?? scriptedFillAgent(), model: fakeModel() };
    },
    createRunId: () => `run-${++runSeq}`,
    createEvidenceId: () => `evidence-${++evidenceSeq}` as MemoryEvidenceId,
    now: () => NOW,
    logs,
    createPromptContext: options.createPromptContext,
    readCleaningRule: options.readCleaningRule,
    logError: options.logError,
    onSavedSuccess: options.onSavedSuccess,
    onAutomaticSuccess: options.onAutomaticSuccess,
  });
  return {
    service,
    db,
    services,
    spaceId,
    tasks,
    ledger,
    logs,
    persistence,
    retrySave: async () =>
      persistence.forceSync(
        target,
        binding,
        (await services.memoryStore.snapshot(spaceId))!,
        () => {},
      ),
  };
}

/** 轮询任务行直到终态（超时抛错）。 */
async function waitForTerminal(
  harness: Harness,
  runId: string,
  timeoutMs = 5_000,
): Promise<{ readonly status: string; readonly errorMessage: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await harness.tasks.find(runId);
    if (row && row.status !== "running" && row.status !== "queued") {
      return { status: row.status, errorMessage: row.errorMessage };
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`任务 ${runId} 未在 ${timeoutMs}ms 内到达终态`);
}

async function floorStatuses(harness: Harness): Promise<readonly string[]> {
  const entries = await harness.ledger.statuses(harness.spaceId, 0, CHAT_LENGTH - 1);
  return entries.map((entry) => entry.status);
}

/** 按 Key 查询并把结果翻转为插入序（= 时间序），供行流顺序断言。 */
async function logRowsByKey(harness: Harness, runId: string) {
  const entries = await harness.logs.byKey(runId, 100);
  return [...entries].reverse();
}

/** 生命周期行（过滤掉 fill-agent 请求行）：issue 02 断言任务/批起止顺序与级别。 */
function lifecycleRows(rows: readonly LogEntry[]): readonly LogEntry[] {
  return rows.filter((row) => row.type !== "fill-agent");
}

/**
 * 等任务结束行落库：任务行置终态与结束行写入之间有时序间隙
 * （markFailed/markSucceeded 先落库，结束日志随后 append）。
 */
async function waitForTaskEndRow(harness: Harness, runId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await harness.logs.byKey(runId, 100);
    if (rows.some((row) => row.type === "fill-task" && payloadOf(row).phase === "end")) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`任务 ${runId} 的结束日志行未在 5s 内落库`);
}

/** 日志行文本 → 解析后的载荷（Pretty JSON，查询侧零解析）。 */
function payloadOf(entry: { readonly text: string }): Record<string, unknown> {
  return JSON.parse(entry.text) as Record<string, unknown>;
}

describe("FillTaskService（手动楼层触发与运行，ticket 13）", () => {
  it("空间结构重建后旧任务无法写入：提交事务内复检任务行（spec 6.3 / AC-12）", async () => {
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 1);
    const harness = await createHarness({ streamFn });
    const { service, spaceId, db } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1, blockSize: 2 });
    // 等门控：Agent 已产出提案，尚未进入提交（安全点 2 已过、事务未开）
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && streamFn.calls.count < 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(streamFn.calls.count).toBe(1);

    // 模拟应用预设的原子重建：任务行被删除（真实路径同时替换空间结构）。
    // 提交事务在任务表上与重建互斥，且事务内复检任务行 —— 旧任务不再写入。
    await db.memoryFillTasks.where("memorySpaceId").equals(spaceId).delete();

    streamFn.gate.open();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // 旧任务没有落下任何记录/历史/证据/台账，也没有复活任务行
    expect((await harness.services.memoryStore.snapshot(spaceId))!.records.length).toBe(0);
    expect((await harness.services.memoryStore.snapshot(spaceId))!.history.length).toBe(0);
    expect((await harness.services.memoryStore.snapshot(spaceId))!.evidence.length).toBe(0);
    expect((await harness.services.memoryStore.snapshot(spaceId))!.floorLedger).toEqual([]);
    expect(await db.memoryFillTasks.count()).toBe(0);
    expect(await service.activeTask(spaceId)).toBeUndefined();
    expect(view.runId).toBeTruthy();
  });

  it("端到端：分块跑 Agent，每块原子写入记录与证据，楼层标记 processed，任务 succeeded", async () => {
    const streamFn = scriptedFillAgent();
    const stream = vi.fn(streamFn);
    const harness = await createHarness({ streamFn: stream });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 5, blockSize: 2 });
    expect(view).toMatchObject({
      status: "queued",
      from: 0,
      to: 5,
      blockSize: 2,
      errorMessage: null,
      processedCount: 0,
      totalCount: 6,
    });
    expect(typeof view.runId).toBe("string");

    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal).toEqual({ status: "succeeded", errorMessage: null });

    // 三块各提交一次 create：记录写入、修订来源 agent、来源 source（无具体时间/位置）
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    const records = await harness.services.recordRepository.list(spaceId, characters.id);
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record.revisionSource).toBe("agent");
      expect(record.source).toEqual({ type: "source", sourceTime: null, sourceLocation: null });
    }
    // 证据 6 条（整批 reference，source_type sync_floor）
    const evidenceRows = (await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence;
    expect(evidenceRows).toHaveLength(6);
    expect(evidenceRows.every((row) => row.storage_mode === "reference")).toBe(true);
    expect(evidenceRows.map((row) => row.source_id).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    // 台账：全部楼层 processed
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "processed",
      "processed",
      "processed",
      "processed",
    ]);
    expect(await harness.ledger.processedCount(spaceId, 0, 5)).toBe(6);
    // 同一轮内完成提交，不再额外请求收尾正文。
    expect(streamFn.calls.count).toBe(3);
    expect(stream.mock.calls.map((call) => call[2]?.sessionId)).toEqual([
      view.runId,
      view.runId,
      view.runId,
    ]);
  });

  it("进度写入失败：回滚同批记忆和进度，并持久记录失败楼层", async () => {
    // 文件已保存而台账收口抛错：台账与任务收口事务回滚，已提交记忆保留。
    const harness = await createHarness({
      streamFn: scriptedFillAgent(),
      failLedgerMarkProcessed: true,
    });
    const { service, spaceId, services } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1, blockSize: 2 });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("failed");
    expect(terminal.errorMessage).toContain("台账写入失败");

    const characters = (await services.tableRepository.findByKey(spaceId, "characters" as never))!;
    expect(await services.recordRepository.list(spaceId, characters.id)).toHaveLength(0);
    expect((await services.memoryStore.snapshot(spaceId))!.evidence).toEqual([]);
    expect(await floorStatuses(harness)).toEqual([
      "error",
      "error",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
  });

  it("空提案块按成功处理：无记录写入，楼层仍标记 processed", async () => {
    const harness = await createHarness({ streamFn: emptyProposalAgent() });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("succeeded");

    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(0);
    expect(await harness.ledger.processedCount(spaceId, 0, 1)).toBe(2);
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
  });

  it("回查历史不推进进度，拒绝未读证据，追加经历保留旧依据，查询返回字段楼层", async () => {
    const streamFn = scriptedStreamFn((context) => {
      const last = lastToolResult(context);
      if (!last) {
        return assistantMessage(
          [
            toolCallMessage("read", "read_floors", { from: 2, to: 3 }),
            toolCallMessage("bad", "mutate", {
              op: "create",
              table: "characters",
              patch: { name: "不应写入" },
              evidence: [1],
            }),
          ],
          "toolUse",
        );
      }
      if (last.toolCallId === "bad") {
        expect(last.isError).toBe(true);
        expect(textOf(last)).toContain("read_floors");
        return assistantMessage(
          [
            toolCallMessage("history", "read_floors", { from: 0, to: 0 }),
            toolCallMessage("create", "mutate", {
              op: "create",
              table: "characters",
              patch: { name: "云烬", background: "相识" },
              evidence: [0, 2],
            }),
          ],
          "toolUse",
        );
      }
      if (last.toolCallId === "create") {
        const { recordId, revisionId } = JSON.parse(textOf(last));
        return assistantMessage(
          [
            toolCallMessage("edit", "edit_text", {
              op: "append",
              table: "characters",
              recordId,
              expectedRevisionId: revisionId,
              field: "background",
              text: "重逢",
              evidence: [2, 3],
            }),
            toolCallMessage("query", "query_records", { table: "characters" }),
          ],
          "toolUse",
        );
      }
      if (last.toolCallId === "query") {
        expect(JSON.parse(textOf(last)).records).toMatchObject([
          { evidence: { name: [0, 2], background: [0, 2, 3] } },
        ]);
        return assistantMessage([toolCallMessage("finish", "submit_proposal", {})], "toolUse");
      }
      return assistantMessage([textMessage("完成")], "stop");
    });
    const h = await createHarness({ streamFn });
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 2, to: 3 });
    expect(await waitForTerminal(h, task.runId)).toMatchObject({
      status: "succeeded",
      errorMessage: null,
    });
    expect(await h.ledger.processedCount(h.spaceId, 0, 1)).toBe(0);
    expect(await h.ledger.processedCount(h.spaceId, 2, 3)).toBe(2);
    const snapshot = (await h.services.memoryStore.snapshot(h.spaceId))!;
    expect(snapshot.evidence.map((ref) => ref.source_id).sort()).toEqual([0, 2, 3]);
    expect(snapshot.records).toHaveLength(1);
  });
  it("漏读时拒绝完成并回滚已暂存的变更和进度", async () => {
    const streamFn = scriptedStreamFn((context) =>
      lastToolResult(context)
        ? assistantMessage([textMessage("结束")], "stop")
        : assistantMessage(
            [
              toolCallMessage("r", "read_floors", { from: 0, to: 0 }),
              toolCallMessage("m", "mutate", {
                op: "create",
                table: "characters",
                patch: { name: "甲" },
                evidence: [0],
              }),
              toolCallMessage("s", "submit_proposal", {}),
            ],
            "toolUse",
          ),
    );
    const h = await createHarness({ streamFn });
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    expect((await waitForTerminal(h, task.runId)).errorMessage).toContain("补读遗漏楼层：1");
    expect((await h.services.memoryStore.snapshot(h.spaceId))!.records).toHaveLength(0);
    expect(await h.ledger.processedCount(h.spaceId, 0, 1)).toBe(0);
  });
  it("首轮只给范围，读取工具返回未清洗的原文", async () => {
    const streamFn = emptyProposalAgent();
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, view.runId);

    // 第一轮不包含原文
    const firstTurn = streamFn.contexts[0]!;
    const text = textOf(firstTurn.messages.find((m) => m.role === "user")!);
    expect(text).toContain("read_floors");
    expect(text).not.toContain("原始内容");
    expect(textOf(lastToolResult(streamFn.contexts[1]!)!)).toContain("[reg] 原始内容 **带标记**");
  });

  it("块失败：当前批台账标记出错、任务 failed 并停止，失败原因可读", async () => {
    const streamFn = scriptedStreamFn(unconfirmedBatch());
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 3, blockSize: 2 });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("failed");
    expect(terminal.errorMessage).toContain("未确认本块完成");

    expect(await floorStatuses(harness)).toEqual([
      "error",
      "error",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
    // 失败块未产生任何数据/证据
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(0);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence).toHaveLength(
      0,
    );
    // 工具轮和回答轮结束后校验失败，未启动下一批。
    expect(streamFn.calls.count).toBe(2);
  });

  it("后续块失败：仅回滚失败批，已提交批的记录、证据与台账保留", async () => {
    const streamFn = scriptedStreamFn(unconfirmedBatch(2));
    const onSavedSuccess = vi.fn(async () => {});
    const harness = await createHarness({ streamFn, onSavedSuccess });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 5, blockSize: 2 });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("failed");
    expect(onSavedSuccess).not.toHaveBeenCalled();
    expect(terminal.errorMessage).toContain("未确认本块完成");

    // 块 1 已提交：楼层 processed、记录与证据落库；块 2 出错楼层标记 error；块 3 未跑
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "error",
      "error",
      "untracked",
      "untracked",
    ]);
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(1);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence).toHaveLength(
      2,
    );
  });

  it("对话切换：块开始前检测到 chatId 变化，任务 interrupted，楼层不标记", async () => {
    // 第一批保存时切换聊天，第二批不得开始。
    const chat = { id: "story" };
    const source: FillTaskSource = {
      chatMessageCount: () => CHAT_LENGTH,
      chatId: () => chat.id,
      messagesInRange: defaultMessagesInRange,
    };
    const streamFn = scriptedFillAgent();
    const harness = await createHarness({
      streamFn,
      source,
      onSave: async () => {
        chat.id = "other-chat";
      },
    });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 5, blockSize: 2 });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("interrupted");
    expect(terminal.errorMessage).toBeNull();

    // 块 1 已提交（已提交块保留）；块 2 起未跑、楼层不标记
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(1);
  });

  it("块内没有可处理的消息：任务 failed 且错误信息可读", async () => {
    const source: FillTaskSource = {
      chatMessageCount: () => 2,
      chatId: () => "story",
      messagesInRange: () => [],
    };
    const harness = await createHarness({ source, streamFn: emptyProposalAgent() });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
    });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("failed");
    expect(terminal.errorMessage).toContain("消息块 [0, 1] 内没有可处理的消息");
  });

  it("运行中再次提交进入同一队列，取消等待项不影响当前任务", async () => {
    const streamFn = gatedStreamFn(emptyProposalAgent().respond, 1);
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;
    const activity: (MemorySpaceId | null)[] = [];
    const unsubscribe = service.activity.subscribe(() =>
      activity.push(service.activity.getSpaceId()),
    );
    const first = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(1));
    const second = await service.submit({ memorySpaceId: spaceId, from: 2, to: 3 });
    expect((await service.pendingTasks(spaceId)).map((task) => task.runId)).toEqual([
      first.runId,
      second.runId,
    ]);
    await service.cancel(spaceId, second.runId);
    expect(await service.activeTask(spaceId)).toMatchObject({ runId: first.runId });
    expect(activity).toEqual([spaceId]);
    streamFn.gate.open();
    expect((await waitForTerminal(harness, first.runId)).status).toBe("succeeded");
    await vi.waitFor(() => expect(activity).toEqual([spaceId, null]));
    unsubscribe();
    expect(await harness.tasks.find(second.runId)).toMatchObject({ status: "interrupted" });
  });

  it("用户取消：打断模型并回滚当前批后标记 interrupted，楼层不标记", async () => {
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 2);
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;

    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 5, blockSize: 2 });
    // 等块 2 开始（第 2 次流式调用触发门控）：块 1 已提交完成
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && streamFn.calls.count < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(streamFn.calls.count).toBe(2);

    // 取消：立即落为 interrupted（与关 tab 同态，不自动重放）
    const cancelled = await service.cancel(spaceId, view.runId);
    expect(cancelled).toMatchObject({ runId: view.runId, status: "interrupted" });
    expect(service.activity.getSpaceId()).toBeNull();
    expect(cancelled.errorMessage).toBeNull();

    // 放行块 2：Agent 完成后在提交前检查到中断，提案被丢弃、楼层不标记
    streamFn.gate.open();
    await vi.waitFor(async () => {
      const rows = lifecycleRows(await logRowsByKey(harness, view.runId));
      expect(
        rows.some(
          (row) =>
            row.type === "fill-run" &&
            payloadOf(row).batch === 2 &&
            payloadOf(row).status === "interrupted",
        ),
      ).toBe(true);
    });
    expect(await harness.tasks.find(view.runId)).toMatchObject({ status: "interrupted" });
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
    // 块 1 已提交 1 条记录；块 2 的提案未落库、证据只属于块 1 的楼层
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(1);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence).toHaveLength(
      2,
    );
  });

  it("取消已终态任务抛状态错误；任务不存在抛 NotFound", async () => {
    const harness = await createHarness({ streamFn: emptyProposalAgent() });
    const { service, spaceId } = harness;
    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, view.runId);

    await service.cancel(spaceId, view.runId).catch((error) => {
      expect(error).toBeInstanceOf(FillTaskStateError);
      expect((error as FillTaskStateError).task.status).toBe("succeeded");
    });
    await expect(service.cancel(spaceId, "run-missing")).rejects.toThrow(/填表任务不存在/);
  });

  it("启动标记 interrupted：非终态任务全部中断、不自动重放、不占用活动名额", async () => {
    const harness = await createHarness({ streamFn: hangingStreamFn() });
    const { service, spaceId } = harness;
    const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 5 });

    // 等待任务进入运行后模拟页面重开。
    await vi.waitFor(async () =>
      expect((await harness.tasks.find(view.runId))!.status).toBe("running"),
    );
    await service.markInterruptedOnStartup(harness.spaceId);

    const row = await harness.tasks.find(view.runId);
    expect(row).toMatchObject({ status: "interrupted", errorMessage: null });
    expect(await harness.tasks.findActive(spaceId)).toBeUndefined();
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
    // 中断后活动名额释放：可提交新任务
    const resubmit = await service.submit({ memorySpaceId: spaceId, from: 0, to: 5 });
    expect(resubmit.status).toBe("queued");
  });

  it("范围校验：非法楼层区间/分块大小提交即拒绝（可读原因），不创建任务", async () => {
    const harness = await createHarness();
    const { service, spaceId } = harness;

    for (const input of [
      { from: 3, to: 2 },
      { from: -1, to: 4 },
      { from: 0, to: 6 }, // to 越界（chatLength = 6）
      { from: 0, to: 5, blockSize: 0 },
      { from: 1.5, to: 5 },
    ] as const) {
      await service.submit({ memorySpaceId: spaceId, ...input }).catch((error) => {
        expect(error).toBeInstanceOf(FillTaskRangeError);
        expect((error as FillTaskRangeError).message).toContain("楼层");
      });
    }
    // 拒绝后无任务行
    expect(await harness.tasks.findActive(spaceId)).toBeUndefined();

    // 空对话（0 条消息）不可提交
    const emptySource: FillTaskSource = {
      chatMessageCount: () => 0,
      chatId: () => "story",
      messagesInRange: () => [],
    };
    const harness2 = await createHarness({ source: emptySource });
    await expect(
      harness2.service.submit({ memorySpaceId: harness2.spaceId, from: 0, to: 0 }),
    ).rejects.toBeInstanceOf(FillTaskRangeError);
  });

  it("连接配置缺失时任务失败并阻塞队列，保留可读原因", async () => {
    const harness = await createHarness({ createLlmThrows: true });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    expect((await waitForTerminal(harness, view.runId)).errorMessage).toContain(
      "Chat Completion 源未知",
    );
    expect((await harness.service.pendingTasks(harness.spaceId))[0]).toMatchObject({
      runId: view.runId,
      blocksQueue: true,
    });
    await vi.waitFor(() => expect(harness.service.activity.getSpaceId()).toBeNull());
  });

  it("重复处理已成功范围：证据复用既有行（同源唯一不冲突），任务仍成功", async () => {
    const harness = await createHarness({ streamFn: scriptedFillAgent() });
    const { service, spaceId } = harness;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const view = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
      const terminal = await waitForTerminal(harness, view.runId);
      expect(terminal.status).toBe("succeeded");
    }

    // 两轮任务都成功：记录各新增 1 条；证据行不重复（同源唯一，第二轮复用既有行）
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(2);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence).toHaveLength(
      2,
    );
  });

  it("最近任务列表：createdAt 倒序、视图带进度计数", async () => {
    const harness = await createHarness({ streamFn: emptyProposalAgent() });
    const { service, spaceId } = harness;

    const first = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, first.runId);
    const second = await service.submit({ memorySpaceId: spaceId, from: 2, to: 3 });
    await waitForTerminal(harness, second.runId);

    const statuses = vi.spyOn(harness.ledger, "statuses");
    const recent = await service.recentTasks(spaceId, 5);
    expect(statuses).toHaveBeenCalledExactlyOnceWith(spaceId, 0, 3);
    expect(recent.map((row) => row.runId)).toEqual([second.runId, first.runId]);
    expect(recent[0]).toMatchObject({ status: "succeeded", processedCount: 2, totalCount: 2 });
    expect(recent[1]).toMatchObject({ processedCount: 2, totalCount: 2 });
    expect(await service.recentTasks(spaceId, 1)).toEqual([recent[0]]);
    expect(await service.recentTasks(spaceId, 1, [first.runId, second.runId])).toEqual(recent);
    expect(await service.recentTasks("other" as MemorySpaceId, 1, [first.runId])).toEqual([]);
    await harness.ledger.markError(spaceId, [2]);
    expect((await service.recentTasks(spaceId, 5)).map((task) => task.processedCount)).toEqual([
      1, 2,
    ]);
  });

  it("失败任务重试：按原范围与原块大小重跑为新任务，旧任务保持 failed，error 楼层重跑成功覆盖为 processed", async () => {
    const harness = await createHarness({ streamFn: scriptedStreamFn(unconfirmedBatch()) });
    const { service, spaceId } = harness;

    // 首轮：块 [1,2] 失败 → 任务 failed，出错楼层标记 error
    const first = await service.submit({ memorySpaceId: spaceId, from: 1, to: 4, blockSize: 2 });
    const failed = await waitForTerminal(harness, first.runId);
    expect(failed.status).toBe("failed");
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "error",
      "error",
      "untracked",
      "untracked",
      "untracked",
    ]);

    // 重试：新任务同范围同块大小；旧任务保持 failed 在历史
    const retried = await service.retry(spaceId, first.runId);
    expect(retried).toMatchObject({ status: "queued", from: 1, to: 4, blockSize: 2 });
    expect(retried.runId).not.toBe(first.runId);

    const terminal = await waitForTerminal(harness, retried.runId);
    expect(terminal.status).toBe("succeeded");
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "processed",
      "processed",
      "processed",
      "processed",
      "untracked",
    ]);
    const history = await service.recentTasks(spaceId, 5);
    expect(history.map((row) => [row.runId, row.status])).toEqual([
      [retried.runId, "succeeded"],
      [first.runId, "failed"],
    ]);
  });

  it("中断任务可重试：取消后按原范围重跑，新任务正常完成（不自动重放，手动重试生效）", async () => {
    // 第一轮（run 1）第一次流式调用被门控挂起：取消后任务停在 agent.run，无任何块提交
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 1);
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;

    const first = await service.submit({ memorySpaceId: spaceId, from: 0, to: 3, blockSize: 2 });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && streamFn.calls.count < 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(streamFn.calls.count).toBe(1);

    await service.cancel(spaceId, first.runId);
    expect(await harness.tasks.find(first.runId)).toMatchObject({ status: "interrupted" });
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);

    // 重试：新任务同范围，正常完成；run 1 保持 interrupted 在历史
    const retried = await service.retry(spaceId, first.runId);
    expect(retried).toMatchObject({ status: "queued", from: 0, to: 3, blockSize: 2 });
    expect(streamFn.calls.count).toBe(1);
    streamFn.gate.open();
    const terminal = await waitForTerminal(harness, retried.runId);
    expect(terminal.status).toBe("succeeded");
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "processed",
      "processed",
      "untracked",
      "untracked",
    ]);
    expect(await harness.tasks.find(first.runId)).toMatchObject({ status: "interrupted" });
  });

  it("并发重试阻塞项只替换一次，保留原队列位置", async () => {
    const streamFn = gatedStreamFn(unconfirmedBatch(), 3);
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;
    const first = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, first.runId);
    const later = await service.submit({ memorySpaceId: spaceId, from: 2, to: 3 });
    const results = await Promise.allSettled([
      service.retry(spaceId, first.runId),
      service.retry(spaceId, first.runId),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const pending = await service.pendingTasks(spaceId);
    expect(pending[0]!.queuePosition).toBe(1);
    expect(pending[1]!.runId).toBe(later.runId);
    streamFn.gate.open();
    await vi.waitFor(async () => expect(await service.pendingTasks(spaceId)).toEqual([]));
  });

  it("重试不存在的任务抛 NotFound", async () => {
    const harness = await createHarness();
    await expect(harness.service.retry(harness.spaceId, "run-missing")).rejects.toThrow(
      /填表任务不存在/,
    );
  });

  it("createPromptContext：system 消息展开进 system prompt（占位符单遍展开）", async () => {
    let seenSystemPrompt: string | undefined;
    const stream = scriptedStreamFn((context) => {
      seenSystemPrompt = getCurrentSystemPrompt(context.messages);
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      // 与插件真实装配同构：预设 + 提交时快照 → service 块循环展开编排消息
      createPromptContext: async () => ({
        preset: testPreset([
          {
            role: "system",
            content: "你是{{char}}的破限填写员，服务于{{user}}\n\n{{tablesDigest}}",
          },
        ]),
        snapshot: snapshot({ names: { user: "小明", char: "爱丽丝" } }),
      }),
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, view.runId);
    expect(seenSystemPrompt).toBeDefined();
    expect(seenSystemPrompt!).toContain("你是爱丽丝的破限填写员，服务于小明");
    expect(seenSystemPrompt!).toContain("可用表与字段"); // {{tablesDigest}} 展开
    expect(seenSystemPrompt!).not.toContain("{{char}}");
  });

  it("createPromptContext：收到任务范围的合并剧情文本，{{worldbook}} 展开为扫描快照", async () => {
    let seenStoryText: string | undefined;
    let seenSystemPrompt: string | undefined;
    const stream = scriptedStreamFn((context) => {
      seenSystemPrompt = getCurrentSystemPrompt(context.messages);
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      createPromptContext: async (storyText) => {
        seenStoryText = storyText;
        return {
          preset: testPreset([{ role: "system", content: "世界观参考：\n{{worldbook}}" }]),
          snapshot: snapshot({ worldbookText: storyText }),
        };
      },
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, view.runId);
    // 合并文本 = 范围消息「名字：内容」逐行拼接（楼层升序），与构建契约一致
    expect(seenStoryText).toBe("爱丽丝：消息 1\n鲍勃：[reg] 原始内容 **带标记**");
    expect(seenSystemPrompt!).toContain(
      "世界观参考：\n爱丽丝：消息 1\n鲍勃：[reg] 原始内容 **带标记**",
    );
  });

  it("createPromptContext：{{msg}} 引用时本轮消息为空，块内容只经占位符展开", async () => {
    let seenMessages: readonly { readonly role: string; readonly text: string }[] = [];
    const stream = scriptedStreamFn((context) => {
      if (!lastToolResult(context)) {
        seenMessages = context.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, text: textOf(m) }));
      }
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      createPromptContext: async () => ({
        // 预设引用 {{msg}}：接管消息编排（本轮消息 = []，块内容只经占位符展开）
        preset: testPreset([
          { role: "system", content: "你是记忆助手。" },
          { role: "user", content: "请总结：\n{{msg}}" },
        ]),
        snapshot: snapshot(),
      }),
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, view.runId);
    // 对话 = system（单独检查）+ 编排 user（含块内容）；
    // 没有追加的块提示词（{{msg}} 接管）
    expect(seenMessages.map((m) => m.role)).toEqual(["user"]);
    expect(seenMessages[0]!.text).toContain("请总结：");
    expect(seenMessages[0]!.text).toContain("read_floors 读取第 0 到 1 楼");
    expect(seenMessages[0]!.text).not.toContain("原始内容");
    expect(seenMessages[0]!.text).not.toContain("请依据这些消息更新记忆表格");
    // system 消息内容进入 system prompt（对话消息不含 system 角色）
    expect(seenMessages.some((m) => m.role === "system")).toBe(false);
  });

  it("createPromptContext：编排 user/assistant 消息作为对话前缀，块提示词追加在最后", async () => {
    let seenMessages: readonly { readonly role: string; readonly text: string }[] = [];
    const stream = scriptedStreamFn((context) => {
      if (!lastToolResult(context)) {
        seenMessages = context.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, text: textOf(m) }));
      }
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      createPromptContext: async () => ({
        preset: testPreset([
          { role: "user", content: "开场设定问题" },
          { role: "assistant", content: "开场回答" },
        ]),
        snapshot: snapshot(),
      }),
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 0 });
    await waitForTerminal(harness, view.runId);
    // 前缀（编排 user/assistant）+ 追加的块提示词（最后一条 user）
    expect(seenMessages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(seenMessages[0]!.text).toBe("开场设定问题");
    expect(seenMessages[1]!.text).toBe("开场回答");
    expect(seenMessages[2]!.text).toContain("read_floors 读取第 0 到 0 楼");
  });

  it("createPromptContext 缺省：使用核心默认提示词（system prompt 为默认指令）", async () => {
    let seenSystemPrompt: string | undefined;
    const stream = scriptedStreamFn((context) => {
      seenSystemPrompt = getCurrentSystemPrompt(context.messages);
      return readThenStop(context);
    });
    const harness = await createHarness({ streamFn: stream });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 0 });
    await waitForTerminal(harness, view.runId);
    expect(seenSystemPrompt).toContain("你是记忆表格填写助手");
    expect(seenSystemPrompt).toContain("可用表与字段");
  });

  it("assistant 结尾预设直接进入 run（守卫已删）：{{msg}} 接管 + 无 user 消息不报错", async () => {
    let seenMessages: readonly { readonly role: string; readonly text: string }[] = [];
    const stream = scriptedStreamFn((context) => {
      if (!lastToolResult(context)) {
        seenMessages = context.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, text: textOf(m) }));
      }
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      createPromptContext: async () => ({
        preset: testPreset([
          { role: "system", content: "你是记忆助手。" },
          { role: "assistant", content: "开场回答\n{{msg}}" },
        ]),
        snapshot: snapshot(),
      }),
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    const terminal = await waitForTerminal(harness, view.runId);
    // 任务成功：assistant 结尾的编排消息直接进入 run（不再抛「最后一条必须 user」）
    expect(terminal.status).toBe("succeeded");
    expect(seenMessages.map((m) => m.role)).toEqual(["assistant"]);
    expect(seenMessages[0]!.text).toContain("read_floors 读取第 0 到 1 楼");
    expect(seenMessages[0]!.text).not.toContain("请依据这些消息更新记忆表格");
  });
});

/** 捕获每块喂给 Agent 的块提示词全文。 */
function capturePrompts(onPrompt: (text: string) => void) {
  return scriptedStreamFn((context) => {
    const result = lastToolResult(context);
    if (result) {
      onPrompt(textOf(result));
    }
    return readThenStop(context);
  });
}

describe("FillTaskService 内容清洗（ticket 22 / ADR 0011）", () => {
  it("注入 readCleaningRule：喂给 Agent 的消息已按规则清洗；空规则保持原文", async () => {
    const prompts: string[] = [];
    const harness = await createHarness({
      streamFn: capturePrompts((text) => prompts.push(text)),
      readCleaningRule: () => ({
        id: "c1",
        name: "去标记",
        keepTags: [],
        excludeTags: [{ pre: "**", post: "**" }],
        enabled: true,
      }),
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 5 });
    await waitForTerminal(harness, view.runId);
    const prompt = prompts.join("\n");
    expect(prompt).toContain("原始内容 ");
    expect(prompt).not.toContain("**");

    // 未选择规则 = 不清洗（缺省无端口由既有测试断言原文进提示词）
    const rawPrompts: string[] = [];
    const harness2 = await createHarness({
      streamFn: capturePrompts((text) => rawPrompts.push(text)),
      readCleaningRule: () => undefined,
    });
    const view2 = await harness2.service.submit({
      memorySpaceId: harness2.spaceId,
      from: 0,
      to: 5,
    });
    await waitForTerminal(harness2, view2.runId);
    expect(rawPrompts.join("\n")).toContain("**带标记**");
  });

  it("只清洗 AI 输出：用户消息、系统消息与缺省 options 的消息保持原文", async () => {
    const prompts: string[] = [];
    const harness = await createHarness({
      source: {
        chatMessageCount: () => 3,
        chatId: () => "story",
        messagesInRange: () => [
          { floor: 0, name: "User", content: "用户 <drop>保留</drop>消息" },
          {
            floor: 1,
            name: "爱丽丝",
            content: "AI <drop>去掉</drop>消息",
            options: { needCleaning: true },
          },
          {
            floor: 2,
            name: "System",
            content: "系统 <drop>保留</drop>提示",
            options: { needCleaning: false },
          },
        ],
      },
      streamFn: capturePrompts((text) => prompts.push(text)),
      readCleaningRule: () => ({
        id: "c1",
        name: "去标记",
        keepTags: [],
        excludeTags: [{ pre: "<drop>", post: "</drop>" }],
        enabled: true,
      }),
    });
    const task = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 2 });
    const terminal = await waitForTerminal(harness, task.runId);
    expect(terminal.status).toBe("succeeded");

    const prompt = prompts.join("\n");
    expect(prompt).toContain("用户 <drop>保留</drop>消息");
    expect(prompt).toContain("系统 <drop>保留</drop>提示");
    expect(prompt).toContain("AI 消息");
    expect(prompt).not.toContain("去掉");
  });

  it("单份规则先排除再保留：思考区域的正文不进入 Agent 输入", async () => {
    const prompts: string[] = [];
    const harness = await createHarness({
      source: {
        chatMessageCount: () => 1,
        chatId: () => "story",
        messagesInRange: () => [
          {
            floor: 0,
            name: "角色",
            content: "<think><正文>草稿不应进入Agent</正文></think><正文>正式正文输入</正文>",
            options: { needCleaning: true },
          },
        ],
      },
      streamFn: capturePrompts((text) => prompts.push(text)),
      readCleaningRule: () => ({
        id: "c1",
        name: "正文",
        enabled: true,
        excludeTags: [{ pre: "<think>", post: "</think>" }],
        keepTags: [{ pre: "<正文>", post: "</正文>" }],
      }),
    });
    const task = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 0 });
    const terminal = await waitForTerminal(harness, task.runId);
    expect(terminal.status).toBe("succeeded");
    expect(prompts.join("\n")).toContain("正式正文输入");
    expect(prompts.join("\n")).not.toContain("草稿不应进入Agent");
  });

  it("任务开始时冻结规则：中途变更不影响后续块", async () => {
    const prompts: string[] = [];
    let calls = 0;
    const markedSource: FillTaskSource = {
      chatMessageCount: () => CHAT_LENGTH,
      chatId: () => "story",
      messagesInRange: (from, to) =>
        defaultMessagesInRange(from, to).map((message) =>
          message.floor === 4 ? { ...message, content: "消息 **带标记** 5" } : message,
        ),
    };
    const harness = await createHarness({
      source: markedSource,
      streamFn: capturePrompts((text) => prompts.push(text)),
      readCleaningRule: () => {
        calls += 1;
        return calls === 1
          ? {
              id: "c1",
              name: "去标记",
              keepTags: [],
              excludeTags: [{ pre: "**", post: "**" }],
              enabled: true,
            }
          : undefined;
      },
    });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 5,
      blockSize: 3,
    });
    await waitForTerminal(harness, view.runId);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("原始内容 ");
    expect(prompts[0]).not.toContain("**");
    expect(prompts[1]).toContain("消息  5");
    expect(prompts[1]).not.toContain("**");
  });
});

describe("FillTaskService 填表开始日志（ticket 01 / ADR 0015）", () => {
  it("楼层任务提交：写入 fill-task 开始行（kind/range/batchSize/startedAt，Pretty JSON，info）", async () => {
    const harness = await createHarness({ streamFn: emptyProposalAgent() });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 5,
      blockSize: 2,
    });

    await waitForTaskEndRow(harness, view.runId);
    // 开始行在执行时写入；查询时任务可能已跑完（结束行也随之落库），
    // 断言目标 = 开始行本身（按 phase 定位，不依赖任务完成时机）
    const entries = await harness.logs.byKey(view.runId, 100);
    const start = entries.find(
      (entry) => entry.type === "fill-task" && payloadOf(entry).phase === "start",
    );
    expect(start).toMatchObject({ type: "fill-task", key: view.runId, level: "info" });
    expect(start!.text).toBe(
      JSON.stringify(
        {
          phase: "start",
          kind: "floor",
          range: { from: 0, to: 5 },
          batchSize: 2,
          startedAt: NOW,
        },
        null,
        2,
      ),
    );
  });

  it("初始化填表提交：开始行 kind=init，省略 range", async () => {
    const harness = await createHarness({ streamFn: emptyProposalAgent() });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: "设定",
    });

    await waitForTaskEndRow(harness, view.runId);
    // 同楼层任务：从已落行中定位开始行（任务可能已跑完）
    const entries = await harness.logs.byKey(view.runId, 100);
    const start = entries.find(
      (entry) => entry.type === "fill-task" && payloadOf(entry).phase === "start",
    );
    const payload = payloadOf(start!) as Record<string, unknown>;
    expect(payload).toEqual({
      phase: "start",
      kind: "init",
      batchSize: 1,
      startedAt: NOW,
    });
    expect(payload).not.toHaveProperty("range");
  });

  it("开始行写入失败：只记警告，不阻断任务（best-effort）", async () => {
    const logError = vi.fn();
    const harness = await createHarness({
      streamFn: emptyProposalAgent(),
      logError,
      logs: {
        append: async () => {
          throw new Error("日志库写入失败");
        },
        recent: async () => [],
        byKey: async () => [],
        clearAll: async () => undefined,
      },
    });

    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    await waitForTerminal(harness, view.runId);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("开始日志写入失败"),
      expect.any(Error),
    );

    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("succeeded");
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
  });
});

describe("FillTaskService 填表生命周期行流（issue 02 / ADR 0016）", () => {
  it("成功任务：任务起止 + 每批起止行按时间序写入，内容与级别正确，文本为 Pretty JSON", async () => {
    const harness = await createHarness({ streamFn: scriptedFillAgent() });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 5,
      blockSize: 2,
    });
    await waitForTerminal(harness, view.runId);
    await waitForTaskEndRow(harness, view.runId);

    const rows = await logRowsByKey(harness, view.runId);
    const lifecycle = lifecycleRows(rows);
    // 生命周期行 = 任务开始 → 每批开始/结束 → 任务结束（全部 info：开始行 + 成功结束行）
    expect(lifecycle.map((row) => [row.type, row.level])).toEqual([
      ["fill-task", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-task", "info"],
    ]);
    expect(payloadOf(lifecycle[0]!)).toEqual({
      phase: "start",
      kind: "floor",
      range: { from: 0, to: 5 },
      batchSize: 2,
      startedAt: NOW,
    });
    for (const [index, batch] of [
      [0, 1],
      [1, 2],
      [2, 3],
    ] as const) {
      const block = { from: batch * 2 - 2, to: batch * 2 - 1 };
      expect(payloadOf(lifecycle[index * 2 + 1]!)).toEqual({
        phase: "start",
        batch,
        block,
        startedAt: NOW,
      });
      expect(payloadOf(lifecycle[index * 2 + 2]!)).toEqual({
        phase: "end",
        batch,
        block,
        status: "succeeded",
        errorMessage: null,
        endedAt: NOW,
        durationMs: 0,
      });
    }
    expect(payloadOf(lifecycle[7]!)).toEqual({
      phase: "end",
      status: "succeeded",
      errorMessage: null,
      endedAt: NOW,
      durationMs: 0,
    });
    // 全部行均为 Pretty JSON（可直接阅读），无单行小 JSON
    expect(rows.every((row) => row.text.includes("\n"))).toBe(true);
  });

  it("失败任务：出错批结束行与任务结束行为 error 级并携带失败原因，已提交批正常收尾", async () => {
    const streamFn = scriptedStreamFn(unconfirmedBatch(2));
    const harness = await createHarness({ streamFn });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
    });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("failed");
    await waitForTaskEndRow(harness, view.runId);

    const rows = await logRowsByKey(harness, view.runId);
    const lifecycle = lifecycleRows(rows);
    expect(lifecycle.map((row) => [row.type, row.level])).toEqual([
      ["fill-task", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "error"],
      ["fill-task", "error"],
    ]);
    // 块 1 成功、块 2 失败（失败原因进入批结束行与任务结束行）
    expect(payloadOf(lifecycle[2]!)).toMatchObject({ phase: "end", batch: 1, status: "succeeded" });
    expect(payloadOf(lifecycle[4]!)).toEqual({
      phase: "end",
      batch: 2,
      block: { from: 2, to: 3 },
      status: "failed",
      errorMessage: "Agent 已修改记录但未确认本块完成，本次任务已撤销",
      endedAt: NOW,
      durationMs: 0,
    });
    expect(payloadOf(lifecycle[5]!)).toEqual({
      phase: "end",
      status: "failed",
      errorMessage: "Agent 已修改记录但未确认本块完成，本次任务已撤销",
      endedAt: NOW,
      durationMs: 0,
    });
  });

  it("运行中即可查询已完成行；取消后进行中批以 interrupted 收尾，任务结束行为中断（warn）", async () => {
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 2);
    const harness = await createHarness({ streamFn });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 5,
      blockSize: 2,
    });
    // 等块 2 开始（第 2 次调用被门控挂起）：块 1 已提交完成
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && streamFn.calls.count < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(streamFn.calls.count).toBe(2);

    // 边跑边写：任务开始 + 块 1 起止 + 块 2 开始已可见，无需等任务结束
    const running = lifecycleRows(await logRowsByKey(harness, view.runId));
    expect(running.map((row) => [row.type, row.level])).toEqual([
      ["fill-task", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
    ]);
    expect(payloadOf(running[2]!)).toMatchObject({ phase: "end", batch: 1, status: "succeeded" });
    expect(payloadOf(running[3]!)).toEqual({
      phase: "start",
      batch: 2,
      block: { from: 2, to: 3 },
      startedAt: NOW,
    });

    // 取消：任务结束行（interrupted，warn）立即写入
    const cancelled = await harness.service.cancel(harness.spaceId, view.runId);
    expect(cancelled).toMatchObject({
      runId: view.runId,
      status: "interrupted",
      errorMessage: null,
    });
    const afterCancel = lifecycleRows(await logRowsByKey(harness, view.runId));
    expect(afterCancel[5]).toMatchObject({ type: "fill-task", level: "warn" });
    expect(payloadOf(afterCancel[5]!)).toEqual({
      phase: "end",
      status: "interrupted",
      errorMessage: null,
      endedAt: NOW,
      durationMs: 0,
    });

    // 放行块 2：批 2 以 interrupted 收尾（warn），楼层不标记（重试语义）
    streamFn.gate.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await harness.tasks.find(view.runId)).toMatchObject({ status: "interrupted" });
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
    const final = lifecycleRows(await logRowsByKey(harness, view.runId));
    expect(final.map((row) => [row.type, row.level])).toEqual([
      ["fill-task", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-run", "warn"],
      ["fill-task", "warn"],
    ]);
    expect(payloadOf(final[4]!)).toEqual({
      phase: "end",
      batch: 2,
      block: { from: 2, to: 3 },
      status: "interrupted",
      errorMessage: null,
      endedAt: NOW,
      durationMs: 0,
    });
  });

  it("初始化填表：任务与批次数命周期行省略楼层区间（block/range）", async () => {
    const harness = await createHarness({ streamFn: scriptedFillAgent() });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: "爱丽丝是雨城咖啡店店员",
    });
    await waitForTerminal(harness, view.runId);
    await waitForTaskEndRow(harness, view.runId);

    const rows = lifecycleRows(await logRowsByKey(harness, view.runId));
    expect(rows.map((row) => [row.type, row.level])).toEqual([
      ["fill-task", "info"],
      ["fill-run", "info"],
      ["fill-run", "info"],
      ["fill-task", "info"],
    ]);
    expect(payloadOf(rows[0]!)).toEqual({
      phase: "start",
      kind: "init",
      batchSize: 1,
      startedAt: NOW,
    });
    expect(payloadOf(rows[1]!)).toEqual({ phase: "start", batch: 1, startedAt: NOW });
    expect(payloadOf(rows[2]!)).toEqual({
      phase: "end",
      batch: 1,
      status: "succeeded",
      errorMessage: null,
      endedAt: NOW,
      durationMs: 0,
    });
    expect(payloadOf(rows[3]!)).toEqual({
      phase: "end",
      status: "succeeded",
      errorMessage: null,
      endedAt: NOW,
      durationMs: 0,
    });
    expect(rows.every((row) => !("block" in payloadOf(row)))).toBe(true);
  });
  it("启动标记：被中断的任务写入 interrupted 结束行（warn），进行中批只留开始行", async () => {
    const harness = await createHarness({ streamFn: hangingStreamFn() });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 5 });
    // 等块 1 上下文行落库（Agent 挂起：任务开始 + 批开始 + 上下文行已写，无轮次、无批结束行）
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (await harness.logs.byKey(view.runId, 100)).length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await harness.logs.byKey(view.runId, 100)).length).toBe(3);

    await harness.service.markInterruptedOnStartup(harness.spaceId);

    const rows = await logRowsByKey(harness, view.runId);
    expect(rows.map((row) => [row.type, row.level])).toEqual([
      ["fill-task", "info"],
      ["fill-run", "info"],
      ["fill-agent", "info"],
      ["fill-task", "warn"],
    ]);
    expect(payloadOf(rows[3]!)).toEqual({
      phase: "end",
      status: "interrupted",
      errorMessage: null,
      endedAt: NOW,
      durationMs: 0,
    });
  });

  it("批/结束行写入失败：只记警告，任务正常完成（best-effort）", async () => {
    const logError = vi.fn();
    let appends = 0;
    const harness = await createHarness({
      streamFn: emptyProposalAgent(),
      logError,
      logs: {
        append: async () => {
          appends += 1;
          if (appends > 1) {
            throw new Error("日志库写入失败");
          }
        },
        recent: async () => [],
        byKey: async () => [],
        clearAll: async () => undefined,
      },
    });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 5,
      blockSize: 2,
    });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("succeeded");
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "processed",
      "processed",
      "processed",
      "processed",
    ]);
    // 首行（任务开始）成功；批起止与任务结束行失败只记警告（断言带 runId 前缀，
    // 与批次消息区分：任务行失败消息 = 「填表任务 <runId> 结束日志写入失败」）
    const warned = logError.mock.calls.map(([message]) => String(message));
    expect(
      warned.some((message) => message.includes(`填表任务 ${view.runId} 批次 1 开始日志写入失败`)),
    ).toBe(true);
    expect(
      warned.some((message) => message.includes(`填表任务 ${view.runId} 批次 3 结束日志写入失败`)),
    ).toBe(true);
    expect(
      warned.some((message) => message.includes(`填表任务 ${view.runId} 结束日志写入失败`)),
    ).toBe(true);
    expect(
      warned.some((message) => message.includes(`填表任务 ${view.runId} 开始日志写入失败`)),
    ).toBe(false);
  });

  it("进入保存阶段后拒绝取消，保持提交结果并正常完成任务", async () => {
    let cancelError: unknown;
    const harness: Harness = await createHarness({
      onSave: async () => {
        const active = await harness.tasks.findActive(harness.spaceId);
        try {
          await harness.service.cancel(harness.spaceId, active!.runId);
        } catch (error) {
          cancelError = error;
        }
      },
    });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    expect((await waitForTerminal(harness, view.runId)).status).toBe("succeeded");
    expect(cancelError).toBeInstanceOf(FillTaskStateError);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.records.length).toBe(1);
  });

  it("宿主保存失败独立于任务完成，记忆与楼层已共同提交", async () => {
    const harness = await createHarness({ saveError: true });
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    expect(await waitForTerminal(harness, view.runId)).toEqual({
      status: "succeeded",
      errorMessage: null,
    });
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.records.length).toBe(1);
    expect(await harness.ledger.processedCount(harness.spaceId, 0, 1)).toBe(2);
    expect(harness.persistence.getStatus("character:story").kind).toBe("failed");
  });

  it("提交前原文变化仍按已读楼层提交", async () => {
    let changed = false;
    const source: FillTaskSource = {
      chatId: () => "story",
      chatMessageCount: () => CHAT_LENGTH,
      messagesInRange: (from, to) =>
        defaultMessagesInRange(from, to).map((message) =>
          changed ? { ...message, content: "编辑后的内容" } : message,
        ),
    };
    const respond = scriptedFillAgent().respond;
    const streamFn = scriptedStreamFn((context) => {
      const result = respond(context);

      changed = true;

      return result;
    });
    const harness = await createHarness({ source, streamFn });
    await harness.ledger.markProcessed(harness.spaceId, [0]);
    const view = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
    expect((await waitForTerminal(harness, view.runId)).status).toBe("succeeded");
    expect(changed).toBe(true);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.records.length).toBe(1);
    expect(await harness.ledger.processedCount(harness.spaceId, 0, 1)).toBe(2);
  });

  it("任务内创建返回真实ID，成功批次发布快照，后续批次可读，当前批修改保持隔离", async () => {
    let block = 0;
    let id = "";
    const observed: number[] = [];
    const streamFn = gatedStreamFn((context) => {
      const last = lastToolResult(context);
      if (!last) {
        block++;
        return assistantMessage(
          [
            ...readBlock(context),
            toolCallMessage("query", QUERY_RECORDS_TOOL_NAME, { table: "characters" }),
          ],
          "toolUse",
        );
      }
      if (last.toolName === QUERY_RECORDS_TOOL_NAME) {
        const data = JSON.parse(textOf(last)) as { records: { id: string; revisionId: string }[] };
        observed.push(data.records.length);
        return assistantMessage(
          [
            toolCallMessage(
              "change",
              MUTATE_TOOL_NAME,
              block === 1
                ? { op: "create", table: "characters", patch: { name: "林" } }
                : {
                    op: "update",
                    table: "characters",
                    recordId: data.records[0]!.id,
                    expectedRevisionId: data.records[0]!.revisionId,
                    patch: { name: "林更新" },
                  },
            ),
          ],
          "toolUse",
        );
      }
      if (last.toolName === MUTATE_TOOL_NAME) {
        const data = JSON.parse(textOf(last)) as { recordId: string };
        if (block === 1) {
          id = data.recordId;
        } else {
          expect(data.recordId).toBe(id);
        }
        return assistantMessage(
          [toolCallMessage("finish", SUBMIT_PROPOSAL_TOOL_NAME, {})],
          "toolUse",
        );
      }
      return assistantMessage([textMessage("完成")], "stop");
    }, 5);
    const harness = await createHarness({ streamFn });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
      blockSize: 1,
    });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(5));
    expect(id).toBe("record-1");
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.records.length).toBe(1);
    expect(await harness.ledger.processedCount(harness.spaceId, 0, 1)).toBe(1);
    streamFn.gate.open();
    expect((await waitForTerminal(harness, view.runId)).status).toBe("succeeded");
    expect(observed).toEqual([0, 1]);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.records.length).toBe(1);
  });
});

describe("FillTaskService 填表 Agent 决策行（ADR 0016「上下文 + 轮次」）", () => {
  /** 预设：system 进系统提示词，user/assistant 进请求前缀（上下文行可见）。 */
  const PRESET = testPreset([
    { role: "system", content: "你是{{char}}的填表助手" },
    { role: "user", content: "请按提示填写" },
    { role: "assistant", content: "明白" },
  ]);

  /** Agent 行（按时间序过滤 fill-agent；含每批上下文行与逐轮 turn 行）。 */
  async function agentRows(harness: Harness, runId: string) {
    return (await logRowsByKey(harness, runId)).filter((row) => row.type === "fill-agent");
  }

  /** 上下文行（每批首条，kind: context）。 */
  function contextRows(rows: readonly LogEntry[]) {
    return rows.filter((row) => payloadOf(row).kind === "context");
  }

  /** turn 行（kind: turn；上下文行与之互斥）。 */
  function turnRows(rows: readonly LogEntry[]) {
    return rows.filter((row) => payloadOf(row).kind === "turn");
  }

  it("成功任务：每批一条上下文行（系统提示词/预设/本批消息分列），逐轮 turn 行含思考/输出/用量与工具调用结果", async () => {
    const streamFn = scriptedStreamFn((context) => {
      if (!lastToolResult(context)) {
        const message = assistantMessage(
          [
            ...readBlock(context),
            thinkingMessage("先查一遍角色表"),
            textMessage("先确认现有角色"),
            toolCallMessage("call-1", QUERY_RECORDS_TOOL_NAME, { table: "characters" }),
          ],
          "toolUse",
        );
        return {
          ...message,
          usage: { ...message.usage, input: 1234, output: 567, totalTokens: 1801 },
        };
      }
      return assistantMessage([textMessage("无需变更")], "stop");
    });
    const harness = await createHarness({
      streamFn,
      createPromptContext: async () => ({ preset: PRESET, snapshot: snapshot() }),
    });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
    });
    await waitForTerminal(harness, view.runId);
    await waitForTaskEndRow(harness, view.runId);

    // 两块各（上下文 + 2 轮）：上下文行在批开始行之后、turn 行在前（边跑边写的时间序）
    const allRows = await logRowsByKey(harness, view.runId);
    expect(allRows.map((row) => row.type)).toEqual([
      "fill-task",
      "fill-run",
      "fill-agent",
      "fill-agent",
      "fill-agent",
      "fill-run",
      "fill-run",
      "fill-agent",
      "fill-agent",
      "fill-agent",
      "fill-run",
      "fill-task",
    ]);

    const rows = await agentRows(harness, view.runId);
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => row.level === "info")).toBe(true);
    const contexts = contextRows(rows).map(payloadOf);
    const turns = turnRows(rows).map(payloadOf);

    // 上下文行：systemPrompt 快照 + 预设消息与批消息分列（预设 user/assistant，批消息单独）
    for (const [payload, batch, block, inputText] of [
      [contexts[0]!, 1, { from: 0, to: 1 }, "第 0 到 1 楼"],
      [contexts[1]!, 2, { from: 2, to: 3 }, "第 2 到 3 楼"],
    ] as const) {
      expect(payload).toMatchObject({ batch, block, kind: "context" });
      expect(payload.systemPrompt).toBe("你是爱丽丝的填表助手");
      expect(
        (payload.preset as readonly { role: string; text: string }[]).map((m) => [m.role, m.text]),
      ).toEqual([
        ["user", "请按提示填写"],
        ["assistant", "明白"],
      ]);
      expect(
        (payload.input as readonly { role: string; text: string }[]).map((m) => m.text).join(),
      ).toContain(inputText);
    }

    // turn 行：输出侧与工具结果同轮
    expect(turns[0]).toMatchObject({ batch: 1, round: 1 });
    expect(turns[0]!.thinking).toBe("先查一遍角色表");
    expect(turns[0]!.output).toBe("先确认现有角色");
    expect(turns[0]).toMatchObject({
      stopReason: "toolUse",
      usage: { input: 1234, output: 567, totalTokens: 1801 },
    });
    const tools = turns[0]!.tools as readonly {
      readonly id: string;
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly result?: unknown;
      readonly isError?: boolean;
    }[];
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ name: "read_floors", isError: false });
    expect(tools[1]).toMatchObject({
      id: "call-1",
      name: QUERY_RECORDS_TOOL_NAME,
      args: { table: "characters" },
      isError: false,
    });
    expect(typeof tools[0]!.result).toBe("string");
    expect(turns[1]).toMatchObject({ batch: 1, round: 2, stopReason: "stop", tools: [] });
    expect(turns[1]!.output).toBe("无需变更");
  });

  it("等待手动重试：失败轮记为 error 级，取消后已发生的轮次行均保留", async () => {
    // 块 1 两轮成功（info）；块 2 首轮即失败（error 级 turn 行）
    const calls = { n: 0 };
    const streamFn = scriptedStreamFn((context) => {
      calls.n += 1;
      if (calls.n >= 3) {
        return assistantMessage([textMessage("模型炸了")], "error", "模型炸了");
      }
      if (!lastToolResult(context)) {
        return assistantMessage(
          [
            ...readBlock(context),
            toolCallMessage("call-1", QUERY_RECORDS_TOOL_NAME, { table: "characters" }),
          ],
          "toolUse",
        );
      }
      return assistantMessage([textMessage("无需变更")], "stop");
    });
    const harness = await createHarness({ streamFn });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
    });
    await vi.waitFor(() =>
      expect(harness.service.retryStates.get(view.runId)).toMatchObject({
        mode: "manual",
        errorMessage: "模型炸了",
      }),
    );
    await harness.service.cancel(harness.spaceId, view.runId);
    await waitForTaskEndRow(harness, view.runId);

    const rows = await agentRows(harness, view.runId);
    const turnEntries = turnRows(rows);
    const turns = turnEntries.map(payloadOf);
    expect(
      turnEntries.map((row, index) => [row.level, turns[index]!.round, turns[index]!.batch]),
    ).toEqual([
      ["info", 1, 1],
      ["info", 2, 1],
      ["error", 1, 2],
    ]);
    expect(turns[2]).toMatchObject({ stopReason: "error", errorMessage: "模型炸了", tools: [] });
    // 已发生（成功块）的轮次行不受后续失败影响，仍在库里
    expect(turns[1]!.stopReason).toBe("stop");
  });

  it("中断任务：已发生的上下文行与轮次行落库，进行中批以 interrupted 收尾", async () => {
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 2);
    const harness = await createHarness({ streamFn });
    const view = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
    });
    // 等块 2 首轮被门控挂起：块 1 上下文 + 1 轮已落库，块 2 上下文已写、轮次未产生
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && streamFn.calls.count < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await agentRows(harness, view.runId)).toHaveLength(3);

    await harness.service.cancel(harness.spaceId, view.runId);
    // 取消后放行块 2：进行中轮次照常落库（任务已中断，行仍完整），随后循环收尾
    streamFn.gate.open();
    const released = Date.now() + 5_000;
    while (Date.now() < released && (await agentRows(harness, view.runId)).length < 4) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const rows = await agentRows(harness, view.runId);
    expect(contextRows(rows)).toHaveLength(2);
    const turns = turnRows(rows);
    expect(turns.map((row) => row.level)).toEqual(["info", "error"]);
    expect(turns.map((row) => payloadOf(row).round)).toEqual([1, 1]);
    expect(turns.map((row) => payloadOf(row).batch)).toEqual([1, 2]);
  });

  it("初始化填表：上下文行省略楼层区间（block）且无预设，turn 行 round 从 1 递增", async () => {
    const harness = await createHarness({ streamFn: scriptedFillAgent() });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: "爱丽丝是雨城咖啡店店员",
    });
    await waitForTerminal(harness, view.runId);
    await waitForTaskEndRow(harness, view.runId);

    const rows = await agentRows(harness, view.runId);
    const contexts = contextRows(rows).map(payloadOf);
    const turns = turnRows(rows).map(payloadOf);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({ batch: 1, kind: "context" });
    expect(contexts[0]).not.toHaveProperty("block");
    expect(typeof contexts[0]!.systemPrompt).toBe("string");
    expect(contexts[0]!.systemPrompt).not.toBe("");
    expect(contexts[0]!.preset).toEqual([]);
    expect((contexts[0]!.input as readonly { role: string; text: string }[])[0]!.text).toContain(
      "爱丽丝是雨城咖啡店店员",
    );

    expect(turns.map((payload) => payload.round)).toEqual([1]);
    expect(turns.every((payload) => payload.batch === 1)).toBe(true);
    expect(turns.every((payload) => !("block" in payload))).toBe(true);
  });
});
describe("FillTaskService（初始化填表，spec init-fill）", () => {
  const INIT_TEXT = "爱丽丝是雨城咖啡店店员，今天第一次见到客人小明";

  it("端到端：submitInit 创建 init 任务，单块 Agent 跑完，记录与 snapshot 证据落库，无台账行，任务 succeeded", async () => {
    const streamFn = scriptedFillAgent();
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;

    const view = await service.submitInit({ memorySpaceId: spaceId, text: INIT_TEXT });
    expect(view).toMatchObject({
      status: "queued",
      kind: "init",
      initText: INIT_TEXT,
      from: 0,
      to: 0,
      blockSize: 1,
      processedCount: 0,
      totalCount: 1,
    });

    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal).toEqual({ status: "succeeded", errorMessage: null });

    // 记录落库（修订来源 agent）；证据 = 单条 snapshot（source_type init、source_id runId、内容原文）
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    const records = await harness.services.recordRepository.list(spaceId, characters.id);
    expect(records).toHaveLength(1);
    expect(records[0]!.revisionSource).toBe("agent");
    const evidenceRows = (await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence;
    expect(evidenceRows).toHaveLength(1);
    expect(evidenceRows[0]).toMatchObject({
      storage_mode: "snapshot",
      source_type: "init",
      source_id: view.runId,
      content: INIT_TEXT,
    });
    // 无台账行（init 任务不读写楼层台账）
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
    // 同一轮内完成提交，不再额外请求收尾正文。
    expect(streamFn.calls.count).toBe(1);
  });

  it("重复 submitInit：每次生成独立 snapshot 证据（source_id = runId 不同）", async () => {
    const harness = await createHarness({ streamFn: scriptedFillAgent() });
    const { service, spaceId } = harness;

    const first = await service.submitInit({ memorySpaceId: spaceId, text: "第一版设定" });
    await waitForTerminal(harness, first.runId);
    const second = await service.submitInit({ memorySpaceId: spaceId, text: "第二版设定" });
    await waitForTerminal(harness, second.runId);

    const evidenceRows = (await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence;
    expect(evidenceRows).toHaveLength(2);
    expect(
      evidenceRows.map((row) => [
        row.source_type,
        row.source_id,
        row.storage_mode,
        row.storage_mode === "snapshot" ? row.content : undefined,
      ]),
    ).toEqual([
      ["init", first.runId, "snapshot", "第一版设定"],
      ["init", second.runId, "snapshot", "第二版设定"],
    ]);
  });

  it("初始化文本不套清洗规则：喂给 Agent 的文本与证据都保留原文", async () => {
    const prompts: string[] = [];
    // 捕获提示词的同时提交提案（空提案不落证据，无法验证证据原文）
    const streamFn = scriptedStreamFn((context) => {
      for (const message of context.messages) {
        if (message.role !== "user") {
          continue;
        }
        for (const part of message.content) {
          if (typeof part === "string") {
            prompts.push(part);
          } else if (part.type === "text") {
            prompts.push(part.text);
          }
        }
      }
      if (!lastToolResult(context)) {
        return assistantMessage(
          [
            ...readBlock(context),
            toolCallMessage("call-1", MUTATE_TOOL_NAME, {
              op: "create",
              table: "characters",
              patch: { name: "云烬" },
            }),
            toolCallMessage("call-3", SUBMIT_PROPOSAL_TOOL_NAME, {}),
          ],
          "toolUse",
        );
      }
      return assistantMessage([textMessage("已提交")], "stop");
    });
    const harness = await createHarness({
      streamFn,
      readCleaningRule: () => ({
        id: "c1",
        name: "去标记",
        keepTags: [],
        excludeTags: [{ pre: "**", post: "**" }],
        enabled: true,
      }),
    });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: "设定 **带标记** 原文",
    });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("succeeded");

    const prompt = prompts.join("\n");
    expect(prompt).toContain("设定 **带标记** 原文");
    expect(prompt).not.toContain("设定  原文");
    // 证据存原文
    const evidenceRows = (await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence;
    expect(evidenceRows[0]).toMatchObject({ content: "设定 **带标记** 原文" });
  });

  it("{{msg}} 引用：初始化文本经占位符展开（合成消息格式），本轮无自动追加", async () => {
    let seenMessages: readonly { readonly role: string; readonly text: string }[] = [];
    const stream = scriptedStreamFn((context) => {
      if (!lastToolResult(context)) {
        seenMessages = context.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, text: textOf(m) }));
      }
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      createPromptContext: async () => ({
        preset: testPreset([
          { role: "system", content: "你是记忆助手。" },
          { role: "user", content: "请根据以下设定初始化表格：\n{{msg}}" },
        ]),
        snapshot: snapshot(),
      }),
    });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: INIT_TEXT,
    });
    await waitForTerminal(harness, view.runId);

    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]!.role).toBe("user");
    expect(seenMessages[0]!.text).toContain("请根据以下设定初始化表格：");
    expect(seenMessages[0]!.text).toContain(INIT_TEXT);
    // 合成消息格式 = composeBlockMessagesText(0, 0, [楼层 0 合成消息])
    expect(seenMessages[0]!.text).toContain("[0]");
  });

  it("{{msg}} 未引用：块提示词自动追加（含初始化文本），与楼层任务旧行为一致", async () => {
    let seenMessages: readonly { readonly role: string; readonly text: string }[] = [];
    const stream = scriptedStreamFn((context) => {
      if (!lastToolResult(context)) {
        seenMessages = context.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, text: textOf(m) }));
      }
      return readThenStop(context);
    });
    const harness = await createHarness({
      streamFn: stream,
      createPromptContext: async () => ({
        preset: testPreset([{ role: "system", content: "你是记忆助手。" }]),
        snapshot: snapshot(),
      }),
    });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: INIT_TEXT,
    });
    await waitForTerminal(harness, view.runId);

    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]!.text).toContain("以下是需要处理的对话消息（消息 0 到 0，共 1 条）");
    expect(seenMessages[0]!.text).toContain(INIT_TEXT);
    expect(seenMessages[0]!.text).toContain("请依据这些消息更新记忆表格");
  });

  it("{{worldbook}} 扫描输入 = 初始化文本", async () => {
    let seenStoryText: string | undefined;
    const harness = await createHarness({
      streamFn: emptyProposalAgent(),
      createPromptContext: async (storyText) => {
        seenStoryText = storyText;
        return {
          preset: testPreset([{ role: "system", content: "参考：\n{{worldbook}}" }]),
          snapshot: snapshot({ worldbookText: storyText }),
        };
      },
    });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: INIT_TEXT,
    });
    await waitForTerminal(harness, view.runId);
    expect(seenStoryText).toBe(INIT_TEXT);
  });

  it("空文本允许：空白初始化文本也提交并成功（Agent 空提案）", async () => {
    const harness = await createHarness({ streamFn: emptyProposalAgent() });
    const view = await harness.service.submitInit({ memorySpaceId: harness.spaceId, text: "   " });
    const terminal = await waitForTerminal(harness, view.runId);
    expect(terminal.status).toBe("succeeded");
    // 空提案不落数据（与楼层空提案语义一致：证据随批次提交保存）
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence).toHaveLength(
      0,
    );
  });

  it("初始化与楼层任务共用队列，按提交顺序逐项运行", async () => {
    const streamFn = gatedStreamFn(emptyProposalAgent().respond, 1);
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;
    const init = await service.submitInit({ memorySpaceId: spaceId, text: INIT_TEXT });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(1));
    const floor = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
    const last = await service.submitInit({ memorySpaceId: spaceId, text: "后续设定" });
    expect((await service.pendingTasks(spaceId)).map((task) => task.runId)).toEqual([
      init.runId,
      floor.runId,
      last.runId,
    ]);
    expect(streamFn.calls.count).toBe(1);
    streamFn.gate.open();
    expect((await waitForTerminal(harness, last.runId)).status).toBe("succeeded");
    expect(await harness.tasks.find(floor.runId)).toMatchObject({ status: "succeeded" });
  });

  it("失败任务重试：init 任务复用原文本重跑为新任务（kind=init），旧任务保持 failed", async () => {
    const harness = await createHarness({ streamFn: scriptedStreamFn(unconfirmedBatch()) });
    const { service, spaceId } = harness;

    const first = await service.submitInit({ memorySpaceId: spaceId, text: INIT_TEXT });
    const failed = await waitForTerminal(harness, first.runId);
    expect(failed.status).toBe("failed");

    const retried = await service.retry(spaceId, first.runId);
    expect(retried).toMatchObject({
      status: "queued",
      kind: "init",
      initText: INIT_TEXT,
      totalCount: 1,
    });
    const terminal = await waitForTerminal(harness, retried.runId);
    expect(terminal.status).toBe("succeeded");
  });

  it("用户取消：init 任务立即 interrupted，未提交提案丢弃、无数据落库", async () => {
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 1);
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;

    const view = await service.submitInit({ memorySpaceId: spaceId, text: INIT_TEXT });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && streamFn.calls.count < 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(streamFn.calls.count).toBe(1);

    await service.cancel(spaceId, view.runId);
    expect(await harness.tasks.find(view.runId)).toMatchObject({ status: "interrupted" });

    // 放行 Agent：提交前安全点检测到中断，提案丢弃、证据不落库
    streamFn.gate.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await harness.tasks.find(view.runId)).toMatchObject({ status: "interrupted" });
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.evidence).toHaveLength(
      0,
    );
    const characters = (await harness.services.tableRepository.findByKey(
      spaceId,
      "characters" as never,
    ))!;
    expect(await harness.services.recordRepository.list(spaceId, characters.id)).toHaveLength(0);
  });

  it("初始化连接配置缺失也保留失败任务并暂停队列", async () => {
    const harness = await createHarness({ createLlmThrows: true });
    const view = await harness.service.submitInit({
      memorySpaceId: harness.spaceId,
      text: INIT_TEXT,
    });
    expect((await waitForTerminal(harness, view.runId)).status).toBe("failed");
    expect((await harness.service.pendingTasks(harness.spaceId))[0]).toMatchObject({
      blocksQueue: true,
    });
  });

  it("标记 processed：范围内楼层写入 processed 状态", async () => {
    const harness = await createHarness();
    await harness.service.markFloorStatuses(harness.spaceId, 0, 2, "processed");
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
    ]);
  });

  it("标记 error：范围内楼层写入 error 状态", async () => {
    const harness = await createHarness();
    await harness.service.markFloorStatuses(harness.spaceId, 1, 3, "error");
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "error",
      "error",
      "error",
      "untracked",
      "untracked",
    ]);
  });

  it("标记 untracked：删除范围内台账行（目标 untracked 语义）", async () => {
    const harness = await createHarness();
    await harness.service.markFloorStatuses(harness.spaceId, 0, 2, "processed");
    await harness.service.markFloorStatuses(harness.spaceId, 1, 2, "untracked");
    expect(await floorStatuses(harness)).toEqual([
      "processed",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
      "untracked",
    ]);
  });

  it("运行中任务守卫：有活动任务时拒绝操作（FillTaskConflictError）", async () => {
    const harness = await createHarness({ streamFn: hangingStreamFn() });
    const task = await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 5 });
    await vi.waitFor(async () =>
      expect((await harness.tasks.find(task.runId))!.status).toBe("running"),
    );
    await expect(
      harness.service.markFloorStatuses(harness.spaceId, 0, 2, "processed"),
    ).rejects.toThrow(FillTaskConflictError);
  });

  it("范围校验：非法楼层区间拒绝操作（FillTaskRangeError）", async () => {
    const harness = await createHarness();
    await expect(
      harness.service.markFloorStatuses(harness.spaceId, 5, 2, "processed"),
    ).rejects.toThrow(FillTaskRangeError);
    await expect(
      harness.service.markFloorStatuses(harness.spaceId, -1, 2, "processed"),
    ).rejects.toThrow(FillTaskRangeError);
    await expect(
      harness.service.markFloorStatuses(harness.spaceId, 0, 10, "processed"),
    ).rejects.toThrow(FillTaskRangeError);
  });

  it("覆盖语义：error 楼层可被 processed 覆盖，反之亦然", async () => {
    const harness = await createHarness();
    await harness.service.markFloorStatuses(harness.spaceId, 0, 2, "error");
    await harness.service.markFloorStatuses(harness.spaceId, 1, 2, "processed");
    expect(await floorStatuses(harness)).toEqual([
      "error",
      "processed",
      "processed",
      "untracked",
      "untracked",
      "untracked",
    ]);
  });

  it("单楼层操作（from === to）", async () => {
    const harness = await createHarness();
    await harness.service.markFloorStatuses(harness.spaceId, 3, 3, "processed");
    expect(await floorStatuses(harness)).toEqual([
      "untracked",
      "untracked",
      "untracked",
      "processed",
      "untracked",
      "untracked",
    ]);
  });
});

describe("填表 API 请求重试", () => {
  it("等待期间自动模式关闭时中断，不发出下一次请求", async () => {
    let canContinue = true;
    const streamFn = failingAgent("500 Internal Server Error");
    const harness = await createHarness({ streamFn });
    const task = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 2, delaySeconds: 1, canContinue: () => canContinue },
    });
    await vi.waitFor(() => expect(harness.service.retryStates.has(task.runId)).toBe(true));
    canContinue = false;
    expect((await waitForTerminal(harness, task.runId)).status).toBe("interrupted");
    expect(streamFn.calls.count).toBe(1);
  });
  it("写入工具成功后下一轮 500：保留当前事务，重试成功只提交一条记录", async () => {
    let calls = 0;
    const contexts: Context["messages"][] = [];
    const streamFn = scriptedStreamFn((context) => {
      contexts.push(structuredClone(context.messages));
      calls++;
      if (calls === 1) {
        return assistantMessage(
          [
            ...readBlock(context),
            toolCallMessage("create", MUTATE_TOOL_NAME, {
              op: "create",
              table: "characters",
              patch: { name: "云烬" },
            }),
          ],
          "toolUse",
        );
      }
      if (calls === 2) {
        return assistantMessage(
          [textMessage("半截"), toolCallMessage("broken", MUTATE_TOOL_NAME, {})],
          "error",
          "500 Internal Server Error",
        );
      }
      if (calls === 3) {
        return assistantMessage(
          [toolCallMessage("submit", SUBMIT_PROPOSAL_TOOL_NAME, {})],
          "toolUse",
        );
      }
      return assistantMessage([textMessage("完成")], "stop");
    });
    const harness = await createHarness({ streamFn });
    const task = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 1, delaySeconds: 1, canContinue: () => true },
    });
    expect((await waitForTerminal(harness, task.runId)).status).toBe("succeeded");
    expect(calls).toBe(3);
    expect(contexts[2]).toEqual(contexts[1]);
    expect((await harness.services.memoryStore.snapshot(harness.spaceId))!.records.length).toBe(1);
    const logs = await harness.logs.byKey(task.runId, 100);
    expect(
      logs.filter((log) => log.type === "fill-agent" && JSON.parse(log.text).kind === "context"),
    ).toHaveLength(1);
    expect(await harness.ledger.processedCount(harness.spaceId, 0, 1)).toBe(2);
  });

  it.each(["手动", "初始化"])("%s 填表默认重试，失败轮保留日志且仅创建一次批事务", async (kind) => {
    let calls = 0;
    const streamFn = scriptedStreamFn((context) => {
      calls++;
      return calls === 1
        ? assistantMessage([textMessage("半截输出")], "error", "500 Internal Server Error")
        : readThenStop(context);
    });
    const harness = await createHarness({ streamFn });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const task =
        kind === "初始化"
          ? await harness.service.submitInit({ memorySpaceId: harness.spaceId, text: "初始化文本" })
          : await harness.service.submit({ memorySpaceId: harness.spaceId, from: 0, to: 1 });
      await vi.waitFor(() => expect(harness.service.retryStates.has(task.runId)).toBe(true));
      const active = await harness.service.activeTask(harness.spaceId);
      expect(active?.automatic).toBeUndefined();
      expect(active?.retryState).toMatchObject({
        attempt: 1,
        maxAttempts: 2,
        errorMessage: "500 Internal Server Error",
      });
      await vi.advanceTimersByTimeAsync(10000);
      await vi.waitFor(async () =>
        expect((await harness.tasks.find(task.runId))?.status).toBe("succeeded"),
      );
      expect(calls).toBe(kind === "初始化" ? 2 : 3);
      const logs = await harness.logs.byKey(task.runId, 100);
      expect(
        logs.filter((log) => log.type === "fill-agent" && JSON.parse(log.text).kind === "turn"),
      ).toHaveLength(calls);
      expect(
        logs.filter((log) => log.type === "fill-agent" && JSON.parse(log.text).kind === "context"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("切换对话中断原因随任务保存，重复中断返回实际终态", async () => {
    const streamFn = failingAgent("500 Internal Server Error");
    const harness = await createHarness({ streamFn });
    const task = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 2, delaySeconds: 10, canContinue: () => true },
    });
    await vi.waitFor(() => expect(harness.service.retryStates.has(task.runId)).toBe(true));
    await harness.service.cancel(harness.spaceId, task.runId, "chat-changed");
    expect(await harness.tasks.find(task.runId)).toMatchObject({
      status: "interrupted",
      interruptionReason: "chat-changed",
    });
    expect(await harness.service.cancel(harness.spaceId, task.runId, "chat-changed")).toMatchObject(
      { status: "interrupted", interruptionReason: "chat-changed" },
    );
    await vi.waitFor(() => expect(harness.service.retryStates.size).toBe(0));
    expect(streamFn.calls.count).toBe(1);
  });

  it("耗尽配置次数后保留事务，手动恢复重置本轮预算，重复失败仍可取消", async () => {
    const streamFn = failingAgent("500 Internal Server Error");
    const harness = await createHarness({ streamFn });
    const onFailure = vi.fn();
    const task = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 1, delaySeconds: 0, canContinue: () => true, onFailure },
    });
    const wait = () =>
      vi.waitFor(() => expect(harness.service.retryStates.get(task.runId)?.mode).toBe("manual"));
    await wait();
    expect(streamFn.calls.count).toBe(2);
    expect(await harness.service.activeTask(harness.spaceId)).toMatchObject({
      status: "running",
      phase: "running",
      retryState: { mode: "manual", from: 0, to: 1, errorMessage: "500 Internal Server Error" },
    });
    await harness.service.retryCurrentRequest(harness.spaceId, task.runId);
    await wait();
    expect(streamFn.calls.count).toBe(4);
    expect(onFailure).not.toHaveBeenCalled();
    await harness.service.cancel(harness.spaceId, task.runId);
    expect((await harness.tasks.find(task.runId))?.status).toBe("interrupted");
    expect(harness.service.retryStates.size).toBe(0);
    expect(await harness.ledger.statuses(harness.spaceId, 0, 1)).toEqual([
      { floor: 0, status: "untracked" },
      { floor: 1, status: "untracked" },
    ]);
  });

  it("手动重试读取新连接，保留暂存写入与上下文，拦截重复点击，后续批次继续用新连接", async () => {
    const streamFn = scriptedStreamFn((context) =>
      !lastToolResult(context)
        ? assistantMessage(
            [
              ...readBlock(context),
              toolCallMessage("create", MUTATE_TOOL_NAME, {
                op: "create",
                table: "characters",
                patch: { name: "云烬" },
              }),
            ],
            "toolUse",
          )
        : assistantMessage([textMessage("未完成")], "error", "Monthly usage limit reached"),
    );
    const trace = new FillTaskTraceStore();
    const original = vi.fn(streamFn);
    const options = { streamFn: original, trace, createLlmThrows: false };
    const harness = await createHarness(options);
    const { service, spaceId } = harness;
    const { runId } = await service.submit({
      memorySpaceId: spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
    });
    await vi.waitFor(() => expect(service.retryStates.get(runId)?.mode).toBe("manual"));
    expect((await harness.services.memoryStore.snapshot(spaceId))!.records).toHaveLength(0);
    expect(
      (await harness.services.memoryStore.client.exportSpace(spaceId, "write")).records,
    ).toHaveLength(1);
    expect(trace.get(spaceId, runId)?.batches[0]?.turns).toHaveLength(2);
    expect(trace.get(spaceId, runId)?.batches[0]?.turns[0]?.segments[1]).toMatchObject({
      kind: "tool",
      name: MUTATE_TOOL_NAME,
      isError: false,
      running: false,
      result: { status: "applied", commitState: "staged", recordId: "record-1" },
    });
    options.createLlmThrows = true;
    await expect(service.retryCurrentRequest(spaceId, runId)).rejects.toThrow("配置可用源");
    expect(service.retryStates.get(runId)?.mode).toBe("manual");
    options.createLlmThrows = false;
    const replacement = scriptedStreamFn((context) =>
      lastToolResult(context)?.toolName === MUTATE_TOOL_NAME
        ? assistantMessage([toolCallMessage("commit", SUBMIT_PROPOSAL_TOOL_NAME, {})], "toolUse")
        : readThenStop(context),
    );
    options.streamFn = vi.fn(replacement);
    const attempts = await Promise.allSettled([
      service.retryCurrentRequest(spaceId, runId),
      service.retryCurrentRequest(spaceId, runId),
    ]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await waitForTerminal(harness, runId)).status).toBe("succeeded");
    expect(streamFn.calls.count).toBe(2);
    expect(replacement.calls.count).toBe(3);
    const calls = [...original.mock.calls, ...options.streamFn.mock.calls];
    expect(calls.map((call) => call[2]?.sessionId)).toEqual(Array(5).fill(runId));
    expect(replacement.contexts[0]?.messages).toEqual(streamFn.contexts[1]?.messages);
    expect((await harness.services.memoryStore.snapshot(spaceId))!.records).toHaveLength(1);
    expect(await harness.ledger.processedCount(spaceId, 0, 3)).toBe(4);
    await vi.waitFor(() => expect(trace.get(spaceId, runId)?.finishedAt).toBeDefined());
    expect(trace.get(spaceId, runId)?.batches).toHaveLength(2);
    expect(trace.get(spaceId, runId)?.batches[0]?.turns[2]).toMatchObject({ turn: 2, attempt: 2 });
    await expect(service.retryCurrentRequest(spaceId, runId)).rejects.toThrow(FillTaskStateError);
  });

  it("初始化等待时切换对话释放写权限，不再允许原地重试", async () => {
    const streamFn = failingAgent("模型额度不足（429 insufficient_quota）");
    const harness = await createHarness({ streamFn });
    const { service, spaceId } = harness;
    const { runId } = await service.submitInit({ memorySpaceId: spaceId, text: "人物" });
    await vi.waitFor(() => expect(service.retryStates.get(runId)?.mode).toBe("manual"));
    await service.interruptForChatChange();
    expect(await harness.tasks.find(runId)).toMatchObject({
      status: "interrupted",
      interruptionReason: "chat-changed",
    });
    expect(streamFn.calls.count).toBe(1);
    expect(() => harness.services.memoryStore.assertCanEdit(spaceId)).not.toThrow();
    expect(harness.service.retryStates.size).toBe(0);
    await expect(service.retryCurrentRequest(spaceId, runId)).rejects.toThrow(FillTaskStateError);
  });

  it("自动重试预算为零仍可手动重试，等待期间目标楼层消失时回滚，不发送过期请求", async () => {
    let removed = false;
    const streamFn = failingAgent("502 Bad Gateway");
    const harness = await createHarness({
      streamFn,
      source: {
        chatId: () => "story",
        chatMessageCount: () => 1,
        messagesInRange: () => (removed ? [] : [{ floor: 0, name: "甲", content: "原文" }]),
      },
    });
    const { service, spaceId } = harness;
    const { runId } = await service.submit({
      memorySpaceId: spaceId,
      from: 0,
      to: 0,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    await vi.waitFor(() => expect(service.retryStates.get(runId)?.mode).toBe("manual"));
    removed = true;
    await service.retryCurrentRequest(spaceId, runId);
    expect((await waitForTerminal(harness, runId)).errorMessage).toContain("目标楼层已缺失");
    expect(streamFn.calls.count).toBe(1);
  });

  it("每批独立重试且不重放成功批次", async () => {
    let calls = 0;
    const streamFn = scriptedStreamFn((context) => {
      calls += 1;
      return calls === 3 || calls === 6
        ? assistantMessage([textMessage("失败")], "error", "500 Internal Server Error")
        : readThenStop(context);
    });
    const harness = await createHarness({ streamFn });
    const task = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 5,
      blockSize: 2,
      automatic: { retries: 1, delaySeconds: 1, canContinue: () => true },
    });
    expect((await waitForTerminal(harness, task.runId, 10000)).status).toBe("succeeded");
    expect(calls).toBe(8);
    expect(await harness.ledger.processedCount(harness.spaceId, 0, 5)).toBe(6);
    expect(harness.service.retryStates.size).toBe(0);
  });

  it("取消等待立即停止倒计时，不继续尝试", async () => {
    const streamFn = failingAgent("500 Internal Server Error");
    const harness = await createHarness({ streamFn });
    const task = await harness.service.submit({
      memorySpaceId: harness.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 2, delaySeconds: 10, canContinue: () => true },
    });
    await vi.waitFor(() => expect(harness.service.retryStates.has(task.runId)).toBe(true));
    await harness.service.cancel(harness.spaceId, task.runId);
    await vi.waitFor(() => expect(harness.service.retryStates.has(task.runId)).toBe(false));
    expect((await harness.tasks.find(task.runId))?.status).toBe("interrupted");
    expect(streamFn.calls.count).toBe(1);
  });
});

describe("统一填表队列", () => {
  it("保存中切换对话：当前批保存完成后中断，不启动下一批", async () => {
    let finishSave!: () => void;
    const saving = new Promise<void>((done) => {
      finishSave = done;
    });
    const onSave = vi.fn(() => saving);
    const streamFn = emptyProposalAgent();
    const h = await createHarness({ streamFn, onSave });
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 3, blockSize: 2 });
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    let returned = false;
    const stopping = h.service.cancel(h.spaceId, task.runId, "chat-changed").then((view) => {
      expect(view).toMatchObject({ status: "running", phase: "saving" });
      returned = true;
    });
    try {
      await vi.waitFor(() => expect(returned).toBe(true));
    } finally {
      finishSave();
      await stopping;
    }
    expect(await waitForTerminal(h, task.runId)).toMatchObject({ status: "interrupted" });
    expect(await h.tasks.find(task.runId)).toMatchObject({
      interruptionReason: "chat-changed",
      blocksQueue: true,
    });
    expect(streamFn.calls.count).toBe(2);
    expect(await h.ledger.processedCount(h.spaceId, 0, 3)).toBe(2);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("自动、手动和初始化任务按实际提交顺序串行执行", async () => {
    const streamFn = gatedStreamFn(emptyProposalAgent().respond, 1);
    const h = await createHarness({ streamFn });
    const automatic = await h.service.submit({
      memorySpaceId: h.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(1));
    const manual = await h.service.submit({ memorySpaceId: h.spaceId, from: 2, to: 3 });
    const init = await h.service.submitInit({ memorySpaceId: h.spaceId, text: "初始化设定" });
    expect((await h.service.pendingTasks(h.spaceId)).map((task) => task.runId)).toEqual([
      automatic.runId,
      manual.runId,
      init.runId,
    ]);
    expect(streamFn.calls.count).toBe(1);
    streamFn.gate.open();
    expect((await waitForTerminal(h, init.runId)).status).toBe("succeeded");
    expect(streamFn.calls.count).toBe(5);
    expect((await h.tasks.find(manual.runId))!.status).toBe("succeeded");
  });

  it("等待手动重试时新增任务仍可入队，取消后按序继续", async () => {
    let fail = true;
    const streamFn = scriptedStreamFn((context) =>
      fail ? assistantMessage([textMessage("响应")], "error", "失败") : readThenStop(context),
    );
    const h = await createHarness({ streamFn });
    const first = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    await vi.waitFor(() => expect(h.service.retryStates.get(first.runId)?.mode).toBe("manual"));
    const later = await h.service.submit({ memorySpaceId: h.spaceId, from: 2, to: 3 });
    const init = await h.service.submitInit({ memorySpaceId: h.spaceId, text: "设定" });
    expect(
      (await h.service.pendingTasks(h.spaceId)).map((task) => [task.runId, task.status]),
    ).toEqual([
      [first.runId, "running"],
      [later.runId, "queued"],
      [init.runId, "queued"],
    ]);
    expect(streamFn.calls.count).toBe(1);
    fail = false;
    await h.service.cancel(h.spaceId, first.runId);
    expect((await waitForTerminal(h, init.runId)).status).toBe("succeeded");
    expect(await h.tasks.find(first.runId)).toMatchObject({
      status: "interrupted",
      blocksQueue: false,
    });
  });

  it("运行中取消后等待旧循环退出，再开始下一项", async () => {
    const streamFn = gatedStreamFn(emptyProposalAgent().respond, 1);
    const h = await createHarness({ streamFn });
    const first = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(1));
    const later = await h.service.submit({ memorySpaceId: h.spaceId, from: 2, to: 3 });
    await h.service.cancel(h.spaceId, first.runId);
    expect(streamFn.calls.count).toBe(1);
    expect(await h.tasks.find(first.runId)).toMatchObject({ status: "interrupted" });
    streamFn.gate.open();
    expect((await waitForTerminal(h, later.runId)).status).toBe("succeeded");
    expect(await h.ledger.processedCount(h.spaceId, 0, 1)).toBe(0);
  });

  it("页面重开保留等待项，运行项中断并阻塞，手动继续保留原位置", async () => {
    const h = await createHarness({ streamFn: emptyProposalAgent() });
    h.service.suspend();
    const first = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    const later = await h.service.submitInit({ memorySpaceId: h.spaceId, text: "后续设定" });
    await h.tasks.markRunning(first.runId);
    await h.service.markInterruptedOnStartup(h.spaceId);
    expect(await h.tasks.find(later.runId)).toMatchObject({ status: "queued" });
    expect(await h.tasks.find(first.runId)).toMatchObject({
      status: "interrupted",
      blocksQueue: true,
    });
    const retry = await h.service.retry(h.spaceId, first.runId);
    expect((await h.service.pendingTasks(h.spaceId)).map((task) => task.runId)).toEqual([
      retry.runId,
      later.runId,
    ]);
    h.service.kick(h.spaceId);
    expect((await waitForTerminal(h, later.runId)).status).toBe("succeeded");
  });

  it("空间清理原子取消运行项与等待项，取消后不再执行等待项", async () => {
    const streamFn = gatedStreamFn(emptyProposalAgent().respond, 1);
    const h = await createHarness({ streamFn });
    const first = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(1));
    const later = await h.service.submit({ memorySpaceId: h.spaceId, from: 2, to: 3 });
    await h.service.cancelAll(h.spaceId);
    expect(await h.service.pendingTasks(h.spaceId)).toEqual([]);
    streamFn.gate.open();
    await waitForTaskEndRow(h, first.runId);
    expect(await h.tasks.find(later.runId)).toMatchObject({ status: "interrupted" });
    expect(streamFn.calls.count).toBe(1);
  });
  it("自动任务中断后仅恢复未完成楼层，排在原有等待项之前", async () => {
    const streamFn = gatedStreamFn(scriptedFillAgent().respond, 2);
    const h = await createHarness({ streamFn });
    const first = await h.service.submit({
      memorySpaceId: h.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(2));
    const later = await h.service.submit({ memorySpaceId: h.spaceId, from: 4, to: 5 });
    h.service.suspend();
    await h.service.cancel(h.spaceId, first.runId, "chat-changed");
    const retried = await h.service.retry(h.spaceId, first.runId);
    expect(retried).toMatchObject({
      from: 2,
      to: 3,
      blockSize: 2,
      automatic: true,
      queuePosition: 1,
    });
    expect((await h.service.pendingTasks(h.spaceId)).map((task) => task.runId)).toEqual([
      retried.runId,
      later.runId,
    ]);
    streamFn.gate.open();
    h.service.kick(h.spaceId);
    expect((await waitForTerminal(h, later.runId)).status).toBe("succeeded");
    expect(await h.ledger.processedCount(h.spaceId, 0, 5)).toBe(6);
  });
});

describe("自动填表成功后续动作", () => {
  it("整次多批提交与台账更新成功后只调用一次，手动及初始化跳过", async () => {
    const onSave = vi.fn(async () => {});
    let completed:
      | { status: string; saves: number; processed: number; persistedStatus: string | undefined }
      | undefined;
    const onAutomaticSuccess = vi.fn(async (task: FillTask) => {
      completed = {
        status: task.status,
        saves: onSave.mock.calls.length,
        processed: await h.ledger.processedCount(h.spaceId, 0, 3),
        persistedStatus: (await h.tasks.find(task.runId))?.status,
      };
    });
    const h = await createHarness({ onSave, onAutomaticSuccess, streamFn: emptyProposalAgent() });
    const task = await h.service.submit({
      memorySpaceId: h.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    await waitForTerminal(h, task.runId);
    await vi.waitFor(() =>
      expect(completed).toEqual({
        status: "succeeded",
        saves: 2,
        processed: 4,
        persistedStatus: "succeeded",
      }),
    );
    const manual = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    const init = await h.service.submitInit({ memorySpaceId: h.spaceId, text: "设定" });
    await waitForTerminal(h, init.runId);
    expect(await h.tasks.find(manual.runId)).toMatchObject({ status: "succeeded" });
    expect(onAutomaticSuccess).toHaveBeenCalledTimes(1);
  });

  it("已提交自动任务按执行成功触发后续动作，保存失败不重放任务或后续动作", async () => {
    let fail = true;
    const onAutomaticSuccess = vi.fn(async () => {});
    const h = await createHarness({
      streamFn: emptyProposalAgent(),
      onAutomaticSuccess,
      onSave: async () => {
        if (fail) {
          throw new Error("保存失败");
        }
      },
    });
    const task = await h.service.submit({
      memorySpaceId: h.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    expect((await waitForTerminal(h, task.runId)).status).toBe("succeeded");
    await vi.waitFor(() => expect(onAutomaticSuccess).toHaveBeenCalledOnce());
    fail = false;
    await h.retrySave();
    expect(onAutomaticSuccess).toHaveBeenCalledOnce();
  });

  it("隐藏动作失败保留成功状态，后续队列继续执行", async () => {
    const error = new Error("隐藏失败");
    const onAutomaticSuccess = vi.fn(async () => {
      throw error;
    });
    const logError = vi.fn();
    const h = await createHarness({ streamFn: emptyProposalAgent(), onAutomaticSuccess, logError });
    const task = await h.service.submit({
      memorySpaceId: h.spaceId,
      from: 0,
      to: 1,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    const next = await h.service.submit({ memorySpaceId: h.spaceId, from: 2, to: 3 });
    expect((await waitForTerminal(h, next.runId)).status).toBe("succeeded");
    expect(await h.tasks.find(task.runId)).toMatchObject({
      status: "succeeded",
      errorMessage: null,
    });
    expect(onAutomaticSuccess).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("后续自动隐藏失败"), error);
  });

  it("取消运行中的自动任务不触发隐藏", async () => {
    const streamFn = gatedStreamFn(emptyProposalAgent().respond, 1);
    const onAutomaticSuccess = vi.fn(async () => {});
    const h = await createHarness({ streamFn, onAutomaticSuccess });
    const task = await h.service.submit({
      memorySpaceId: h.spaceId,
      from: 0,
      to: 3,
      blockSize: 2,
      automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
    });
    await vi.waitFor(() => expect(streamFn.calls.count).toBe(1));
    const cancelled = h.service.cancel(h.spaceId, task.runId);
    streamFn.gate.open();
    await cancelled;
    expect((await waitForTerminal(h, task.runId)).status).toBe("interrupted");
    expect(onAutomaticSuccess).not.toHaveBeenCalled();
  });
});

describe("填表 SQLite 事务与宿主提交", () => {
  it("初始化已提交后辅助任务收口失败，拒绝重放且允许取消释放队列", async () => {
    const stream = scriptedFillAgent();
    const h = await createHarness({ streamFn: stream });
    vi.spyOn(h.tasks, "completeBatchCommit").mockRejectedValueOnce(new Error("任务历史离线"));
    const task = await h.service.submitInit({ memorySpaceId: h.spaceId, text: "初始化人物" });
    expect((await waitForTerminal(h, task.runId)).status).toBe("failed");
    const calls = stream.calls.count;
    expect((await h.services.memoryStore.snapshot(h.spaceId))!.records).toHaveLength(1);
    await expect(h.service.retry(h.spaceId, task.runId)).rejects.toThrow();
    await h.service.cancel(h.spaceId, task.runId);
    expect((await h.tasks.find(task.runId))!.blocksQueue).toBe(false);
    expect(stream.calls.count).toBe(calls);
    expect((await h.services.memoryStore.snapshot(h.spaceId))!.records).toHaveLength(1);
  });

  it("宿主保存仍在途时，记忆与已处理进度已在同一SQLite快照中提交", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const onSave = vi.fn(async () => {
      await gate;
    });
    const h = await createHarness({ streamFn: scriptedFillAgent(), onSave });
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    try {
      await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce());
      const snapshot = (await h.services.memoryStore.snapshot(h.spaceId))!;
      expect(snapshot.records).toHaveLength(1);
      expect(snapshot.floorLedger.map((entry) => entry.floor)).toEqual([0, 1]);
      expect(await h.ledger.processedCount(h.spaceId, 0, 1)).toBe(2);
    } finally {
      release();
    }
    expect((await waitForTerminal(h, task.runId)).status).toBe("succeeded");
  });

  it("SQLite提交失败同时回滚记录和processed进度，任务仍可重试", async () => {
    const h = await createHarness({ streamFn: scriptedFillAgent() });
    vi.spyOn(h.services.memoryStore.client, "commit").mockRejectedValueOnce(
      new Error("SQLite拒绝提交"),
    );
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 1 });
    expect((await waitForTerminal(h, task.runId)).status).toBe("failed");
    expect((await h.services.memoryStore.snapshot(h.spaceId))!.records).toHaveLength(0);
    expect(await h.ledger.processedCount(h.spaceId, 0, 1)).toBe(0);
    const retried = await h.service.retry(h.spaceId, task.runId);
    expect((await waitForTerminal(h, retried.runId)).status).toBe("succeeded");
  });

  it("宿主保存失败独立呈现，执行任务继续提交后续批次且完成", async () => {
    const stream = scriptedFillAgent();
    const h = await createHarness({ streamFn: stream, saveError: true });
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 5, blockSize: 2 });
    expect((await waitForTerminal(h, task.runId)).status).toBe("succeeded");
    expect(h.persistence.getStatus("character:story").kind).toBe("failed");
    expect(await h.ledger.processedCount(h.spaceId, 0, 5)).toBe(6);
    expect((await h.services.memoryStore.snapshot(h.spaceId))!.records).toHaveLength(3);
    expect(stream.calls.count).toBe(3);
  });

  it("刷新后的续跑只以文件恢复的SQLite进度为准，不信任辅助游标", async () => {
    const h = await createHarness({ streamFn: emptyProposalAgent() });
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 3, blockSize: 2 });
    await waitForTerminal(h, task.runId);
    // 模拟宿主原生保存吞错后刷新：文件恢复的领域快照缺少已执行批次。
    const snapshot = (await h.services.memoryStore.snapshot(h.spaceId))!;
    await h.services.memoryStore.replace({ ...snapshot, floorLedger: [] });
    await h.db.memoryFillTasks.update(task.runId, {
      status: "interrupted",
      blocksQueue: true,
      nextFrom: null,
    });
    const retried = await h.service.retry(h.spaceId, task.runId);
    expect(retried.from).toBe(0);
    expect((await waitForTerminal(h, retried.runId)).status).toBe("succeeded");
  });

  it("批次任务行收口失败时，重试读取权威SQLite进度防止重复执行", async () => {
    const stream = scriptedFillAgent();
    const h = await createHarness({ streamFn: stream });
    vi.spyOn(h.tasks, "completeBatchCommit").mockRejectedValueOnce(new Error("任务历史离线"));
    const task = await h.service.submit({ memorySpaceId: h.spaceId, from: 0, to: 5, blockSize: 2 });
    expect((await waitForTerminal(h, task.runId)).status).toBe("failed");
    expect(await h.ledger.processedCount(h.spaceId, 0, 5)).toBe(2);
    const retried = await h.service.retry(h.spaceId, task.runId);
    expect(retried.from).toBe(2);
    expect((await waitForTerminal(h, retried.runId)).status).toBe("succeeded");
    expect((await h.services.memoryStore.snapshot(h.spaceId))!.records).toHaveLength(3);
    expect(stream.calls.count).toBe(3);
  });
});

it("手动任务结束后，旧自动队列仍需宿主授权才能启动", async () => {
  let allowed = false;
  const gate = vi.fn(() => allowed);
  const harness = await createHarness({
    streamFn: scriptedFillAgent(),
    canStartAutomaticTask: gate,
  });
  const { service, spaceId } = harness;
  service.suspend();
  const manual = await service.submit({ memorySpaceId: spaceId, from: 0, to: 1 });
  const automatic = await service.submit({
    memorySpaceId: spaceId,
    from: 2,
    to: 3,
    automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
  });
  service.kick(spaceId);
  expect((await waitForTerminal(harness, manual.runId)).status).toBe("succeeded");
  await vi.waitFor(() => expect(gate).toHaveBeenCalled());
  expect((await harness.tasks.find(automatic.runId))!.status).toBe("queued");
  allowed = true;
  service.kick(spaceId);
  expect((await waitForTerminal(harness, automatic.runId)).status).toBe("succeeded");
});

it("自动任务按已排队范围执行，不在启动前跳过已处理楼层", async () => {
  let allowed = false;
  const stream = scriptedFillAgent();
  const h = await createHarness({ streamFn: stream, canStartAutomaticTask: () => allowed });
  const task = await h.service.submit({
    memorySpaceId: h.spaceId,
    from: 0,
    to: 3,
    blockSize: 2,
    automatic: { retries: 0, delaySeconds: 1, canContinue: () => true },
  });
  await h.service.markFloorStatuses(h.spaceId, 0, 3, "processed");
  allowed = true;
  h.service.kick(h.spaceId);
  expect((await waitForTerminal(h, task.runId)).status).toBe("succeeded");
  expect(stream.calls.count).toBe(2);
  expect(JSON.stringify(stream.contexts[0])).toContain("读取第 0 到 1 楼");
  expect(JSON.stringify(stream.contexts[1])).toContain("读取第 2 到 3 楼");
});
