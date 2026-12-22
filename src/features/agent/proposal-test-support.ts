import { Agent } from "@earendil-works/pi-agent-core";
import { assistantTools } from "./assistant-agent.ts";
import { type FillAgentRunInput, systemTextOf } from "./fill-agent-runner.ts";
import { createSubmitProposalTool, ProposalState, runAgentWithTimeout } from "./index.ts";
import { validateProposalOperations, previewProposal } from "../memory/index.ts";

// 独立验证冻结提案工具的契约，不走后台填表的即时事务。
export async function runProposalFixture(
  input: Omit<FillAgentRunInput, "taskWriter" | "retryPolicy" | "sessionId">,
) {
  const { ports, memorySpaceId, digest, messageRange, evidence, llm } = input;
  const state = new ProposalState();
  const tools = await assistantTools({ ...input, state });
  const submit = createSubmitProposalTool({
    digest,
    state,
    messageRange,
    evidence,
    validateOperations: (operations) =>
      validateProposalOperations(ports, memorySpaceId, operations),
    preview: (operations) => previewProposal(ports, memorySpaceId, operations),
  });
  const agent = new Agent({
    initialState: {
      model: llm.model,
      systemPrompt: systemTextOf(input.composedMessages),
      tools: [...tools.filter((t) => t.name !== submit.name), submit],
    },
    streamFn: llm.streamFn,
  });
  const result = await runAgentWithTimeout(agent, input.messages, input, input.timeoutMs);
  return { ...result, proposal: state.frozenProposal };
}
