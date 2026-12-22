import { getCurrentTools, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
/**
 * FillAgentRunner 组装模块单测（spec Seam 2）：fixture digest（SQLite 系统表
 * 安装 + buildMemorySpaceTableDigest）+ scriptedStreamFn 驱动真实 Agent 循环。
 * 只测外部行为：守卫、system 合并/前缀顺序、run 结果形状、submit_proposal
 * 冻结提案；digest 构建/State/工具工厂各自的行为由 Memory 契约测试锁定。
 */
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Context } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { buildMemorySpaceTableDigest, type MemorySpaceTableDigest } from "./index.ts";
import {
  MemoryRecordQueryService,
  type MemoryEvidence,
  type MemoryMessageRange,
  type MemoryProposalPorts,
  type MemorySpaceId,
  type MemorySpaceReader,
} from "../memory/index.ts";
import {
  createTestDatabase,
  createServices,
  installDefaultPreset,
  type TestServices,
} from "../../infrastructure/indexeddb/test-support.ts";
import {
  assistantMessage,
  fakeModel,
  lastToolResult,
  scriptedStreamFn,
  textMessage,
  toolCallMessage,
} from "../fill-tasks/stream-fn-support.ts";
import { runFillAgent, type FillAgentRunInput } from "./fill-agent-runner.ts";

const NOW = "2026-07-30T01:02:03.000Z";

const MESSAGE_RANGE: MemoryMessageRange = { from: 1, to: 3 };
const EVIDENCE: readonly MemoryEvidence[] = [
  {
    evidence_id: "ev-1" as never,
    source_type: "chat",
    source_id: 1,
    storage_mode: "reference" as const,
    extraProps: {},
  },
];

interface Harness {
  readonly services: TestServices;
  readonly spaceId: MemorySpaceId;
  readonly reader: MemorySpaceReader;
  readonly ports: MemoryProposalPorts;
  readonly digest: MemorySpaceTableDigest;
}

let harnessSeq = 0;

/** 装配测试记忆空间：SQLite 运行库 + 系统表安装 + reader/ports + 真实 digest。 */
async function createHarness(): Promise<Harness> {
  const db = createTestDatabase(`ste-fill-agent-${++harnessSeq}-`);
  const services = await createServices(db, () => NOW);
  const { spaces, tables, fields } = services;
  const space = await spaces.create("会话");
  await installDefaultPreset(services.memoryStore, space.id);
  const spaceId = space.id;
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
  const ports: MemoryProposalPorts = {
    tables: services.tableRepository,
    fields: services.fieldRepository,
    records: services.recordRepository,
  };
  const digest = await buildMemorySpaceTableDigest(reader, spaceId);
  return { services, spaceId, reader, ports, digest };
}

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

interface RunOverrides {
  readonly composedMessages?: FillAgentRunInput["composedMessages"];
  readonly messages?: readonly AgentMessage[];
  readonly signal?: AbortSignal;
  readonly onEvent?: FillAgentRunInput["onEvent"];
}

function runInput(harness: Harness, streamFn: StreamFn, overrides: RunOverrides = {}) {
  return {
    taskWriter: harness.services.records,
    sessionId: "fill-run",
    retryPolicy: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
    llm: { streamFn, model: fakeModel() },
    reader: harness.reader,
    ports: harness.ports,
    memorySpaceId: harness.spaceId,
    digest: harness.digest,
    composedMessages: overrides.composedMessages ?? [],
    messages: overrides.messages ?? [userMessage("填写表格")],
    messageRange: MESSAGE_RANGE,
    evidence: EVIDENCE,
    timeoutMs: 5 * 60 * 1000,
    signal: overrides.signal,
    onEvent: overrides.onEvent,
  } satisfies FillAgentRunInput;
}

/** 自然停止（无工具调用）的脚本化 streamFn。 */
function scriptedStopAgent(text = "无需变更。") {
  return scriptedStreamFn(() => assistantMessage([textMessage(text)], "stop"));
}

