import type { MemorySpaceBackup } from "../../features/backup/backup-file.ts";
import { decodeChatMirrorFile } from "../../features/chat-mirror/chat-mirror-codec.ts";
import { isChatSpaceBinding } from "./chat-adapter.ts";

type Metadata = Record<string, unknown>;
type Restore = (snapshot: MemorySpaceBackup, assertCurrent: () => void) => Promise<void>;

interface Registration {
  publish(data: Metadata, options?: { immediate: boolean; verify: boolean }): Promise<void>;
  dispose(): void;
}
interface StorageApi {
  version: number;
  register(adapter: {
    id: "ste-memory";
    keys: string[];
    summarize(data: Metadata): string;
    restore(data: Metadata, assertCurrent: () => void): Promise<void>;
  }): Registration;
}

function currentApi() {
  return (globalThis as typeof globalThis & { STE_STORAGE_API?: StorageApi }).STE_STORAGE_API;
}

function readBackup(data: Metadata) {
  const binding = data.steMemory;
  const file = decodeChatMirrorFile(data.steMemoryMirror);
  if (!isChatSpaceBinding(binding) || !file || file.spaceId !== binding.spaceId) {
    throw new Error("记忆备份损坏或空间绑定不一致，无法恢复");
  }
  return file.data;
}

/** 每个页面只注册一次。失去 Storage 后保留读取和导出，禁止改走宿主直写。 */
export class MemoryStorage {
  private readonly api = currentApi();
  private registration?: Registration;

  connect(restore: Restore): void {
    if (this.api?.version !== 1 || typeof this.api.register !== "function") {
      return;
    }
    this.registration = this.api.register({
      id: "ste-memory",
      keys: ["steMemory", "steMemoryMirror"],
      summarize: (data) => {
        if (!data.steMemory && !data.steMemoryMirror) {
          return "无记忆空间";
        }
        try {
          const unit = readBackup(data);
          return `${unit.tables.length} 张表，${unit.records.length} 条记录，${unit.floorLedger.length} 条楼层进度`;
        } catch {
          return "记忆快照无效或绑定不一致";
        }
      },
      restore: async (data, assertCurrent) => {
        assertCurrent();
        this.assertAvailable();
        await restore(readBackup(data), assertCurrent);
      },
    });
  }

  get unavailable(): string | undefined {
    if (
      this.api?.version !== 1 ||
      currentApi() !== this.api ||
      typeof this.registration?.publish !== "function"
    ) {
      return "记忆空间只读，请启用兼容的 ste-storage（API v1）并刷新页面";
    }
    return undefined;
  }

  assertAvailable(): void {
    const reason = this.unavailable;
    if (reason) {
      throw new Error(reason);
    }
  }

  publish(data: Metadata, options?: { immediate: boolean; verify: boolean }): Promise<void> {
    this.assertAvailable();
    return this.registration!.publish(data, options);
  }
}
