import { CheckpointService } from "../../src/features/checkpoints/checkpoint-service.ts";
import { capturePrefix, projectMessages } from "../../src/features/checkpoints/checkpoint-codec.ts";
import {
  ChatSnapshotPersistence,
  type ChatFileTarget,
} from "../../src/features/chat-mirror/chat-snapshot-persistence.ts";
import { IndexedDbCheckpoints } from "../../src/infrastructure/indexeddb/checkpoint-repository.ts";
import { SteMemoryDatabase } from "../../src/infrastructure/indexeddb/database.ts";
import { createBackupFile, serializeBackupFile } from "../../src/features/backup/backup-codec.ts";
import { downloadTextFile } from "../../src/infrastructure/browser/download.ts";
import type { CheckpointUiServices } from "../../src/frontend/components/checkpoint-list.tsx";
import type { MemorySpaceBackup } from "../../src/features/backup/index.ts";
import type { CheckpointSettings } from "../../src/features/checkpoints/checkpoint-model.ts";
import type { RecordsContext } from "../../src/frontend/pages/records-workspace.ts";

/** 独立预览使用模拟聊天文件、独立 IndexedDB，仍运行真实压缩、目录与恢复确认。 */
export function createFrontendCheckpoints(options: {
  current: () => RecordsContext;
  read: () => MemorySpaceBackup;
  apply: (snapshot: MemorySpaceBackup) => Promise<void>;
  settings: () => CheckpointSettings;
}) {
  let identity = "";
  let generation = 0;
  let messageCount = 40;
  let failLocal = false;
  const db = new SteMemoryDatabase("ste-memory-checkpoints-preview");
  const local = new IndexedDbCheckpoints(db);
  const put = local.put.bind(local);
  local.put = async (point, retention) => {
    if (failLocal) {
      failLocal = false;
      throw new Error("预览模拟：本机存储配额不足");
    }
    await put(point, retention);
  };
  let metadata: Record<string, unknown> = {};
  const persistence = new ChatSnapshotPersistence(
    {
      read: async () => metadata.steMemoryMirror,
      restore: (_target, file, binding) => {
        metadata = { steMemory: binding, steMemoryMirror: file };
      },
      submit: async (_target, file, binding) => {
        metadata = { steMemory: binding, steMemoryMirror: file };
      },
      verify: async () => metadata,
    },
    () => "preview",
  );
  const target = (): ChatFileTarget => ({
    kind: "group",
    identity: options.current().chatKey,
    chatId: options.current().chatKey,
  });
  const messages = () =>
    projectMessages(
      Array.from({ length: messageCount }, (_, i) => ({
        mes: `预览剧情 ${i}`,
        name: i % 2 ? "用户" : "爱丽丝",
        is_user: i % 2 === 1,
      })),
    );
  function remember() {
    const unit = options.read();
    persistence.remember(target(), unit, {
      version: 2,
      spaceId: unit.space.id,
      chatIdentity: target().identity,
    });
  }
  function ensure() {
    const current = options.current().chatKey;
    if (identity !== current) {
      identity = current;
      generation++;
      remember();
      persistence.updatePrefix(identity, capturePrefix(messages()));
    }
  }
  const service = new CheckpointService({
    persistence,
    store: local,
    settings: options.settings,
    target,
    generation: () => generation,
    messages,
    assertWritable: () => {},
    createId: () => crypto.randomUUID(),
    now: () => new Date().toISOString(),
    restore: async (unit, prefix) => {
      await options.apply(unit);
      remember();
      persistence.updatePrefix(target().identity, prefix);
    },
  });
  const ui: CheckpointUiServices = {
    service: {
      list: (source) => {
        ensure();
        return service.list(source);
      },
      create: async (name) => {
        ensure();
        remember();
        await service.create(name);
      },
      retry: () => service.retry(),
      error: () => service.error(),
      canRetry: () => service.canRetry(),
      discardPending: () => service.discardPending(),
      contextKey: () => {
        ensure();
        return service.contextKey();
      },
      subscribe: service.subscribe,
      preview: (id, source) => service.preview(id, source),
      restore: (preview, branch) => service.restore(preview, branch),
      rename: (id, name) => service.rename(id, name),
      remove: (id) => service.remove(id),
      applyRetention: () => service.applyRetention(),
    },
    source: () => undefined,
    exportFile: async (id, raw = false) => {
      if (raw) {
        downloadTextFile(
          JSON.stringify(await service.exportRaw(id), null, 2),
          "ste-memory-checkpoint-preview.raw.json",
        );
        return;
      }
      const snapshot = await service.export(id);
      downloadTextFile(
        serializeBackupFile(
          createBackupFile({ spaces: [snapshot] }, "preview", new Date().toISOString()),
        ),
        "ste-memory-checkpoint-preview.json",
      );
    },
  };
  return {
    ui,
    service,
    failNextLocal: () => {
      failLocal = true;
    },
    setMessages: (count: number) => {
      messageCount = count;
    },
    state: () => persistence.checkpointState(target().identity),
  };
}
