import type { MemorySpaceId, MemoryTableId } from "../../features/memory/index.ts";
import type {
  SemanticVectorStore,
  VectorIndex,
  VectorRecord,
} from "../../features/semantic-retrieval/semantic-retrieval-service.ts";
import type { SteMemoryDatabase } from "./database.ts";

export class DexieSemanticVectorStore implements SemanticVectorStore {
  private readonly db: SteMemoryDatabase;
  constructor(db: SteMemoryDatabase) {
    this.db = db;
  }
  async list(spaceId: MemorySpaceId, tableId: MemoryTableId): Promise<readonly VectorRecord[]> {
    return this.db.memoryVectorRecords
      .where("[memorySpaceId+tableId]")
      .equals([spaceId, tableId])
      .toArray();
  }
  async put(record: VectorRecord): Promise<void> {
    await this.db.memoryVectorRecords.put(record);
  }
  async target(index: VectorIndex): Promise<void> {
    await this.db.memoryVectorIndexes.put(index);
  }
  async remove(
    spaceId: MemorySpaceId,
    tableId: MemoryTableId,
    recordIds: readonly string[],
  ): Promise<void> {
    await this.db.memoryVectorRecords.bulkDelete(recordIds.map((id) => [spaceId, tableId, id]));
  }
  async clear(spaceId: MemorySpaceId, tableId?: MemoryTableId): Promise<void> {
    await this.db.transaction(
      "rw",
      [this.db.memoryVectorRecords, this.db.memoryVectorIndexes],
      async () => {
        for (const table of [this.db.memoryVectorRecords, this.db.memoryVectorIndexes]) {
          if (tableId)
            await table.where("[memorySpaceId+tableId]").equals([spaceId, tableId]).delete();
          else await table.where("memorySpaceId").equals(spaceId).delete();
        }
      },
    );
  }
}
