import type { MemoryRecordId, MemorySpaceId, MemoryTableId } from "../memory/index.ts";

export type VectorTaskStatus =
  "queued" | "running" | "succeeded" | "failed" | "obsolete" | "cancelled" | "interrupted";
export type VectorTaskSource = "manual" | "automatic";
export type VectorScope = {
  readonly memorySpaceId: MemorySpaceId;
  readonly tableId?: MemoryTableId;
  readonly recordId?: MemoryRecordId;
};
export type VectorListScope = VectorScope &
  (
    | { readonly groupIds?: undefined }
    | {
        readonly tableId: MemoryTableId;
        readonly recordId?: never;
        readonly groupIds: readonly string[];
      }
  );

export interface VectorEmbeddingProfile {
  readonly model: string;
  readonly version: string;
  readonly dimensions?: number;
  readonly maxInputChars: number;
}
export interface VectorEmbeddingPort {
  getProfile(): VectorEmbeddingProfile | null;
  embed(input: string, signal: AbortSignal): Promise<readonly number[]>;
}
export type VectorEmbeddingErrorCategory =
  "authentication" | "connection" | "capacity" | "input" | "other";
export class VectorEmbeddingRequestError extends Error {
  readonly category: VectorEmbeddingErrorCategory;
  readonly global: boolean;
  readonly transient: boolean;
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    category: VectorEmbeddingErrorCategory,
    global = false,
    transient = false,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "VectorEmbeddingRequestError";
    this.category = category;
    this.global = global;
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface VectorTask {
  readonly tableName?: string;
  readonly spaceName?: string;
  readonly retryOf?: string;
  readonly retryAt?: number;
  readonly transientAttempts?: number;
  readonly authenticationBlocked?: boolean;
  readonly requiresConfirmation?: boolean;
  readonly recoverable?: boolean;
  readonly dismissed?: boolean;
  readonly attempt?: number;
  /** 仅用于队列展示，指向正在运行的任务之后的强制重算。 */
  readonly successorId?: string;
  readonly id: string;
  readonly memorySpaceId: MemorySpaceId;
  readonly tableId: MemoryTableId;
  readonly recordId: MemoryRecordId;
  readonly recordDisplayText: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly fingerprint: string;
  readonly input: string;
  readonly model: string;
  readonly version: string;
  readonly dimensions: number;
  readonly source: VectorTaskSource;
  readonly force: boolean;
  readonly predecessorId: string | null;
  readonly status: VectorTaskStatus;
  readonly waitReason: string | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}
export interface RecordVector {
  readonly id: string;
  readonly memorySpaceId: MemorySpaceId;
  readonly tableId: MemoryTableId;
  readonly recordId: MemoryRecordId;
  readonly groupId: string;
  readonly fingerprint: string;
  readonly values: readonly number[];
  readonly model: string;
  readonly version: string;
  readonly updatedAt: string;
}
export interface VectorSuppression {
  readonly id: string;
  readonly memorySpaceId: MemorySpaceId;
  readonly fingerprint: string;
  readonly reason: "cancelled" | "failed" | "cleared";
}
export interface VectorTaskFilters {
  readonly memorySpaceId?: MemorySpaceId;
  readonly tableId?: MemoryTableId;
  readonly statuses?: readonly VectorTaskStatus[];
  readonly source?: VectorTaskSource;
  readonly search?: string;
  readonly offset?: number;
  readonly limit?: number;
}
export interface VectorTaskPage {
  readonly items: readonly VectorTask[];
  readonly total: number;
  readonly queued: number;
  readonly running: number;
  readonly blocked: number;
}
export interface VectorTableSummary {
  readonly records: number;
  readonly ready: number;
  readonly stale: number;
  readonly errors: number;
  readonly empty: number;
  readonly queued: number;
}
export type VectorSkipReason =
  | "ready"
  | "missing"
  | "configuration"
  | "empty"
  | "unavailable"
  | "disabled"
  | "changed"
  | "suppressed";
export interface VectorSubmissionResult {
  readonly taskId?: string;
  readonly reason?: VectorSkipReason;
  readonly skippedByReason?: Partial<Record<VectorSkipReason, number>>;
  readonly created: number;
  readonly reused: number;
  readonly promoted: number;
  readonly skipped: number;
}
export interface VectorPreview {
  readonly groupId: string;
  readonly groupName: string;
  readonly input: string;
  readonly fingerprint: string;
  readonly status: "ready" | "empty" | "too_long" | "unavailable" | "configuration_invalid";
  readonly error: string | null;
}
export interface VectorIndexRepository {
  saveTask(task: VectorTask): Promise<void>;
  getTask(id: string): Promise<VectorTask | undefined>;
  listTasks(scope?: Required<VectorScope>): Promise<VectorTask[]>;
  listQueued?(spaceId: MemorySpaceId): Promise<VectorTask[]>;
  deleteTasks(scope: VectorScope): Promise<void>;
  saveVector(vector: RecordVector): Promise<void>;
  getVector(id: string): Promise<RecordVector | undefined>;
  deleteVector(id: string): Promise<void>;
  listVectors(scope: VectorListScope): Promise<RecordVector[]>;
  deleteVectors(scope: VectorScope): Promise<void>;
  saveSuppression(suppression: VectorSuppression): Promise<void>;
  getSuppression(id: string): Promise<VectorSuppression | undefined>;
  deleteSuppression(id: string): Promise<void>;
  deleteSuppressions(scope: VectorScope): Promise<void>;
  listSuppressions(): Promise<VectorSuppression[]>;
}
