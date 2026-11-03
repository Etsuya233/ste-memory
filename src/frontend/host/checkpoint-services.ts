import type { SteMemoryRuntime } from "../../runtime.ts";
import type { CheckpointUiServices } from "../components/checkpoint-list.tsx";
import { createBackupFile, serializeBackupFile } from "../../features/backup/backup-codec.ts";
import { downloadTextFile } from "../../infrastructure/browser/download.ts";
import { chatIdentityKey } from "../../features/chat-binding/chat-space-context.ts";

export function createCheckpointServices(runtime: SteMemoryRuntime): CheckpointUiServices {
  return {
    currentBranch: () => runtime.manager.previewCurrentBranch(),
    service: runtime.checkpoints,
    source: () => {
      const status = runtime.manager.getStatus();
      const identity = chatIdentityKey(runtime.adapter.getChatSnapshot());
      const state = identity && runtime.persistence.checkpointState(identity);
      return status?.kind === "branch-detected" && !status.calibration && state
        ? { identity: status.originalChatIdentity, lineageId: state.catalog.lineageId }
        : undefined;
    },
    exportFile: async (id, raw = false) => {
      if (raw) {
        downloadTextFile(
          JSON.stringify(await runtime.checkpoints.exportRaw(id), null, 2),
          `ste-memory-checkpoint-${id}.raw.json`,
        );
        return;
      }
      const snapshot = await runtime.checkpoints.export(id);
      const file = createBackupFile(
        { spaces: [snapshot] },
        runtime.version,
        new Date().toISOString(),
      );
      downloadTextFile(serializeBackupFile(file), `ste-memory-checkpoint-${id}.json`);
    },
  };
}
