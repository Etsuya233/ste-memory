import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, History, Pause, Play, X } from "lucide-react";
import type { VectorTask } from "../../../features/vector-index/types.ts";
import {
  activeStatuses,
  groupedTasks,
  statusLabels,
  taskTime,
  type VectorView,
} from "../../models/tasks/vector-list-model.ts";
import type { VectorFeedback } from "../../models/tasks/vector-feedback.ts";
import { ConfirmAction } from "../../components/confirmation.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import { Button } from "../../primitives/button.tsx";
import { cn } from "../../primitives/utils.ts";
import { VectorTaskList } from "./vector-task-list.tsx";
import type { VectorNavigation } from "./vector-task-row.tsx";
import type { TasksWorkspace, TasksSnapshot } from "./tasks-workspace.ts";

export type { VectorNavigation, VectorView };

interface QueueProps extends VectorNavigation {
  state: TasksSnapshot;
  workspace: TasksWorkspace;
  active: boolean;
  connected: boolean;
  view: VectorView | null;
  onView: (view: VectorView | null) => void;
}

const listButton =
  "ste:flex ste:min-h-12 ste:w-full ste:cursor-pointer ste:items-center ste:gap-2 ste:border-0 ste:bg-transparent ste:px-4 ste:py-2 ste:text-left ste:text-sm ste:text-foreground ste:hover:bg-muted/60 ste:focus-visible:ring-2 ste:focus-visible:ring-inset ste:focus-visible:ring-ring ste:disabled:opacity-50";

function GroupLink({
  label,
  tasks,
  disabled,
  onClick,
}: {
  label: string;
  tasks: readonly VectorTask[];
  disabled: boolean;
  onClick: () => void;
}) {
  const grouped = groupedTasks(tasks, "status");
  return (
    <button type="button" className={listButton} disabled={disabled} onClick={onClick}>
      <span className="ste:flex ste:min-w-0 ste:flex-1 ste:flex-wrap ste:items-center ste:justify-between ste:gap-x-3 ste:gap-y-1">
        <span className="ste:font-medium ste:break-all">{label}</span>
        <span className="ste:flex ste:flex-wrap ste:gap-x-2 ste:text-xs ste:text-muted-foreground">
          {activeStatuses.map(
            (status) =>
              grouped.has(status) && (
                <span
                  key={status}
                  className={status === "failed" ? "ste:text-destructive" : undefined}
                >
                  {statusLabels[status]} {grouped.get(status)!.length}
                </span>
              ),
          )}
        </span>
      </span>
      <ChevronRight className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
    </button>
  );
}

function Overview({
  state,
  onView,
  onRetry,
}: Pick<QueueProps, "state" | "onView"> & { onRetry: (ids: readonly string[]) => void }) {
  const current = state.context!.spaceId;
  const groups = groupedTasks(state.vectors, "memorySpaceId");
  const tasks = groups.get(current) ?? [];
  groups.delete(current);
  const failed = tasks.filter((task) => task.status === "failed");
  return (
    <>
      <div className="ste:grid ste:grid-cols-1 ste:items-start ste:gap-4 ste:@min-[710px]:grid-cols-2">
        <PageSection
          title="当前对话"
          action={
            <Button
              size="sm"
              variant="ghost"
              disabled={state.busy}
              onClick={() => onView({ spaceId: current })}
            >
              全部任务
              <ChevronRight />
            </Button>
          }
          bodyClassName="ste:p-0 ste:divide-y ste:divide-border"
        >
          {!state.loadError && tasks.length === 0 && (
            <p className="ste:px-4 ste:py-3 ste:text-muted-foreground">当前对话暂无待处理任务。</p>
          )}
          {Array.from(groupedTasks(tasks, "tableId"), ([id, items]) => (
            <GroupLink
              key={id}
              label={items[0]!.tableName ?? id}
              tasks={items}
              disabled={state.busy}
              onClick={() => onView({ spaceId: current, tableId: id })}
            />
          ))}
          {failed.length > 0 && (
            <div className="ste:flex ste:justify-end ste:px-4 ste:py-2">
              <Button
                size="sm"
                variant="outline"
                disabled={state.busy}
                onClick={() => onRetry(failed.map((task) => task.id))}
              >
                重试全部 {failed.length} 项
              </Button>
            </div>
          )}
        </PageSection>
        {groups.size > 0 && (
          <PageSection title="其他对话" bodyClassName="ste:p-0 ste:divide-y ste:divide-border">
            <p className="ste:px-4 ste:py-2 ste:text-xs ste:text-muted-foreground">
              在此查看或取消，打开对应对话后继续执行。
            </p>
            {Array.from(groups, ([id, items]) => (
              <GroupLink
                key={id}
                label={items[0]!.spaceName ?? `未知对话 · ${id}`}
                tasks={items}
                disabled={state.busy}
                onClick={() => onView({ spaceId: id })}
              />
            ))}
          </PageSection>
        )}
      </div>
      <button
        type="button"
        className={cn(listButton, "ste:rounded-xl ste:border ste:border-border")}
        disabled={state.busy}
        onClick={() => onView({ history: true })}
      >
        <History className="ste:size-4" />
        任务历史
        <ChevronRight className="ste:ml-auto ste:size-4" />
      </button>
    </>
  );
}

