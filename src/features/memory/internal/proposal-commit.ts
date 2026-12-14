import type { MemoryEvidence, MemoryRevisionSource, MemorySpaceId } from "../domain/index.ts";
import type { MemoryProposalSubmission } from "./proposal-preview.ts";
import {
  commitMemoryRecordMutationBatch,
  type MemoryRecordMutationContext,
  type MemoryRecordMutationOperation,
  type MemoryRecordMutationResult,
} from "./record-mutations.ts";

/** Agent 填表写入的记录来源：来源处理产物（无具体时间/位置信息时留空）。 */
const AGENT_RECORD_SOURCE = { type: "source", sourceTime: null, sourceLocation: null } as const;

/**
 * 提交一个冻结提案（submit_proposal 产物）：把统一 MutationBatch 翻译为记录变更，
 * 以单个原子事务写入当前记录、旧快照历史、字段证据与 revision 元数据。
 * 与预览共用同一套领域规则；失败（校验/乐观锁/写库）整批回滚，无半批数据。
 */
export async function commitMemoryProposalBatch(
  context: MemoryRecordMutationContext,
  memorySpaceId: MemorySpaceId,
  submission: MemoryProposalSubmission,
  revisionSource: MemoryRevisionSource,
  references: ReadonlyMap<number, MemoryEvidence> = new Map(),
): Promise<MemoryRecordMutationResult> {
  const resolve = (fields?: Readonly<Record<string, readonly number[]>>) =>
    fields &&
    Object.fromEntries(
      Object.entries(fields).map(([field, floors]) => [
        field,
        floors.map((floor) => {
          const ref = references.get(floor);
          if (!ref) {
            throw new Error("找不到楼层证据 " + floor);
          }
          return ref;
        }),
      ]),
    );
  const operations: MemoryRecordMutationOperation[] = [
    ...submission.batch.create.map((operation) => ({
      type: "create" as const,
      tableId: operation.tableId,
      tempId: operation.tempId,
      patch: operation.patch,
      source: AGENT_RECORD_SOURCE,
      fieldEvidence: resolve(operation.floorEvidence),
    })),
    ...submission.batch.update.map((operation) => ({
      type: "update" as const,
      evidencePatch: resolve(operation.floorEvidence) ?? {},
      partialFields: operation.partialFields,
      tableId: operation.tableId,
      recordId: operation.recordId,
      expectedRevisionId: operation.expectedRevisionId,
      patch: operation.patch,
    })),
    ...submission.batch.delete.map((operation) => ({
      type: "delete" as const,
      tableId: operation.tableId,
      recordId: operation.recordId,
      expectedRevisionId: operation.expectedRevisionId,
    })),
  ];
  return commitMemoryRecordMutationBatch(
    context,
    memorySpaceId,
    { revisionSource, operations },
    submission.evidence,
  );
}
