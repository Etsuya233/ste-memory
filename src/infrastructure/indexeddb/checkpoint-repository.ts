import type {
  CheckpointStore,
  LocalCheckpoint,
} from "../../features/checkpoints/checkpoint-store.ts";
import type { SteMemoryDatabase } from "./database.ts";

/** 回溯点以聊天文件归属保存，空间退休不清理这张独立集合。 */
export class IndexedDbCheckpoints implements CheckpointStore {
  private readonly db: SteMemoryDatabase;
  constructor(db: SteMemoryDatabase) {
    this.db = db;
  }
  list(identity: string): Promise<LocalCheckpoint[]> {
    return this.db.memoryCheckpoints.where("chatIdentity").equals(identity).sortBy("sequence");
  }
  async put(point: LocalCheckpoint, retention: number): Promise<void> {
    await this.db.transaction("rw", this.db.memoryCheckpoints, async () => {
      await this.db.memoryCheckpoints.put(point);
      const entries = await this.list(point.chatIdentity);
      await this.db.memoryCheckpoints.bulkDelete(
        entries.slice(0, Math.max(0, entries.length - retention)).map((entry) => entry.key),
      );
    });
  }
  async remove(identity: string, id: string): Promise<void> {
    await this.db.memoryCheckpoints.delete(JSON.stringify([identity, id]));
  }
  async rename(identity: string, id: string, label: string | null): Promise<void> {
    const key = JSON.stringify([identity, id]);
    await this.db.transaction("rw", this.db.memoryCheckpoints, async () => {
      const point = await this.db.memoryCheckpoints.get(key);
      if (point) {
        await this.db.memoryCheckpoints.put({ ...point, entry: { ...point.entry, label } });
      }
    });
  }
  async prune(retention: number): Promise<void> {
    await this.db.transaction("rw", this.db.memoryCheckpoints, async () => {
      const entries = await this.db.memoryCheckpoints.toArray();
      const byChat = Map.groupBy(entries, (point) => point.chatIdentity);
      for (const points of byChat.values()) {
        points.sort((a, b) => a.sequence - b.sequence);
        await this.db.memoryCheckpoints.bulkDelete(
          points.slice(0, Math.max(0, points.length - retention)).map((point) => point.key),
        );
      }
    });
  }
}
