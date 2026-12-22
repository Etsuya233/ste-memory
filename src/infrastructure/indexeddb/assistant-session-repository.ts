import type {
  AssistantContext,
  AssistantSessionRepository,
  SavedConversation,
} from "../../features/query-chat/session-store.ts";
import type { MemorySpaceId } from "../../features/memory/index.ts";
import type { SteMemoryDatabase } from "./database.ts";
export class IndexedDbAssistantSessions implements AssistantSessionRepository {
  private readonly db: SteMemoryDatabase;
  constructor(db: SteMemoryDatabase) {
    this.db = db;
  }
  list({ chatKey, spaceId }: AssistantContext): Promise<SavedConversation[]> {
    return this.db.assistantSessions
      .where("[chatKey+spaceId]")
      .equals([chatKey, spaceId])
      .toArray();
  }
  async put(session: SavedConversation) {
    await this.db.assistantSessions.put(session);
  }
  async delete(id: string) {
    await this.db.assistantSessions.delete(id);
  }
  async clearSpace(spaceId: MemorySpaceId) {
    await this.db.assistantSessions.where("spaceId").equals(spaceId).delete();
  }
}