/** 完整流程脚本：mutate(create) → preview → submit → 自然结束。 */
describe("runFillAgent", () => {
  it("宿主提供SQL能力时填表Agent挂载只读query_sql", async () => {
    const harness = await createHarness();
    let query: string | undefined;
    const streamFn = scriptedStreamFn((context) => {
      expect(getCurrentTools(context.messages).some((tool) => tool.name === "query_sql")).toBe(
        true,
      );
      if (!lastToolResult(context)) {
        return assistantMessage(
          [toolCallMessage("sql-fill", "query_sql", { sql: "SELECT 1 AS found" })],
          "toolUse",
        );
      }
      return assistantMessage([textMessage("无需变更。")], "stop");
    });
    const result = await runFillAgent({
      ...runInput(harness, streamFn),
      reader: {
        ...harness.reader,
        async querySql(_id, sql) {
          query = sql;
          return [{ found: 1 }];
        },
      },
    });
    expect(query).toBe("SELECT 1 AS found");
    expect(result.errorMessage).toBeUndefined();
  });
  it("守卫：编排消息与本轮消息都为空时抛错", async () => {
    const harness = await createHarness();
    await expect(
      runFillAgent(runInput(harness, scriptedStopAgent(), { composedMessages: [], messages: [] })),
    ).rejects.toThrow(/至少一条消息/);
  });

  it("编排：system 合并进系统提示词（空行分隔），user/assistant 进前缀（run 消息之前）", async () => {
    const harness = await createHarness();
    const contexts: Context[] = [];
    const streamFn = scriptedStreamFn((context) => {
      contexts.push(context);
      return assistantMessage([textMessage("无需变更。")], "stop");
    });

    const result = await runFillAgent(
      runInput(harness, streamFn, {
        composedMessages: [
          { role: "system", text: "编排指令 A" },
          { role: "system", text: "编排指令 B" },
          { role: "user", text: "编排问题" },
          { role: "assistant", text: "编排回答" },
        ],
      }),
    );

    expect(result.errorMessage).toBeUndefined();
    // system 文本进系统提示词（空行分隔、按顺序），不进对话消息
    expect(getCurrentSystemPrompt(contexts[0]!.messages)).toContain("编排指令 A\n\n编排指令 B");
    expect(getCurrentSystemPrompt(contexts[0]!.messages)).not.toContain("编排问题");
    // 对话前缀 = 编排 user/assistant + run 消息，顺序原样
    expect(contexts[0]!.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    const texts = contexts[0]!.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join(""),
      );
    expect(texts).toEqual(["编排问题", "编排回答", "填写表格"]);
  });

  it("编排兜底：{{msg}} 接管场景（本轮消息为空，对话由编排消息驱动）", async () => {
    const harness = await createHarness();
    const contexts: Context[] = [];
    const streamFn = scriptedStreamFn((context) => {
      contexts.push(context);
      return assistantMessage([textMessage("无需变更。")], "stop");
    });

    const result = await runFillAgent(
      runInput(harness, streamFn, {
        composedMessages: [
          { role: "system", text: "指令" },
          { role: "user", text: "请总结：块内容" },
        ],
        messages: [],
      }),
    );

    expect(result.errorMessage).toBeUndefined();
    expect(contexts[0]!.messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("无「最后一条必须 user」守卫：assistant 结尾的编排消息直接进入 run", async () => {
    const harness = await createHarness();
    const contexts: Context[] = [];
    const streamFn = scriptedStreamFn((context) => {
      contexts.push(context);
      return assistantMessage([textMessage("无需变更。")], "stop");
    });

    const result = await runFillAgent(
      runInput(harness, streamFn, {
        composedMessages: [
          { role: "user", text: "问题" },
          { role: "assistant", text: "回答" },
        ],
        messages: [],
      }),
    );

    expect(result.errorMessage).toBeUndefined();
    expect(contexts[0]!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
  });

  it("run 结果形状：自然停止 = stop/无错误/回答文本/完整对话记录，无提案", async () => {
    const harness = await createHarness();
    const streamFn = scriptedStopAgent("无需变更。");
    const events: string[] = [];

    const result = await runFillAgent(
      runInput(harness, streamFn, { onEvent: (event) => events.push(event.type) }),
    );

    expect(streamFn.calls.count).toBe(1);
    expect(result.stopReason).toBe("stop");
    expect(result.errorMessage).toBeUndefined();
    expect(result.answer).toBe("无需变更。");
    expect(result.messages.length).toBeGreaterThan(0);

    // 生命周期事件经 onEvent 转发（含 agent_end）
    expect(events).toContain("agent_end");
  });

  it("取消语义：run 启动前 signal 已中止 = aborted 结果，不创建 Agent", async () => {
    const harness = await createHarness();
    const controller = new AbortController();
    controller.abort();

    const result = await runFillAgent(
      runInput(harness, scriptedStopAgent(), { signal: controller.signal }),
    );

    expect(result.stopReason).toBe("aborted");
    expect(result.errorMessage).toContain("已取消");
    expect(result.answer).toBe("");
    expect(result.messages).toEqual([]);
  });
});
