import type { FloorReader } from "./floor-reader.ts";
import { Agent, type AgentMessage, type AgentEvent } from "@earendil-works/pi-agent-core";
import type { RetryPolicy } from "@earendil-works/pi-ai";
import type {
  MemoryProposalPorts,
  MemoryRecordService,
  MemorySpaceReader,
  MemorySpaceId,
  MemoryMessageRange,
  MemoryEvidence,
} from "../memory/index.ts";
import {
  createQueryRecordsTool,
  abortedAgentRunSummary,
  type LlmPort,
  type ComposedAgentMessage,
  type MemorySpaceTableDigest,
} from "./index.ts";
import { createTaskMutationTools } from "./task-mutation-tools.ts";
import { optionalQuerySqlTools } from "./tools/query/query-sql-tool.ts";
import { runFillAgentWithRetry, type FillAgentRetryCallbacks } from "./fill-agent-retry.ts";
import { floorInstructions } from "./floor-reader.ts";

export interface FillAgentRunInput {
  readonly sessionId: string;
  readonly retryPolicy: RetryPolicy;
  readonly retryCallbacks?: FillAgentRetryCallbacks;
  readonly taskWriter: Pick<MemoryRecordService, "commitProposal">;
  readonly llm: LlmPort;
  /** 记忆空间只读端口（query_records 工具用），由宿主装配。 */
  readonly reader: MemorySpaceReader;
  /** 提案校验/预览所需的领域访问端口（与提交共用同一组 repository）。 */
  readonly ports: MemoryProposalPorts;
  readonly memorySpaceId: MemorySpaceId;
  /** run 启动时构建一次的启用表/字段摘要（ST 块循环构建，消息展开与工具装配共用）。 */
  readonly digest: MemorySpaceTableDigest;
  /** 编排消息（ST 已展开）：system 合并进系统提示词，user/assistant 进前缀。 */
  readonly composedMessages: readonly ComposedAgentMessage[];
  /** 本轮消息（块提示词 / 用户对话），可为空（{{msg}} 接管场景）。 */
  readonly messages: readonly AgentMessage[];
  /** 外部传入的处理块消息范围（闭区间），随提案返回。 */
  readonly messageRange: MemoryMessageRange;
  /** 外部传入的处理块整批证据，随提案返回。 */
  readonly evidence: readonly MemoryEvidence[];
  readonly floors?: FloorReader;
  /** 单次 run 总超时（毫秒）；超时以 stopReason "aborted" 收尾，不抛异常。 */
  readonly timeoutMs: number;
  /** 调用方取消信号（如 SSE 客户端断开）；中止以 stopReason "aborted" 收尾。 */
  readonly signal?: AbortSignal;
  /** 转发 Agent 生命周期事件，供宿主翻译为聊天事件/SSE。 */
  readonly onEvent?: (event: AgentEvent) => void;
}

/** 编排消息里 system 角色的文本按顺序合并为系统提示词（空行分隔）。 */
export function systemTextOf(composed: readonly ComposedAgentMessage[]): string {
  return composed
    .filter((message) => message.role === "system")
    .map((message) => message.text)
    .join("\n\n");
}

/** 零用量占位：编排 assistant 消息的元数据不被 LLM 循环使用（convertToLlm 只按角色过滤）。 */
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

/** 编排消息 → pi AgentMessage（初始 transcript）：user / assistant 两种角色。 */
function toAgentPrefixMessages(
  composed: readonly (ComposedAgentMessage & { role: "user" | "assistant" })[],
  model: string,
): AgentMessage[] {
  const timestamp = Date.now();
  return composed.map((message) =>
    message.role === "user"
      ? { role: "user", content: [{ type: "text", text: message.text }], timestamp }
      : {
          role: "assistant",
          content: [{ type: "text", text: message.text }],
          // 元数据占位：预设 assistant 消息是编排文本，不来自真实生成
          api: "agent-preset",
          provider: "ste-memory",
          model,
          usage: ZERO_USAGE,
          stopReason: "stop",
          timestamp,
        },
  );
}

export async function runFillAgent(input: FillAgentRunInput) {
  if (input.signal?.aborted) {
    return abortedAgentRunSummary("填表已取消");
  }
  const { llm, reader, digest, composedMessages, messages, floors } = input;
  const prefix = composedMessages.filter(
    (message): message is ComposedAgentMessage & { role: "user" | "assistant" } =>
      message.role !== "system",
  );

  if (!prefix.length && !messages.length) {
    throw new Error("runFillAgent 需要至少一条消息（本轮消息或编排消息）");
  }

  const task = createTaskMutationTools({ ...input, writer: input.taskWriter });
  const agent = new Agent({
    sessionId: input.sessionId,
    initialState: {
      model: llm.model,
      systemPrompt:
        systemTextOf(composedMessages) +
        (floors ? floorInstructions : "") +
        "\n\n当前为事务填表模式：mutate / edit_text 成功后已写入本批事务，commitState 为 staged，query_records 可立即读取。create 返回真实 recordId，引用必须使用真实 ID；update/delete 前查询最新 revisionId。没有 proposal_preview 和 drop_mutate；修正已写入数据请使用 mutate 或 edit_text。全部操作完成后调用 submit_proposal 并结束。本批成功后由宿主提交并保存，已完成批次会保留。",
      messages: toAgentPrefixMessages(prefix, llm.model.id),
      tools: [
        ...(floors ? [floors.tool] : []),
        createQueryRecordsTool({ reader, digest }),
        ...optionalQuerySqlTools(reader, digest),
        ...task.tools,
      ],
    },
    streamFn: llm.streamFn,
    getApiKey: llm.getApiKey,
    // 同一条回复可以先修改再提交，整批工具执行完即结束，无需再请求一句收尾。
    finishTurn: ({ message }, signal) => {
      if (task.finished || signal?.aborted || message.stopReason === "length") {
        return { action: "end" };
      }
    },
  });
  const result = await runFillAgentWithRetry(
    agent,
    messages,
    input,
    input.timeoutMs,
    input.retryPolicy,
    input.retryCallbacks,
  );
  if (result.stopReason === "length") {
    throw new Error("填表回复达到输出上限，本批未提交");
  }
  if (result.stopReason !== "error" && result.stopReason !== "aborted") {
    task.assertCompleted();
  }
  return result;
}
