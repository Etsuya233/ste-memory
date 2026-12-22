import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { createInitialSystemMessage, toToolDeclaration } from "@earendil-works/pi-ai";
import { floorInstructions, type FloorReader } from "./floor-reader.ts";
import {
  previewProposal,
  validateProposalOperation,
  validateProposalOperations,
  type MemoryProposalPorts,
  type MemorySpaceReader,
  type MemorySpaceId,
} from "../memory/index.ts";
import {
  createDropMutateTool,
  createEditTextTool,
  createMutateTool,
  createProposalPreviewTool,
  createQueryRecordsTool,
  compileProposalOperations,
  type MemorySpaceTableDigest,
  type ProposalState,
  type LlmPort,
} from "./index.ts";
import { createSemanticQuerySqlTool, optionalQuerySqlTools } from "./tools/query/query-sql-tool.ts";
import type { SemanticQueryExecutor } from "../semantic-query/semantic-query-session.ts";
import { Type } from "typebox";
import { runAgentWithTimeout, type RunHooks } from "./agent-run.ts";

interface AssistantTools {
  reader: MemorySpaceReader;
  ports: MemoryProposalPorts;
  memorySpaceId: MemorySpaceId;
  digest: MemorySpaceTableDigest;
  state: ProposalState;
  floors?: FloorReader;
  semanticQuery?: SemanticQueryExecutor;
}
export async function assistantTools(input: AssistantTools): Promise<AgentTool[]> {
  const { reader, ports, memorySpaceId, digest, state } = input;
  const validateOperation = (operation: Parameters<typeof validateProposalOperation>[2]) =>
    validateProposalOperation(ports, memorySpaceId, operation);
  const validateOperations = (operations: Parameters<typeof validateProposalOperations>[2]) =>
    validateProposalOperations(ports, memorySpaceId, operations);
  const preview = (operations: Parameters<typeof previewProposal>[2]) =>
    previewProposal(ports, memorySpaceId, operations);

  const mutation = { digest, state, validateOperation, floors: input.floors };
  const mutateTool = createMutateTool(mutation);
  const textMutation = createMutateTool({ ...mutation, partialText: true });
  const editTextTool = createEditTextTool({
    digest,
    reader,
    state,
    update: async (id, params) => (await textMutation.execute(id, params)).details,
  });

  const sqlTools = input.semanticQuery
    ? [await createSemanticQuerySqlTool({ reader, digest, query: input.semanticQuery })]
    : optionalQuerySqlTools(reader, digest);

  return [
    ...(input.floors ? [input.floors.tool] : []),
    createQueryRecordsTool({ reader, digest }),
    ...sqlTools,
    mutateTool,
    editTextTool,
    createProposalPreviewTool({ digest, state, validateOperations, preview }),
    createDropMutateTool({ state }),
    {
      name: "submit_proposal",
      label: "准备确认",
      parameters: Type.Object({}),
      executionMode: "sequential" as const,
      description:
        "准备当前提案供用户确认，不写入数据库。调用后说明变更并结束回答，用户通过界面的确认提交按钮完成写入。",
      async execute() {
        const errors = await validateOperations(compileProposalOperations(digest, state));
        if (errors.length) {
          throw new Error(errors.map((error) => error.message).join("；"));
        }
        if (!state.operations.length) {
          throw new Error("提案为空，无需提交");
        }
        const details = {
          status: "awaiting_confirmation",
          version: state.snapshot().version,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(details) }],
          details,
        };
      },
    },
  ];
}

/** Agent 归当前会话。工具使用本轮已读楼层和当前草稿，系统声明由 Pi 生成。 */
export async function runAssistant(
  input: AssistantTools &
    RunHooks & {
      conversation: { agent?: Agent };
      sessionId: string;
      history: readonly AgentMessage[];
      message: AgentMessage;
      systemPrompt: string;
      llm: LlmPort;
      timeoutMs: number;
    },
) {
  const { conversation, history, llm, message } = input;
  const tools = await assistantTools(input);
  input.signal?.throwIfAborted();
  const systemPrompt = input.systemPrompt + (input.floors ? floorInstructions : "");
  if (!conversation.agent) {
    conversation.agent = new Agent({
      sessionId: input.sessionId,
      initialState: { model: llm.model, systemPrompt, tools, messages: [...history] },
      streamFn: llm.streamFn,
      getApiKey: llm.getApiKey,
    });
  } else {
    const agent = conversation.agent;
    agent.state.model = llm.model;
    agent.streamFunction = llm.streamFn;
    agent.getApiKey = llm.getApiKey;
    agent.state.tools = tools;
    const messages = agent.state.messages;
    const system = createInitialSystemMessage(systemPrompt, tools.map(toToolDeclaration));
    if (system) {
      messages[0] = system;
    }
    // 两次提问之间，界面可能追加了确认或放弃提案的回执。
    messages.push(...history.slice(messages.length - 1));
  }
  const agent = conversation.agent;
  return runAgentWithTimeout(agent, [message], input, input.timeoutMs);
}
