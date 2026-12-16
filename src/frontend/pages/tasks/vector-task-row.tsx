import { useState } from "react";
import { ChevronDown, ExternalLink } from "lucide-react";
import type { MemoryRecordId, MemoryTableId } from "../../../features/memory/index.ts";
import type { VectorTask } from "../../../features/vector-index/types.ts";
import { vectorTargetKey } from "../../../features/vector-index/vector-queue.ts";
import { canRetry, statusLabels, taskTime } from "../../models/tasks/vector-list-model.ts";
import { Button } from "../../primitives/button.tsx";
import { Badge } from "../../primitives/badge.tsx";
import { Checkbox } from "../../primitives/checkbox.tsx";
import { formatCompactTime, formatRecordTime } from "../../components/format-time.ts";
import { PageError } from "../../components/page-state.tsx";
import type { TasksSnapshot } from "./tasks-workspace.ts";

export interface VectorNavigation {
  onVectorEmbedding: () => void;
  onVectorRecord: (tableId: MemoryTableId, recordId: MemoryRecordId) => Promise<void>;
}

interface RowProps {
  task: VectorTask;
  state: TasksSnapshot;
  history: boolean;
  checked: boolean;
  onCheck: (checked: boolean) => void;
  onCancel: (ids: readonly string[]) => void;
  onRetry: (ids: readonly string[]) => void;
  onVectorRecord: VectorNavigation["onVectorRecord"];
}

function TaskDetails({
  task,
  state,
  history,
  onVectorRecord,
}: Pick<RowProps, "task" | "state" | "history" | "onVectorRecord">) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = state.context?.spaceId === task.memorySpaceId;
  const target = vectorTargetKey(task);
  const previous = history
    ? []
    : state.vectorHistory.filter((item) => item.id !== task.id && vectorTargetKey(item) === target);

  async function openRecord() {
    setOpening(true);
    setError(null);
    try {
      await onVectorRecord(task.tableId, task.recordId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setOpening(false);
    }
  }
  return (
    <div className="ste:space-y-2 ste:rounded-lg ste:bg-muted/50 ste:p-3 ste:text-xs ste:break-all">
      <p>
        {current ? state.context?.title : (task.spaceName ?? task.memorySpaceId)} ·{" "}
        {task.tableName ?? task.tableId}
      </p>
      <p>
        模型 {task.model}
        {task.dimensions ? ` · ${task.dimensions} 维` : ""}
      </p>
      <p>创建 {formatRecordTime(task.createdAt)}</p>
      {task.startedAt && <p>开始 {formatRecordTime(task.startedAt)}</p>}
      {task.endedAt && (
        <p>
          结束 {formatRecordTime(task.endedAt)} {taskTime(task)}
        </p>
      )}
      <p className="ste:font-medium">向量输入 · {task.input.length} 字符</p>
      <p className="ste:max-h-56 ste:overflow-y-auto ste:whitespace-pre-wrap ste:select-text">
        {task.input || "无内容"}
      </p>
      {current && (
        <Button
          size="sm"
          variant="outline"
          disabled={state.busy || opening}
          onClick={() => void openRecord()}
        >
          <ExternalLink />
          查看记录
        </Button>
      )}
      {error && <PageError title="无法打开记录" error={error} />}
      {previous.length > 0 && (
        <div className="ste:max-h-44 ste:space-y-2 ste:overflow-y-auto">
          <p className="ste:font-medium">同一分组的执行历史</p>
          {previous.map((item) => (
            <div key={item.id}>
              {formatRecordTime(item.endedAt ?? item.createdAt)} · {statusLabels[item.status]}
              {item.error ? ` · ${item.error}` : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function VectorTaskRow(props: RowProps) {
  const { task, state, history, checked, onCheck, onRetry, onCancel } = props;
  const [expanded, setExpanded] = useState(false);
  const current = state.context!.spaceId;
  const checking = state.vectorFeedback.some(
    (item) => item.id === task.id && item.status === "checking",
  );
  const elapsed = task.status === "running" ? taskTime(task) : null;
  const source = task.transientAttempts
    ? "自动重试"
    : task.retryOf
      ? "手动重试"
      : task.source === "automatic"
        ? "自动"
        : "手动";
  const label = task.recordDisplayText || task.recordId;
  return (
    <div
      data-vector-task={task.id}
      className="ste:min-w-0 ste:space-y-2 ste:px-4 ste:py-3 ste:break-all"
    >
      <div className="ste:flex ste:items-center ste:gap-3">
        {!history && (
          <Checkbox
            aria-label={`选择 ${label} ${task.groupName}`}
            checked={checked}
            disabled={state.busy}
            onCheckedChange={(value) => onCheck(value === true)}
          />
        )}
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          className="ste:flex ste:min-h-9 ste:min-w-0 ste:flex-1 ste:cursor-pointer ste:items-center ste:gap-2 ste:border-0 ste:bg-transparent ste:p-0 ste:text-left ste:text-sm ste:text-foreground ste:focus-visible:ring-2 ste:focus-visible:ring-ring"
        >
          <span className="ste:min-w-0 ste:flex-1">
            <span className="ste:block ste:font-medium">{label}</span>
            <span className="ste:block ste:text-xs ste:text-muted-foreground">
              {task.tableName ?? task.tableId} · {task.groupName}
            </span>
          </span>
          <Badge
            variant={
              task.status === "failed"
                ? "destructive"
                : task.status === "running"
                  ? "secondary"
                  : "outline"
            }
          >
            {task.requiresConfirmation && !history ? "待确认" : statusLabels[task.status]}
          </Badge>
          <ChevronDown
            className={
              expanded ? "ste:size-4 ste:shrink-0 ste:rotate-180" : "ste:size-4 ste:shrink-0"
            }
          />
        </button>
      </div>
      <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-x-2 ste:gap-y-1 ste:text-xs ste:text-muted-foreground">
        <span>
          {source} · {task.force ? "强制重算" : "补建"}
        </span>
        {(task.attempt ?? 1) > 1 && <span>第 {task.attempt} 次尝试</span>}
        <span>
          {elapsed
            ? `已用 ${elapsed}`
            : formatCompactTime(history ? (task.endedAt ?? task.createdAt) : task.createdAt)}
        </span>
      </div>
      {!history && task.successorId && <p>完成后再重算一次</p>}
      {!history && task.waitReason && (
        <p className="ste:text-xs ste:text-muted-foreground">{task.waitReason}</p>
      )}
      {task.error && <p className="ste:text-xs ste:text-destructive">{task.error}</p>}
      {expanded && <TaskDetails {...props} />}
      {!history && (
        <div className="ste:flex ste:flex-wrap ste:items-center ste:justify-end ste:gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={state.busy}
            onClick={() => onCancel([task.id])}
          >
            取消任务
          </Button>
          {canRetry(task, current) && (
            <Button
              size="sm"
              variant="outline"
              disabled={state.busy}
              onClick={() => onRetry([task.id])}
            >
              {checking ? "正在检查…" : task.requiresConfirmation ? "确认重发" : "重试"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
