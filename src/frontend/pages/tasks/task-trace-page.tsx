import { memo, useCallback, useState, useSyncExternalStore } from "react";
import { MessageScroller } from "@shadcn/react/message-scroller";
import {
  ArrowDown,
  Check,
  ChevronRight,
  LoaderCircle,
  MessageCircleMore,
  ScrollText,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { fillTaskActions, type FillTaskView } from "../../../features/fill-tasks/fill-task.ts";
import type { FillTaskTrace, FillTraceTurn } from "../../../features/fill-tasks/fill-task-trace.ts";
import type { AgentSegment } from "../../../features/agent/agent-segments.ts";
import { formatCompactTime } from "../../components/format-time.ts";
import { PageFooter, PageHeader, type PageControls } from "../../components/page-layout.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import {
  fillBatchLabel,
  fillToolLabel,
  fillTraceSummary,
  taskRangeText,
  taskStatusViewModel,
} from "../../models/tasks/task-panel-model.ts";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../../primitives/alert-dialog.tsx";
import { Badge } from "../../primitives/badge.tsx";
import { Button } from "../../primitives/button.tsx";
import { Trace, TraceIcon, TraceLine, TraceTitle } from "../../primitives/trace.tsx";
import { markdownComponents, ToolDetail, toolSummary } from "../query/query-message.tsx";
import { TaskProgressBar } from "./task-progress.tsx";
import type { TasksWorkspace } from "./tasks-workspace.ts";

interface TaskProps {
  task: FillTaskView;
  workspace: TasksWorkspace;
  busy: boolean;
  onCancel: (task: FillTaskView) => void;
  onOpenLog: (key: string, summary?: string) => void;
}

type OpenTrace = { onOpenTrace: (task: FillTaskView) => void };

export function TraceButton({ task, onOpenTrace }: Pick<TaskProps, "task"> & OpenTrace) {
  return (
    <Button
      variant="outline"
      size="sm"
      data-action="open-task-trace"
      data-task-key={task.runId}
      onClick={() => onOpenTrace(task)}
    >
      查看过程
    </Button>
  );
}

function LogButton({
  task,
  onOpenLog,
  compact,
}: Pick<TaskProps, "task" | "onOpenLog"> & { compact?: boolean }) {
  return (
    <Button
      variant="ghost"
      size={compact ? "icon" : "sm"}
      aria-label="查看日志"
      title="查看日志"
      data-action="open-task-log"
      data-task-key={task.runId}
      onClick={() =>
        onOpenLog(task.runId, `${taskRangeText(task)} · ${taskStatusViewModel(task).label}`)
      }
    >
      {compact ? <ScrollText /> : "查看日志"}
    </Button>
  );
}

function RunningActions({ task, workspace, busy, onCancel }: TaskProps) {
  return (
    <div className="ste:ml-auto ste:flex ste:gap-1">
      <Button
        variant="destructive"
        size="sm"
        disabled={busy || !fillTaskActions(task).cancel.allowed}
        data-action="cancel-task"
        data-task-key={task.runId}
        onClick={() => onCancel(task)}
      >
        取消任务
      </Button>
      {task.retryState?.mode === "manual" && (
        <Button
          size="sm"
          disabled={busy}
          data-action="retry-current-request"
          data-task-key={task.runId}
          onClick={() => void workspace.retryCurrentRequest(task.runId)}
        >
          立即重试
        </Button>
      )}
    </div>
  );
}

