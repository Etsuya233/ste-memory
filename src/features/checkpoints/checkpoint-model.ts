import { Type } from "typebox";
import { assertSnapshotStructure } from "../memory-snapshot/snapshot-validation.ts";

export interface CheckpointSettings {
  readonly automatic: boolean;
  readonly floorInterval: number;
  readonly includeRevisionHistory: boolean;
  readonly chatRetention: number;
  readonly localRetention: number;
}
export const DEFAULT_CHECKPOINT_SETTINGS: CheckpointSettings = {
  automatic: true,
  floorInterval: 10,
  includeRevisionHistory: false,
  chatRetention: 5,
  localRetention: 50,
};
export const checkpointSettingsSchema = Type.Object({
  automatic: Type.Boolean(),
  floorInterval: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  includeRevisionHistory: Type.Boolean(),
  chatRetention: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  localRetention: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
});
export function parseCheckpointSettings(value: unknown): CheckpointSettings {
  const settings = value === undefined ? DEFAULT_CHECKPOINT_SETTINGS : value;
  assertSnapshotStructure(checkpointSettingsSchema, settings);
  return settings as CheckpointSettings;
}

export interface ChatPrefix {
  readonly version: 1;
  readonly length: number;
  readonly digest: string;
}
export interface CheckpointEntry {
  readonly id: string;
  readonly sequence: number;
  readonly createdAt: string;
  readonly reason: "manual" | "fill" | "initialization";
  readonly label: string | null;
  readonly includesRevisionHistory: boolean;
  readonly prefix: ChatPrefix;
  readonly snapshotHash: string;
  readonly processedFloors: readonly number[];
}
export interface CheckpointPayload {
  readonly encoding: "gzip-base64-v1";
  readonly schemaVersion: number;
  readonly data: string;
}
export interface CheckpointCatalog {
  readonly version: 1;
  readonly lineageId: string;
  readonly revision: number;
  readonly nextSequence: number;
  readonly entries: readonly CheckpointEntry[];
  readonly snapshots: Readonly<Record<string, CheckpointPayload>>;
  readonly automaticBaseline: readonly number[];
}
export interface CheckpointState {
  readonly prefix: ChatPrefix | null;
  readonly restoredFrom: string | null;
  readonly catalog: CheckpointCatalog;
}
const digestSchema = Type.String({ pattern: "^[a-f0-9]{64}$" });
const prefixSchema = Type.Object({
  version: Type.Literal(1),
  length: Type.Integer({ minimum: 0 }),
  digest: digestSchema,
});
const entrySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  sequence: Type.Integer({ minimum: 1 }),
  createdAt: Type.String(),
  reason: Type.Union([
    Type.Literal("manual"),
    Type.Literal("fill"),
    Type.Literal("initialization"),
  ]),
  label: Type.Union([Type.String(), Type.Null()]),
  includesRevisionHistory: Type.Boolean(),
  prefix: prefixSchema,
  snapshotHash: digestSchema,
  processedFloors: Type.Array(Type.Integer({ minimum: 0 })),
});
export const checkpointStateSchema = Type.Object({
  prefix: Type.Union([prefixSchema, Type.Null()]),
  restoredFrom: Type.Union([Type.String(), Type.Null()]),
  catalog: Type.Object({
    version: Type.Literal(1),
    lineageId: Type.String({ minLength: 1 }),
    revision: Type.Integer({ minimum: 0 }),
    nextSequence: Type.Integer({ minimum: 1 }),
    entries: Type.Array(entrySchema),
    snapshots: Type.Record(
      digestSchema,
      Type.Object({
        encoding: Type.Literal("gzip-base64-v1"),
        schemaVersion: Type.Integer({ minimum: 1 }),
        data: Type.String(),
      }),
    ),
    automaticBaseline: Type.Array(Type.Integer({ minimum: 0 })),
  }),
});
export function emptyCheckpointState(lineageId: string): CheckpointState {
  return {
    prefix: null,
    restoredFrom: null,
    catalog: {
      version: 1,
      lineageId,
      revision: 0,
      nextSequence: 1,
      entries: [],
      snapshots: {},
      automaticBaseline: [],
    },
  };
}
export function validateCheckpointState(value: unknown): asserts value is CheckpointState {
  assertSnapshotStructure(checkpointStateSchema, value);
  const state = value as CheckpointState;
  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const entry of state.catalog.entries) {
    if (
      ids.has(entry.id) ||
      sequences.has(entry.sequence) ||
      entry.sequence >= state.catalog.nextSequence ||
      !state.catalog.snapshots[entry.snapshotHash]
    ) {
      throw new Error("回溯点目录身份、序号或载荷引用损坏，原始数据已保留");
    }
    ids.add(entry.id);
    sequences.add(entry.sequence);
  }
}
export function retainCheckpoints(catalog: CheckpointCatalog, count: number): CheckpointCatalog {
  const entries = [...catalog.entries]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(count === 0 ? catalog.entries.length : -count);
  const hashes = new Set(entries.map((entry) => entry.snapshotHash));
  return {
    ...catalog,
    entries,
    snapshots: Object.fromEntries(
      Object.entries(catalog.snapshots).filter(([hash]) => hashes.has(hash)),
    ),
  };
}
