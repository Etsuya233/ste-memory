import type { FloorReader } from "./floor-reader.ts";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  memoryProposalBatch,
  memoryProposalSubmission,
  validateProposalOperation,
  type MemoryEvidence,
  type MemoryMessageRange,
  type MemoryProposalPorts,
  type MemoryRecordService,
  type MemorySpaceId,
  type MemorySpaceReader,
} from "../memory/index.ts";
import type { MemorySpaceTableDigest } from "./digest.ts";
import { createMutateTool } from "./tools/proposal/mutate-tool.ts";
import { createEditTextTool } from "./tools/proposal/edit-text-tool.ts";
import { ProposalState } from "./tools/proposal/proposal-state.ts";
import { compileProposalOperations } from "./tools/proposal/proposal-compiler.ts";

interface TaskMutationToolsInput {
  readonly floors?: FloorReader;
  readonly digest: MemorySpaceTableDigest;
  readonly ports: MemoryProposalPorts;
  readonly reader: MemorySpaceReader;
  readonly memorySpaceId: MemorySpaceId;
  readonly messageRange: MemoryMessageRange;
  readonly evidence: readonly MemoryEvidence[];
  readonly writer: Pick<MemoryRecordService, "commitProposal">;
  readonly signal?: AbortSignal;
}

/** 事务模式每次调用立即写入；交互提案工具保留原有确认边界。 */
export function createTaskMutationTools(input: TaskMutationToolsInput): {
  readonly tools: AgentTool[];
  assertCompleted(): void;
} {
  let finished = false;
  let changed = false;
  const assertOpen = () => {
    input.signal?.throwIfAborted();
    if (finished) {
      throw new Error("本块填写已完成，请结束对话");
    }
  };
  const template = createMutateTool({
    digest: input.digest,
    floors: input.floors,
    state: new ProposalState(),
    validateOperation: (operation) =>
      validateProposalOperation(input.ports, input.memorySpaceId, operation),
  });
  const makeMutation = (
    partialText: boolean,
  ): AgentTool<
    typeof template.parameters,
    { status: "applied"; commitState: "staged"; recordId: string; revisionId: string }
  > => ({
    ...template,
    description:
      "立即在本任务事务中 create/update/delete 一条记录。参数使用表和字段 key。create 提供 table 和 patch，禁止指定 tempId，返回真实 recordId。update/delete 提供 query_records 中最新的 recordId 和 expectedRevisionId；update 同时提供 patch，文本字段会被整体替换；经历新增或局部修改优先使用 edit_text。成功后 query_records 可读取变更，引用使用真实 recordId。约束失败仅撤销当前调用，可修正重试。",
    async execute(id, params) {
      assertOpen();
      if (params.tempId !== undefined) {
        throw new Error("事务模式不接受 tempId，请使用返回的真实 recordId");
      }
      const state = new ProposalState();
      const tool = createMutateTool({
        digest: input.digest,
        floors: input.floors,
        partialText,
        state,
        validateOperation: (operation) =>
          validateProposalOperation(input.ports, input.memorySpaceId, operation),
      });
      await tool.execute(id, params);
      const operations = compileProposalOperations(input.digest, state);
      const proposal = memoryProposalSubmission(
        input.messageRange,
        input.evidence,
        [],
        memoryProposalBatch(operations),
      );
      assertOpen();
      const result = await input.writer.commitProposal(input.memorySpaceId, proposal, "agent");
      changed = true;
      const operation = operations[0]!;
      const recordId =
        operation.type === "create"
          ? (await input.ports.records.list(input.memorySpaceId, operation.tableId)).find(
              (record) => record.revisionId === result.revisionId,
            )!.id
          : operation.recordId;
      const details = {
        status: "applied" as const,
        commitState: "staged" as const,
        recordId,
        revisionId: result.revisionId,
      };
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
  const textMutation = makeMutation(true);
  const tools: AgentTool[] = [
    makeMutation(false),
    createEditTextTool({
      digest: input.digest,
      reader: input.reader,
      update: async (id, params) => (await textMutation.execute(id, params)).details,
    }),
    {
      name: "submit_proposal",
      label: "完成本块填写",
      description:
        "确认本块修改完成。变更已暂存在本批事务中；本批成功后由宿主提交并保存，已完成批次会保留。调用后直接结束对话。",
      parameters: Type.Object({}),
      executionMode: "sequential",
      async execute() {
        assertOpen();
        input.floors?.assertComplete();
        finished = true;
        return {
          content: [{ type: "text", text: "本块填写完成" }],
          details: { status: "submitted", commitState: "awaiting_batch_commit" },
        };
      },
    },
  ];
  return {
    tools,
    assertCompleted() {
      input.floors?.assertComplete();
      if (changed && !finished) {
        throw new Error("Agent 已修改记录但未确认本块完成，本次任务已撤销");
      }
    },
  };
}