function QueueStatus({ state, workspace, connected, view, onView, onVectorEmbedding }: QueueProps) {
  const groups = groupedTasks(state.vectors, "status");
  const running = groups.get("running")?.[0];
  const waiting = groups.get("queued") ?? [];
  const current = waiting.filter((task) => task.memorySpaceId === state.context!.spaceId);
  const next = current.filter((task) => !task.requiresConfirmation);
  const paused = state.vectorQueuePaused;
  const draining = paused && !!running;
  const block = state.vectorBlock || (!connected ? "尚未配置向量连接" : null);
  const currentTask = running ?? (!paused && !block ? next[0] : undefined);
  const time = running && taskTime(running);
  const pending = current.length - next.length;
  const delaying = next.find((task) => task.retryAt && task.retryAt > Date.now());
  const elsewhere = waiting.length - current.length;
  const activeStatus = !view?.spaceId && !view?.history ? view?.status : undefined;
  return (
    <PageSection
      title="全局索引队列"
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={state.busy || draining}
          onClick={() => workspace.setVectorQueuePaused(!paused)}
        >
          {paused ? <Play /> : <Pause />}
          {draining ? "暂停中…" : paused ? "继续" : "暂停"}
        </Button>
      }
      bodyClassName="ste:space-y-3"
    >
      <div className="ste:grid ste:grid-cols-3 ste:gap-1" aria-label="本机全部对话">
        {activeStatuses.map((status) => {
          const count = groups.get(status)?.length ?? 0;
          return (
            <Button
              key={status}
              size="sm"
              className="ste:h-auto ste:flex-col ste:rounded-lg ste:px-1 ste:py-2"
              variant={activeStatus === status ? "secondary" : "ghost"}
              aria-pressed={activeStatus === status}
              aria-label={`${statusLabels[status]} ${count}`}
              disabled={state.busy}
              onClick={() => onView(activeStatus === status ? null : { status })}
            >
              <span
                className={cn(
                  "ste:text-xl ste:font-semibold ste:tabular-nums",
                  status === "failed" && count > 0 && "ste:text-destructive",
                )}
              >
                {count}
              </span>
              <span className="ste:text-xs ste:text-muted-foreground">{statusLabels[status]}</span>
            </Button>
          );
        })}
      </div>
      <div className="ste:space-y-1 ste:text-xs ste:break-all ste:text-muted-foreground">
        {paused && (
          <p role="status">{draining ? "等待当前请求结束" : "已暂停所有对话的索引请求"}</p>
        )}
        {currentTask && (
          <p className="ste:text-foreground">
            {running ? "运行中" : "下一项"} · {currentTask.tableName ?? currentTask.tableId} /{" "}
            {currentTask.recordDisplayText} / {currentTask.groupName}
            {time ? ` · 已用 ${time}` : ""}
          </p>
        )}
        {pending > 0 && <p>{pending} 项重算已中断，等待确认是否重发。</p>}
        {elsewhere > 0 && <p>{elsewhere} 项需打开对应对话后继续。</p>}
        {!state.loadError && !state.vectors.length && <p>本机队列已清空</p>}
      </div>
      {block && (
        <StatusNotice variant="destructive">
          <p className="ste:break-all">
            {block}
            {next.length > 0 ? ` · 当前对话有 ${next.length} 项等待恢复` : ""}
          </p>
          <div className="ste:flex ste:flex-wrap ste:gap-2">
            <Button size="sm" variant="outline" disabled={state.busy} onClick={onVectorEmbedding}>
              配置 Embedding
            </Button>
            {delaying ? (
              <Button
                size="sm"
                variant="outline"
                disabled={state.busy}
                onClick={() =>
                  onView({ spaceId: delaying.memorySpaceId, tableId: delaying.tableId })
                }
              >
                查看等待任务
              </Button>
            ) : (
              connected && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={state.busy || paused}
                  onClick={() => void workspace.resumeVectorQueue()}
                >
                  重新尝试
                </Button>
              )
            )}
          </div>
        </StatusNotice>
      )}
    </PageSection>
  );
}

const feedbackLabels: Record<VectorFeedback["status"], string> = {
  checking: "正在检查",
  queued: "已排队",
  running: "运行中",
  failed: "失败",
  succeeded: "已就绪",
  skipped: "未执行",
};

