import type { CheckpointEntry, CheckpointPayload } from "./checkpoint-model.ts";
import type { ChatFileTarget } from "../chat-mirror/chat-snapshot-persistence.ts";

export interface LocalCheckpoint {
  readonly key: string;
  readonly chatIdentity: string;
  readonly source: ChatFileTarget;
  readonly lineageId: string;
  readonly sequence: number;
  readonly entry: CheckpointEntry;
  readonly schemaVersion: number;
  readonly binary: Uint8Array<ArrayBuffer>;
}
export interface CheckpointStore {
  list(identity: string): Promise<readonly LocalCheckpoint[]>;
  put(point: LocalCheckpoint, retention: number): Promise<void>;
  remove(identity: string, id: string): Promise<void>;
  rename(identity: string, id: string, label: string | null): Promise<void>;
  prune(retention: number): Promise<void>;
}
export function localCheckpointPayload(point: LocalCheckpoint): CheckpointPayload {
  let text = "";
  for (const byte of point.binary) {
    text += String.fromCharCode(byte);
  }
  return { encoding: "gzip-base64-v1", schemaVersion: point.schemaVersion, data: btoa(text) };
}
