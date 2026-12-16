import type { MemorySpaceId } from "../memory/index.ts";
import type { VectorTask } from "./types.ts";

export function vectorTargetKey(task: VectorTask): string {
  return JSON.stringify([task.memorySpaceId, task.tableId, task.recordId, task.groupId]);
}

/** 取消和进度跟踪只跟随同次请求的自动重试，手动重试是一次新操作。 */
export function automaticRetryLookup(tasks: readonly VectorTask[]) {
  const successors = new Map(
    tasks
      .filter((task) => task.transientAttempts && task.retryOf)
      .map((task) => [task.retryOf, task]),
  );
  return (task: VectorTask) => {
    let next = successors.get(task.id);
    while (
      next &&
      next.fingerprint === task.fingerprint &&
      (next.transientAttempts ?? 0) > (task.transientAttempts ?? 0)
    ) {
      task = next;
      next = successors.get(task.id);
    }
    return task;
  };
}

function priority(task: VectorTask): number {
  if (task.requiresConfirmation) {
    return 3;
  }
  if (task.retryOf && task.source === "manual" && !task.transientAttempts) {
    return 0;
  }
  return task.source === "manual" ? 1 : 2;
}

export function compareQueued(a: VectorTask, b: VectorTask): number {
  return (
    priority(a) - priority(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
}

export function isVectorHistory(task: VectorTask): boolean {
  if (task.status === "failed") {
    return !!task.dismissed;
  }
  if (task.status === "interrupted" && task.recoverable && !task.dismissed) {
    return false;
  }
  return task.status !== "running" && task.status !== "queued";
}

function rank(task: VectorTask) {
  return task.status === "running" ? 0 : task.status === "queued" ? 1 : 2;
}

/** 历史按结束时间排列。每个目标只展示一行，强制后继附在运行项上。 */
export function projectVectorQueue(tasks: readonly VectorTask[], current: MemorySpaceId) {
  const history: VectorTask[] = [];
  const active = new Map<string, VectorTask>();
  const latest = new Map<string, VectorTask>();
  const attempts = new Map<string, number>();
  const sorted = [...tasks].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  for (const item of sorted) {
    const key = vectorTargetKey(item);
    const previous = latest.get(key);
    const attempt =
      item.attempt ??
      (item.retryOf
        ? (attempts.get(item.retryOf) ?? 1) + 1
        : previous?.status === "failed" && previous.fingerprint === item.fingerprint
          ? (previous.attempt ?? 1) + 1
          : 1);
    const task: VectorTask =
      item.status === "interrupted" && item.recoverable && !item.dismissed
        ? {
            ...item,
            attempt,
            status: "queued",
            requiresConfirmation: item.force && (!!item.startedAt || item.requiresConfirmation),
            waitReason: item.memorySpaceId === current ? "正在核对中断任务" : "打开对应对话后继续",
          }
        : { ...item, attempt };
    attempts.set(task.id, attempt);
    latest.set(key, task);
    if (task.status === "running" || task.status === "queued") {
      const other = active.get(key);
      if (other?.status === "running" && task.predecessorId === other.id) {
        active.set(key, { ...other, successorId: task.id });
      } else if (task.status === "running" && other?.predecessorId === task.id) {
        active.set(key, { ...task, successorId: other.id });
      } else if (other?.status !== "running") {
        active.set(key, task);
      }
    } else if (isVectorHistory(task)) {
      history.push(task);
    }
  }
  for (const task of sorted) {
    if (task.status !== "failed" || task.dismissed) {
      continue;
    }
    const key = vectorTargetKey(task);
    const last = latest.get(key)!;
    if (last.id === task.id && !active.has(key)) {
      active.set(key, last);
    } else {
      history.push({ ...task, attempt: attempts.get(task.id) });
    }
  }
  const vectors = [...active.values()].sort(
    (a, b) =>
      Number(b.memorySpaceId === current) - Number(a.memorySpaceId === current) ||
      a.memorySpaceId.localeCompare(b.memorySpaceId) ||
      rank(a) - rank(b) ||
      compareQueued(a, b),
  );
  history.sort(
    (a, b) =>
      (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt) ||
      b.id.localeCompare(a.id),
  );
  return { vectors, vectorHistory: history };
}
