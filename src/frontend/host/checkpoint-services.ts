import type { SteMemoryRuntime } from "../../runtime.ts";
import type { CheckpointUiServices } from "../components/checkpoint-list.tsx";
import { createBackupFile, serializeBackupFile } from "../../features/backup/backup-codec.ts";
import { downloadTextFile } from "../../infrastructure/browser/download.ts";

export function createCheckpointServices(runtime: SteMemoryRuntime): CheckpointUiServices {
  return {
    service: runtime.checkpoints,
    exportFile: async (id) => {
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
