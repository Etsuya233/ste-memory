import type {
  RecordVector,
  VectorIndexRepository,
  VectorListScope,
  VectorScope,
  VectorSuppression,
  VectorTask,
} from "../../../features/vector-index/types.ts";
import type { SteMemoryDatabase } from "../database.ts";
import { isVectorHistory } from "../../../features/vector-index/vector-queue.ts";
import type { MemorySpaceId } from "../../../features/memory/index.ts";

function inScope(row: VectorScope, scope: VectorScope): boolean {
  return (
    row.memorySpaceId === scope.memorySpaceId &&
    (scope.tableId === undefined || row.tableId === scope.tableId) &&
    (scope.recordId === undefined || row.recordId === scope.recordId)
  );
}

export class DexieVectorIndexRepository implements VectorIndexRepository {
  private readonly db: SteMemoryDatabase;
  private readonly spaceName: (spaceId: MemorySpaceId) => string | undefined;
  constructor(
    db: SteMemoryDatabase,
    spaceName: (spaceId: MemorySpaceId) => string | undefined = () => undefined,
  ) {
    this.db = db;
    this.spaceName = spaceName;
  }

  async saveTask(task: VectorTask): Promise<void> {
    const rows = this.db.vectorTasks;
    const archiveAt = isVectorHistory(task) ? (task.endedAt ?? task.createdAt) : undefined;
    const row = {
      ...task,
      spaceName: this.spaceName(task.memorySpaceId) ?? task.spaceName,
      archiveAt,
    };
    if (!archiveAt) {
      await rows.put(row);
      return;
    }
    // 未解决失败、正在恢复的中断和活动任务不进入可裁剪索引。
    await this.db.transaction("rw", rows, async () => {
      await rows.put(row);
      const excess = (await rows.orderBy("archiveAt").count()) - 1000;
      if (excess > 0) {
        await rows.bulkDelete(await rows.orderBy("archiveAt").limit(excess).primaryKeys());
      }
    });
  }
  async clearHistory(): Promise<number> {
    return this.db.vectorTasks.where("archiveAt").above("").delete();
  }
  async listQueued(spaceId: MemorySpaceId): Promise<VectorTask[]> {
    return this.db.vectorTasks
      .where("[memorySpaceId+status]")
      .equals([spaceId, "queued"])
      .toArray();
  }
  async labelTasks(spaceId: MemorySpaceId, name: string, tables: ReadonlyMap<string, string>) {
    await this.db.vectorTasks
      .where("memorySpaceId")
      .equals(spaceId)
      .filter(
        (row) =>
          row.spaceName !== name ||
          (tables.has(row.tableId) && tables.get(row.tableId) !== row.tableName),
      )
      .modify((row) => {
        Object.assign(row, {
          spaceName: name,
          tableName: tables.get(row.tableId) ?? row.tableName,
        });
      });
  }
  async getTask(id: string): Promise<VectorTask | undefined> {
    return this.db.vectorTasks.get(id);
  }
  async listTasks(scope?: Required<VectorScope>): Promise<VectorTask[]> {
    if (scope === undefined) {
      return this.db.vectorTasks.toArray();
    }
    return this.db.vectorTasks
      .where("[memorySpaceId+tableId+recordId]")
      .equals([scope.memorySpaceId, scope.tableId, scope.recordId])
      .toArray();
  }
  async deleteTasks(scope: VectorScope): Promise<void> {
    const rows = await this.db.vectorTasks
      .where("memorySpaceId")
      .equals(scope.memorySpaceId)
      .toArray();
    await this.db.vectorTasks.bulkDelete(
      rows.filter((row) => inScope(row, scope)).map((row) => row.id),
    );
  }
  async saveVector(vector: RecordVector): Promise<void> {
    await this.db.recordVectors.put(vector);
  }
  async getVector(id: string): Promise<RecordVector | undefined> {
    return this.db.recordVectors.get(id);
  }
  async deleteVector(id: string): Promise<void> {
    await this.db.recordVectors.delete(id);
  }
  async listVectors(scope: VectorListScope): Promise<RecordVector[]> {
    if (scope.groupIds !== undefined) {
      const index = this.db.recordVectors.where("[memorySpaceId+tableId+groupId]");
      const keys = scope.groupIds.map((groupId) => [scope.memorySpaceId, scope.tableId, groupId]);
      return (keys.length === 1 ? index.equals(keys[0]!) : index.anyOf(keys)).toArray();
    }
    if (scope.tableId !== undefined && scope.recordId !== undefined) {
      return this.db.recordVectors
        .where("[memorySpaceId+tableId+recordId]")
        .equals([scope.memorySpaceId, scope.tableId, scope.recordId])
        .toArray();
    }
    if (scope.tableId !== undefined) {
      return this.db.recordVectors
        .where("[memorySpaceId+tableId]")
        .equals([scope.memorySpaceId, scope.tableId])
        .toArray();
    }
    const rows = this.db.recordVectors.where("memorySpaceId").equals(scope.memorySpaceId);
    return scope.recordId !== undefined
      ? rows.filter((row) => row.recordId === scope.recordId).toArray()
      : rows.toArray();
  }
  async deleteVectors(scope: VectorScope): Promise<void> {
    const rows = await this.listVectors(scope);
    await this.db.recordVectors.bulkDelete(rows.map((row) => row.id));
  }
  async saveSuppression(suppression: VectorSuppression): Promise<void> {
    await this.db.vectorSuppressions.put(suppression);
  }
  async getSuppression(id: string): Promise<VectorSuppression | undefined> {
    return this.db.vectorSuppressions.get(id);
  }
  async deleteSuppression(id: string): Promise<void> {
    await this.db.vectorSuppressions.delete(id);
  }
  async listSuppressions(): Promise<VectorSuppression[]> {
    return this.db.vectorSuppressions.toArray();
  }
  async deleteSuppressions(scope: VectorScope): Promise<void> {
    const rows = await this.db.vectorSuppressions
      .where("memorySpaceId")
      .equals(scope.memorySpaceId)
      .toArray();
    await this.db.vectorSuppressions.bulkDelete(
      rows
        .filter((row) => {
          const [, tableId, recordId] = row.id.split("\u0000");
          return (
            (scope.tableId === undefined || tableId === scope.tableId) &&
            (scope.recordId === undefined || recordId === scope.recordId)
          );
        })
        .map((row) => row.id),
    );
  }
}