function Feedback({
  state,
  workspace,
  onView,
}: Pick<QueueProps, "state" | "workspace" | "onView">) {
  const feedback = state.vectorFeedback;
  if (!feedback.length) {
    return null;
  }
  function line(item: VectorFeedback) {
    return (
      <p key={item.id} className="ste:break-all">
        {item.label} · {item.message}
      </p>
    );
  }
  return (
    <PageSection
      title="本次重试"
      meta={<span className="ste:text-xs ste:text-muted-foreground">当前对话</span>}
      action={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="收起重试结果"
          disabled={state.busy}
          onClick={workspace.dismissVectorFeedback}
        >
          <X />
        </Button>
      }
      bodyClassName="ste:space-y-2"
    >
      <div role="status" className="ste:space-y-1">
        {feedback.length === 1
          ? line(feedback[0]!)
          : Object.entries(feedbackLabels).map(([key, title]) => {
              const group = feedback.filter((item) => item.status === key);
              return (
                group.length > 0 && (
                  <details key={key}>
                    <summary className="ste:cursor-pointer ste:py-1">
                      {title} {group.length} 项
                    </summary>
                    <div className="ste:max-h-44 ste:space-y-2 ste:overflow-auto ste:py-1 ste:text-xs">
                      {group.map(line)}
                    </div>
                  </details>
                )
              );
            })}
      </div>
      {feedback.some((item) => item.status === "succeeded") && (
        <Button
          size="sm"
          variant="outline"
          disabled={state.busy}
          onClick={() => onView({ history: true })}
        >
          查看历史
        </Button>
      )}
    </PageSection>
  );
}

type Confirmation =
  | { kind: "cancel"; ids: readonly string[]; count: number; spaces: number }
  | { kind: "retry"; ids: readonly string[] }
  | { kind: "clear" };

export function VectorQueue(props: QueueProps) {
  const { view, state, workspace, onView, onVectorRecord, active } = props;
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const progress = useRef<HTMLDivElement>(null);
  const revealFeedback = useRef(false);
  useEffect(() => {
    if (!active) {
      setConfirmation(null);
    }
  }, [active]);
  useLayoutEffect(() => {
    if (revealFeedback.current && state.vectorFeedback.length) {
      progress.current?.scrollIntoView({ block: "nearest" });
      revealFeedback.current = false;
    }
  }, [state.vectorFeedback]);
  function retry(ids: readonly string[]) {
    revealFeedback.current = true;
    return workspace.vectorAction(ids, "retry");
  }
  function requestRetry(ids: readonly string[]) {
    if (
      ids.length > 1 ||
      state.vectors.some((task) => task.requiresConfirmation && ids.includes(task.id))
    ) {
      setConfirmation({ kind: "retry", ids });
    } else {
      void retry(ids);
    }
  }
  function requestCancel(ids: readonly string[]) {
    // 确认期间队列仍会刷新，范围和强制后继以点击时的选择为准。
    const selected = new Set(ids);
    const rows = state.vectors.filter((task) => selected.has(task.id));
    setConfirmation({
      kind: "cancel",
      ids: rows.flatMap((row) => (row.successorId ? [row.successorId, row.id] : [row.id])),
      count: rows.length,
      spaces: groupedTasks(rows, "memorySpaceId").size,
    });
  }
  async function confirm() {
    if (!confirmation) {
      return;
    }
    const result = await (confirmation.kind === "clear"
      ? workspace.clearVectorHistory()
      : confirmation.kind === "cancel"
        ? workspace.vectorAction(confirmation.ids, "cancel")
        : retry(confirmation.ids));
    if (!result.ok) {
      throw new Error(result.error);
    }
  }
  const clear = confirmation?.kind === "clear";
  const resending = confirmation?.kind === "retry";
  if (!state.vectorsLoaded) {
    return state.loadError ? null : <StatusNotice>正在读取索引队列…</StatusNotice>;
  }
  return (
    <div className="ste:@container ste:space-y-4">
      <QueueStatus {...props} />
      <div ref={progress} className="ste:empty:hidden">
        <Feedback state={state} workspace={workspace} onView={onView} />
      </div>
      {view ? (
        <VectorTaskList
          key={JSON.stringify(view)}
          state={state}
          view={view}
          onShowAll={() => onView({})}
          workspace={workspace}
          onCancel={requestCancel}
          onRetry={requestRetry}
          onClear={() => setConfirmation({ kind: "clear" })}
          onVectorRecord={onVectorRecord}
        />
      ) : (
        <Overview state={state} onView={onView} onRetry={requestRetry} />
      )}
      <ConfirmAction
        open={active && !!confirmation}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmation(null);
          }
        }}
        title={clear ? "清空本机全部任务历史？" : resending ? "确认重新发送？" : "确认取消任务？"}
        description={
          !confirmation
            ? ""
            : clear
              ? "清除本机所有对话已结束的向量任务历史，保留待处理任务和已生成的向量。"
              : resending
                ? `将重新检查当前对话的 ${confirmation.ids.length} 项任务。已发送的请求可能已计费，重发可能产生额外费用。`
                : `将取消选中的 ${confirmation.count} 个向量任务，涉及 ${confirmation.spaces} 个对话。已生成的向量会保留，已发送的请求仍可能计费。`
        }
        cancelLabel={clear || resending ? "返回" : "继续运行"}
        confirmLabel={clear ? "清空历史" : resending ? "确认重试" : "确认取消任务"}
        destructive={!resending}
        onConfirm={confirm}
      />
    </div>
  );
}