function ExecutionStatus({ task, trace }: { task: FillTaskView; trace?: FillTaskTrace }) {
  const status = taskStatusViewModel(task);
  const elapsed = trace
    ? Math.max(0, Math.floor(((trace.finishedAt ?? Date.now()) - trace.startedAt) / 1000))
    : undefined;
  return (
    <>
      <div className="ste:flex ste:min-w-0 ste:flex-wrap ste:items-center ste:gap-2">
        <Badge variant={task.status === "failed" ? "destructive" : "secondary"}>
          {status.label}
        </Badge>
        <span className="ste:text-sm ste:font-medium">{taskRangeText(task)}</span>
        {elapsed !== undefined && (
          <span className="ste:ml-auto ste:text-xs ste:text-muted-foreground ste:tabular-nums">
            {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
          </span>
        )}
      </div>
      <TaskProgressBar task={task} />
      {task.status === "running" && (
        <p className="ste:break-words ste:text-xs ste:text-muted-foreground">
          {fillTraceSummary(task, trace)}
        </p>
      )}
    </>
  );
}

export function RunningTask(props: TaskProps & OpenTrace) {
  const { task, workspace } = props;
  const trace = useSyncExternalStore(workspace.subscribeTrace, () =>
    workspace.getTrace(task.runId),
  );
  return (
    <div className="ste:flex ste:flex-col ste:gap-2 ste:border-b ste:border-border ste:pb-3">
      <ExecutionStatus task={task} trace={trace} />
      {task.retryState && (
        <p role="status" className="ste:break-words ste:text-xs ste:text-destructive">
          {taskStatusViewModel(task).detail}
        </p>
      )}
      <p className="ste:text-xs ste:text-muted-foreground">
        {task.kind === "floor" && `每批 ${task.blockSize} 层 · `}
        {task.automatic ? "自动" : "手动"} · {formatCompactTime(task.createdAt)}
      </p>
      <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-1">
        <TraceButton {...props} />
        <LogButton {...props} />
        <RunningActions {...props} />
      </div>
    </div>
  );
}

export function TaskTracePage(
  props: TaskProps & {
    controls: PageControls;
    error: string | null;
    onBack: () => void;
  },
) {
  const { task, workspace, controls, busy, error, onBack } = props;
  const subscribe = useCallback(
    (listener: () => void) => workspace.subscribeTrace(listener, task.runId),
    [workspace, task.runId],
  );
  const trace = useSyncExternalStore(subscribe, () => workspace.getTrace(task.runId));
  const running = task.status === "running";
  const latest = trace?.batches.at(-1)?.turns.at(-1);
  const detail = task.retryState || !running ? taskStatusViewModel(task).detail : "";
  return (
    <section
      data-action="task-trace"
      data-task-key={task.runId}
      className="ste:flex ste:h-full ste:min-h-0 ste:min-w-0 ste:flex-col"
    >
      <PageHeader
        {...controls}
        title="执行过程"
        onBack={onBack}
        backLabel="返回任务"
        busy={busy}
        actions={<LogButton {...props} compact />}
      />
      <div className="ste:flex ste:flex-col ste:gap-2 ste:border-b ste:border-border ste:px-4 ste:py-3">
        <ExecutionStatus task={task} trace={trace} />
      </div>
      <MessageScroller.Provider autoScroll defaultScrollPosition="end">
        <MessageScroller.Root className="ste:relative ste:flex ste:min-h-0 ste:flex-1 ste:flex-col ste:overflow-hidden">
          <MessageScroller.Viewport
            aria-label="填表执行过程"
            data-action="task-transcript"
            className="ste:min-h-0 ste:flex-1 ste:overflow-y-auto ste:overscroll-contain ste:data-pending-scroll:invisible"
          >
            <MessageScroller.Content className="ste:mx-auto ste:flex ste:min-h-full ste:w-full ste:min-w-0 ste:max-w-3xl ste:flex-col ste:gap-4 ste:p-4">
              {trace?.batches.length ? (
                trace.batches.map((batch) => (
                  <MessageScroller.Item
                    messageId={String(batch.batch)}
                    key={batch.batch}
                    data-trace-batch={batch.batch}
                    className="ste:flex ste:min-w-0 ste:flex-col ste:gap-4"
                  >
                    <h2 className="ste:flex ste:items-center ste:gap-2 ste:text-xs ste:font-medium ste:text-muted-foreground ste:before:h-px ste:before:flex-1 ste:before:bg-border ste:after:h-px ste:after:flex-1 ste:after:bg-border">
                      {fillBatchLabel(task, batch.batch)}
                      {task.kind === "floor" && ` · #${batch.from}–#${batch.to}`}
                    </h2>
                    {batch.turns.map((turn) => (
                      <Turn
                        key={`${turn.turn}-${turn.attempt}`}
                        turn={turn}
                        active={running && !task.retryState && !trace.finishedAt && turn === latest}
                        error={
                          turn === latest && turn.error && detail.includes(turn.error)
                            ? undefined
                            : turn.error
                        }
                      />
                    ))}
                  </MessageScroller.Item>
                ))
              ) : (
                <MessageScroller.Item messageId="empty">
                  <p role="status" className="ste:text-sm ste:text-muted-foreground">
                    {running ? "正在准备填表…" : "本次执行过程已不可用，请查看日志。"}
                  </p>
                </MessageScroller.Item>
              )}
              {detail && (
                <MessageScroller.Item messageId="detail">
                  <StatusNotice variant="destructive">{detail}</StatusNotice>
                </MessageScroller.Item>
              )}
            </MessageScroller.Content>
          </MessageScroller.Viewport>
          <MessageScroller.Button
            render={<Button variant="outline" size="sm" />}
            data-action="task-latest"
            className="ste:absolute ste:bottom-3 ste:left-1/2 ste:z-10 ste:-translate-x-1/2 ste:shadow-md ste:data-[active=false]:hidden"
          >
            <ArrowDown data-icon="inline-start" />
            回到底部
          </MessageScroller.Button>
        </MessageScroller.Root>
      </MessageScroller.Provider>
      {error && <StatusNotice variant="destructive">{error}</StatusNotice>}
      {running && (
        <PageFooter className="ste:flex-wrap ste:justify-end ste:gap-2">
          {task.retryState?.mode === "manual" && (
            <p className="ste:mr-auto ste:text-xs ste:text-muted-foreground">
              当前进度已保留，本批尚未提交。
            </p>
          )}
          <RunningActions {...props} />
        </PageFooter>
      )}
    </section>
  );
}

const Turn = memo(function Turn({
  turn,
  active,
  error,
}: {
  turn: FillTraceTurn;
  active: boolean;
  error?: string;
}) {
  return (
    <Trace data-trace-turn={turn.turn}>
      <h3 className="ste:text-xs ste:font-medium ste:text-muted-foreground">
        第 {turn.turn} 轮{turn.attempt > 1 && ` · 第 ${turn.attempt} 次尝试`}
      </h3>
      {turn.segments.map((segment, index) => (
        <Segment key={index} segment={segment} active={active && !turn.error} />
      ))}
      {error && <p className="ste:text-xs ste:break-words ste:text-destructive">{error}</p>}
    </Trace>
  );
});

const Segment = memo(function Segment({
  segment,
  active,
}: {
  segment: AgentSegment;
  active: boolean;
}) {
  if (segment.kind === "thinking") {
    return (
      <div data-trace-segment="thinking">
        <TraceLine>
          <TraceIcon>
            <MessageCircleMore />
          </TraceIcon>
          <TraceTitle>思考过程</TraceTitle>
        </TraceLine>
        <p className="ste:mt-2 ste:ml-2 ste:border-l ste:pl-4 ste:text-xs ste:leading-relaxed ste:whitespace-pre-wrap ste:break-words ste:text-muted-foreground">
          {segment.text}
        </p>
      </div>
    );
  }
  if (segment.kind === "text") {
    return (
      <div
        data-trace-segment="text"
        className="ste:flex ste:min-w-0 ste:flex-col ste:gap-3 ste:text-sm ste:break-words"
      >
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {segment.text}
        </ReactMarkdown>
      </div>
    );
  }
  return <ToolStep segment={segment} active={active} />;
});

function ToolStep({
  segment,
  active,
}: {
  segment: Extract<AgentSegment, { kind: "tool" }>;
  active: boolean;
}) {
  const [copyError, setCopyError] = useState<string | null>(null);
  const running = segment.running && active;
  const failed = segment.isError || (segment.running && !active);
  const summary = running
    ? "执行中"
    : segment.isError
      ? "执行失败"
      : failed
        ? "已中断"
        : toolSummary(segment);
  return (
    <AlertDialog onOpenChange={() => setCopyError(null)}>
      <AlertDialogTrigger
        data-action="task-tool-detail"
        data-trace-segment="tool"
        className="ste:flex ste:w-fit ste:max-w-full ste:min-w-0 ste:cursor-pointer ste:items-center ste:gap-1 ste:rounded-lg ste:border-0 ste:bg-transparent ste:px-0 ste:py-1 ste:text-left ste:text-muted-foreground ste:outline-none ste:focus-visible:ring-3 ste:focus-visible:ring-ring/30"
      >
        <TraceLine status={failed ? "error" : running ? "running" : undefined}>
          <TraceIcon>
            {running ? (
              <LoaderCircle className="ste:motion-safe:animate-spin" />
            ) : failed ? (
              <X />
            ) : (
              <Check />
            )}
          </TraceIcon>
          <TraceTitle>
            {fillToolLabel(segment)}
            {summary && ` · ${summary}`}
          </TraceTitle>
          <TraceIcon>
            <ChevronRight />
          </TraceIcon>
        </TraceLine>
      </AlertDialogTrigger>
      <AlertDialogContent className="ste:max-h-[85dvh] ste:grid-cols-[minmax(0,1fr)] ste:grid-rows-[auto_minmax(0,1fr)_auto] ste:gap-3">
        <AlertDialogTitle className="ste:break-words">{fillToolLabel(segment)}</AlertDialogTitle>
        <div className="ste:min-h-0 ste:overflow-y-auto ste:overscroll-contain">
          <ToolDetail segment={segment} onCopyError={setCopyError} />
          {copyError && <StatusNotice variant="destructive">复制失败：{copyError}</StatusNotice>}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>关闭</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
