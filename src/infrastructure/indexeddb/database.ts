import type { HistoryProgress, HistoryVersion } from "../../features/memory-history/history.ts";
import { Dexie, type Table } from "dexie";
import { isVectorHistory, vectorTargetKey } from "../../features/vector-index/vector-queue.ts";
import type { SavedConversation } from "../../features/query-chat/session-store.ts";
import type { MemorySpaceBackupLedgerEntry } from "../../features/memory-snapshot/snapshot.ts";
import type { FillTask } from "../../features/fill-tasks/fill-task.ts";
import type {
  RecordVector,
  VectorSuppression,
  VectorTask,
} from "../../features/vector-index/types.ts";

export const ST_MEMORY_DB_NAME = "ste-memory";

/** IndexedDB 管理任务、向量、助手会话与历史副本，废弃空间内容不读取、不迁移。 */
export class SteMemoryDatabase extends Dexie {
  memoryHistory!: Table<HistoryVersion, string>;
  memoryHistoryPayloads!: Table<{ id: string; payload: ArrayBuffer }, string>;
  memoryHistoryProgress!: Table<HistoryProgress, string>;
  assistantSessions!: Table<SavedConversation, string>;
  memoryFillTasks!: Table<FillTask, string>;
  /** 只供一次性迁移读取，核验聊天文件后逐空间清理。 */
  floorFillLedger!: Table<
    MemorySpaceBackupLedgerEntry & { id: string; memorySpaceId: string },
    string
  >;
  vectorTasks!: Table<VectorTask & { archiveAt?: string }, string>;
  recordVectors!: Table<RecordVector, string>;
  vectorSuppressions!: Table<VectorSuppression, string>;

  constructor(name: string = ST_MEMORY_DB_NAME) {
    super(name);
    this.version(1).stores({
      memorySpaces: "id",
      memoryTables: "id, &[memorySpaceId+key], memorySpaceId",
      memoryFields: "id, &[memorySpaceId+tableId+key], [memorySpaceId+tableId]",
    });
    this.version(2).stores({
      memoryRecords: "id, [memorySpaceId+tableId], memorySpaceId",
      memoryRecordHistory:
        "id, [memorySpaceId+tableId+recordId], [memorySpaceId+recordId], memorySpaceId",
      memoryEvidence: "id, &[memorySpaceId+source_type+source_id], memorySpaceId",
    });
    this.version(3).stores({
      memoryFillTasks: "runId, [memorySpaceId+createdAt], memorySpaceId",
      floorFillLedger: "id, &[memorySpaceId+floor], memorySpaceId",
    });
    this.version(4).stores({
      memoryLogs: "++id, [type+createdAt], [key+createdAt], [spaceId+createdAt]",
    });
    this.version(5).stores({});
    this.version(6).stores({
      vectorTasks:
        "id, memorySpaceId, [memorySpaceId+tableId], [memorySpaceId+tableId+recordId], [status+createdAt]",
      recordVectors: "id, memorySpaceId, [memorySpaceId+tableId], [memorySpaceId+tableId+recordId]",
      vectorSuppressions: "id, memorySpaceId",
    });
    this.version(7).stores({});
    this.version(8).stores({});
    this.version(9).stores({ assistantSessions: "id, spaceId, [chatKey+spaceId], updatedAt" });
    this.version(10).stores({});
    this.version(11).stores({});
    this.version(12).stores({
      memorySpaces: null,
      memoryTables: null,
      memoryFields: null,
      memoryRecords: null,
      memoryRecordHistory: null,
      memoryEvidence: null,
    });
    this.version(13)
      .stores({})
      .upgrade(async (transaction) => {
        // 仅迁移旧任务的提交归属，保证曾进入提交的初始化继续要求人工核对。
        // 保留旧台账，等待对应聊天文件迁移并核验；已经删除的 v13 库无法补回。
        await transaction
          .table("memoryFillTasks")
          .toCollection()
          .modify((row) => {
            if ("pendingSave" in row) {
              row.pendingCommit = row.pendingSave;
              delete row.pendingSave;
            }
          });
      });
    this.version(14).stores({
      floorFillLedger: "id, &[memorySpaceId+floor], memorySpaceId",
    });
    this.version(15).stores({
      memoryHistory: "id, [chatKey+createdAt]",
      memoryHistoryPayloads: "id",
      memoryHistoryProgress: "chatKey",
    });
    this.version(16).stores({
      recordVectors:
        "id, memorySpaceId, [memorySpaceId+tableId], [memorySpaceId+tableId+recordId], [memorySpaceId+tableId+groupId]",
    });
    this.version(17)
      .stores({
        vectorTasks:
          "id, memorySpaceId, [memorySpaceId+tableId], [memorySpaceId+tableId+recordId], [status+createdAt], [memorySpaceId+status], archiveAt",
      })
      .upgrade(async (transaction) => {
        // 旧库里一次成功重试可能留下多条失败。仅保留每个目标最新的待处理项。
        const tasks = transaction.table<VectorTask & { archiveAt?: string }, string>("vectorTasks");
        const latest = new Map<string, VectorTask>();
        await tasks.each((task) => {
          const key = vectorTargetKey(task);
          const previous = latest.get(key);
          if (
            !previous ||
            task.createdAt > previous.createdAt ||
            (task.createdAt === previous.createdAt && task.id > previous.id)
          ) {
            latest.set(key, task);
          }
        });
        await tasks.toCollection().modify((task) => {
          if (task.status === "failed" && latest.get(vectorTargetKey(task))?.id !== task.id) {
            Object.assign(task, { dismissed: true });
          }
          if (isVectorHistory(task)) {
            task.archiveAt = task.endedAt ?? task.createdAt;
          }
        });
      });
    // 旧版保存了生成中的界面、草稿和提交权限。迁移只保留历史，不恢复任何写入动作。
    this.version(18)
      .stores({})
      .upgrade(async (transaction) => {
        await transaction
          .table("assistantSessions")
          .toCollection()
          .modify((row) => {
            if (row.status === "running") {
              row.messages = row.messages.filter(
                (m: { status?: string }) => m.status !== "streaming",
              );
            }
            if (
              row.proposal?.operations?.length ||
              row.status === "running" ||
              row.status === "committing"
            ) {
              row.transcript.push({
                role: "user",
                content: "上次会话已结束，未确认的修改已失效。修改前请重新查询当前记录。",
                timestamp: Date.now(),
              });
            }
            for (const key of [
              "status",
              "draft",
              "proposal",
              "preview",
              "previewId",
              "storageRevision",
              "commitUncertain",
            ]) {
              delete row[key];
            }
          });
      });
  }
}
