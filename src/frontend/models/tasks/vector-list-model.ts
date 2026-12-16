import type { MemorySpaceId, MemoryTableId } from "../../../features/memory/index.ts";
import type {
  VectorTask,
  VectorTaskStatus,
  VectorTaskSource,
} from "../../../features/vector-index/types.ts";

export const activeStatuses = ["running", "queued", "failed"] as const;
export const historyStatuses = [
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
  "obsolete",
] as const;
export const statusLabels: Record<VectorTaskStatus, string> = {
  queued: "等待中",
  running: "运行中",
  failed: "失败",
  succeeded: "已完成",
  cancelled: "已取消",
  obsolete: "已过期",
  interrupted: "已中断",
};
export interface VectorView {
  history?: boolean;
  spaceId?: MemorySpaceId;
  tableId?: MemoryTableId;
  status?: VectorTaskStatus;
}
export interface VectorFilters {
  status: VectorTaskStatus | "";
  source: VectorTaskSource | "";
  search: string;
  tableId: string;
}

export function groupedTasks<K extends "memorySpaceId" | "tableId" | "status">(
  tasks: readonly VectorTask[],
  by: K,
) {
  const groups = new Map<VectorTask[K], VectorTask[]>();
  for (const task of tasks) {
    const key = task[by];
    const items = groups.get(key);
    if (items) {
      items.push(task);
    } else {
      groups.set(key, [task]);
    }
  }
  return groups;
}

export function vectorMatches(tasks: readonly VectorTask[], filters: VectorFilters) {
  const query = filters.search.trim().toLocaleLowerCase();
  return tasks.filter(
    (task) =>
      (!filters.status || task.status === filters.status) &&
      (!filters.source || task.source === filters.source) &&
      (!filters.tableId || task.tableId === filters.tableId) &&
      (!query ||
        [task.recordDisplayText, task.groupName, task.tableName, task.spaceName].some((text) =>
          text?.toLocaleLowerCase().includes(query),
        )),
  );
}

export function canRetry(task: VectorTask, current: MemorySpaceId) {
  return (
    task.memorySpaceId === current &&
    (task.status === "failed" || task.requiresConfirmation === true)
  );
}

export function taskTime(task: VectorTask) {
  if (!task.startedAt) {
    return null;
  }
  const elapsed =
    (task.endedAt ? Date.parse(task.endedAt) : Date.now()) - Date.parse(task.startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? `${Math.floor(elapsed / 1000)} 秒` : null;
}
