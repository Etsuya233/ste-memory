import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { ChevronDown, ListTodo } from "lucide-react";
import type { FillTaskView, FloorFillStatus } from "../../../features/fill-tasks/fill-task.ts";
import { fillTaskActions } from "../../../features/fill-tasks/fill-task.ts";
import type { SettingsService } from "../../../features/settings/settings-service.ts";
import type { VectorTaskStatus } from "../../../features/vector-index/types.ts";
import { Button } from "../../primitives/button.tsx";
import { Badge } from "../../primitives/badge.tsx";
import { Checkbox } from "../../primitives/checkbox.tsx";
import { Field, FieldGroup, FieldLabel } from "../../primitives/field.tsx";
import { Item, ItemActions, ItemContent, ItemGroup, ItemMedia } from "../../primitives/item.tsx";
import { Input } from "../../primitives/input.tsx";
import { NativeSelect } from "../../primitives/native-select.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../primitives/tabs.tsx";
import { Textarea } from "../../primitives/textarea.tsx";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "../../primitives/accordion.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { usePageScroll } from "../../components/use-page-scroll.ts";
import { formatCompactTime } from "../../components/format-time.ts";
import {
  buildCoverageViewModel,
  validateFloorRange,
  validateBlockSize,
  taskRangeText,
  taskStatusViewModel,
  unprocessedRanges,
} from "../../models/tasks/task-panel-model.ts";
import { PageContent, PageHeader, type PageControls } from "../../components/page-layout.tsx";
import { PageEmpty, PageError, StatusNotice } from "../../components/page-state.tsx";
import {
  ConfirmAction,
  usePageLeave,
  type RegisterLeaveGuard,
} from "../../components/confirmation.tsx";
import type { FillSubmitSummary } from "./task-submit-summary.ts";
import {
  agentPresetLabel,
  buildFillSubmitSummary,
  cleaningRuleLabel,
  isCleaningRuleDisabled,
} from "./task-submit-summary.ts";
import { CoverageBar } from "./task-progress.tsx";
import { RunningTask, TaskTracePage, TraceButton } from "./task-trace-page.tsx";
import { TaskChatConfig } from "./task-chat-config.tsx";
import type { AutoFillServices } from "./auto-fill-overrides.tsx";
import { AutoFillOverrides } from "./auto-fill-overrides.tsx";
import type { TasksSnapshot, TasksWorkspace } from "./tasks-workspace.ts";

const vectorLabels: Record<VectorTaskStatus, string> = {
  queued: "等待中",
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  obsolete: "已过期",
  cancelled: "已取消",
  interrupted: "已中断",
};
const autoFillModeLabels = { off: "关闭", remind: "仅提醒", auto: "自动填表" } as const;

interface TasksPageProps {
  workspace: TasksWorkspace;
  autoFill: AutoFillServices;
  settings: Pick<SettingsService, "read">;
  onOpenLog: (key: string, summary?: string) => void;
  controls: PageControls;
  registerLeaveGuard?: RegisterLeaveGuard;
  active?: boolean;
  writeBlockReason?: string;
}

export function TasksPage(props: TasksPageProps) {
  const [overrides, setOverrides] = useState(false);
  return overrides ? (
    <AutoFillOverrides {...props} onBack={() => setOverrides(false)} />
  ) : (
    <TasksMain {...props} onAutoFill={() => setOverrides(true)} />
  );
}

function fillRangeHint(total: number, range: { from: string; to: string; block: string }) {
  if (!total) {
    return "当前对话没有消息。";
  }
  if (!range.from.trim() || !range.to.trim()) {
    return "请指定楼层范围";
  }
  const floors = validateFloorRange(range.from, range.to, total);
  if (floors.kind === "error") {
    return "楼层从 0 开始，包含起止楼层";
  }
  const block = validateBlockSize(range.block);
  if (block.kind === "error") {
    return "每批楼层数须为正整数";
  }
  const count = floors.to - floors.from + 1;
  return `共 ${count} 层 · ${Math.ceil(count / block.value)} 批`;
}

function TasksMain({
  workspace,
  autoFill,
  settings,
  controls,
  registerLeaveGuard,
  active = true,
  onAutoFill,
  onOpenLog,
  writeBlockReason,
}: TasksPageProps & { onAutoFill: () => void }) {
  const state = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const scope = JSON.stringify([state.context?.chatKey, state.context?.spaceId]);
  const defaultBlock = String(autoFill.settings().blockSize);
  const [range, setRange] = useState({ from: "", to: "", block: defaultBlock });
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [pendingSubmit, setPendingSubmit] = useState<FillSubmitSummary | null>(null);
  const [pendingCancel, setPendingCancel] = useState<
    | { scope: string; kind: "fill"; task: FillTaskView }
    | { scope: string; kind: "vector"; ids: readonly string[] }
    | null
  >(null);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const prefilledScope = useRef<string | null>(null);
  const [selection, setSelection] = useState<{ scope: string; runId: string } | null>(null);
  const selected =
    selection?.scope === scope
      ? (state.pending.find((task) => task.runId === selection.runId) ??
        state.history.find((task) => task.runId === selection.runId))
      : undefined;
  const scroll = usePageScroll(workspace, `tasks:${scope}`, active && !!state.context && !selected);
  const returnTo = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!selected && returnTo.current) {
      const buttons = scroll.ref.current?.querySelectorAll<HTMLElement>(
        '[data-action="open-task-trace"]',
      );
      Array.from(buttons ?? [])
        .find((button) => button.dataset.taskKey === returnTo.current)
        ?.focus({ preventScroll: true });
      returnTo.current = null;
    }
  }, [selected, scroll.ref]);
  function openTrace(task: FillTaskView) {
    returnTo.current = task.runId;
    setSelection({ scope, runId: task.runId });
  }
  useEffect(() => (active ? workspace.startPolling() : undefined), [workspace, active]);
  useEffect(() => {
    if (!active) {
      setPendingCancel(null);
    }
  }, [active]);
  useEffect(() => {
    setRange({ from: "", to: "", block: String(autoFill.settings().blockSize) });
    setRangeError(null);
    setPendingSubmit(null);
    setPendingCancel(null);
    setShowAllHistory(false);
    setSelection(null);
  }, [autoFill, scope]);
  useEffect(() => {
    if (!state.context || state.loading || prefilledScope.current === scope) {
      return;
    }
    prefilledScope.current = scope;
    const first = unprocessedRanges(state.ledger, state.messageCount)[0];
    setRange({
      from: first ? String(first.from) : "",
      to: first ? String(first.to) : "",
      block: String(autoFill.settings().blockSize),
    });
  }, [autoFill, scope, state.context, state.ledger, state.loading, state.messageCount]);
  const { requestLeave, confirmation } = usePageLeave({
    dirty: !!state.draft,
    busy: state.busy,
    scope,
    discard: workspace.discard,
    register: registerLeaveGuard,
  });
  const currentSettings = settings.read();
  const coverage = buildCoverageViewModel({
    ledger: state.ledger,
    chatLength: state.messageCount,
    activeRange: undefined,
    plannedRanges: state.pending.filter(
      (task) => task.kind === "floor" && (task.status === "queued" || task.status === "running"),
    ),
  });
  const queued = state.pending.filter((task) => task.status !== "running");
  const history = state.history.filter(
    (task) => !state.pending.some((pending) => pending.runId === task.runId),
  );
  const visibleHistory = showAllHistory ? history : history.slice(0, 5);
  const cleaningLabel = cleaningRuleLabel(currentSettings.cleaningRules, state.cleaningSelection);
  const presetLabel = agentPresetLabel(currentSettings.agentPresets, state.agentPresetOverride);
  const cleaningDisabled = isCleaningRuleDisabled(
    currentSettings.cleaningRules,
    state.cleaningSelection,
  );
  const { mode, interval } = autoFill.settings();
  const autoFillOverridden = Object.keys(autoFill.read().overrides).length > 0;
  const autoFillSummary = [
    autoFillOverridden ? "已覆盖" : "跟随全局",
    autoFillModeLabels[mode],
    mode === "off" ? null : `每 ${interval} 层`,
  ]
    .filter(Boolean)
    .join(" · ");

  const cancelFill =
    pendingCancel?.kind === "fill"
      ? state.pending.find((task) => task.runId === pendingCancel.task.runId)
      : undefined;
  const cancelVectors =
    pendingCancel?.kind === "vector"
      ? state.vectors.filter(
          (task) =>
            pendingCancel.ids.includes(task.id) &&
            (task.status === "queued" || task.status === "running"),
        )
      : [];
  const cancellationAvailable =
    pendingCancel?.scope === scope &&
    (pendingCancel.kind === "fill"
      ? !!cancelFill && fillTaskActions(cancelFill).cancel.allowed
      : cancelVectors.length > 0);

  function fillAction(task: FillTaskView, action: "cancel" | "retry") {
    if (action === "cancel") {
      setPendingCancel({ scope, kind: "fill", task });
    } else {
      void workspace.fillAction(task.runId, action);
    }
  }
  async function confirmCancellation() {
    const current = workspace.getSnapshot().context;
    if (
      !pendingCancel ||
      !cancellationAvailable ||
      pendingCancel.scope !== JSON.stringify([current?.chatKey, current?.spaceId])
    ) {
      throw new Error("对话或任务状态已变化，请重新选择任务");
    }
    const result =
      pendingCancel.kind === "fill"
        ? await workspace.fillAction(pendingCancel.task.runId, "cancel")
        : await workspace.vectorAction(
            cancelVectors.map((task) => task.id),
            "cancel",
          );
    if (!result.ok) {
      throw new Error(result.error);
    }
    setPendingCancel(null);
  }

  function requestFill(event: FormEvent) {
    event.preventDefault();
    const result = buildFillSubmitSummary({
      fromText: range.from,
      toText: range.to,
      blockText: range.block,
      chatLength: state.messageCount,
      ledger: state.ledger,
      pending: state.pending,
    });
    if (result.kind === "error") {
      setRangeError(result.message);
      return;
    }
    setRangeError(null);
    setPendingSubmit(result.summary);
  }
  async function confirmFill() {
    if (!pendingSubmit) {
      return;
    }
    const outcome = await workspace.submitFloors(
      String(pendingSubmit.from),
      String(pendingSubmit.to),
      String(pendingSubmit.blockSize),
    );
    if (!outcome.ok) {
      throw new Error(outcome.error);
    }
    setPendingSubmit(null);
  }
  function applyFillRange(next: { readonly from: number; readonly to: number }) {
    setRange({
      from: String(next.from),
      to: String(next.to),
      block: range.block || defaultBlock,
    });
    setRangeError(null);
    document.getElementById("task-from")?.focus();
  }

  const cancelConfirmation = (
    <ConfirmAction
      open={active && cancellationAvailable}
      onOpenChange={(open) => {
        if (!open) {
          setPendingCancel(null);
        }
      }}
      title="确认取消任务？"
      description={
        pendingCancel?.kind === "fill"
          ? `${taskRangeText(pendingCancel.task)}：尚未完成的批次将停止，当前批次未提交的修改会回滚，已提交的批次会保留。`
          : `将取消选中的 ${cancelVectors.length} 个向量任务，已生成的向量会保留。`
      }
      cancelLabel="继续运行"
      confirmLabel="确认取消任务"
      destructive
      onConfirm={confirmCancellation}
    />
  );
  if (selected) {
    return (
      <>
        <TaskTracePage
          key={selected.runId}
          task={selected}
          workspace={workspace}
          controls={controls}
          busy={state.busy}
          error={state.error ?? state.loadError}
          onOpenLog={onOpenLog}
          onBack={() => setSelection(null)}
          onCancel={(task) => fillAction(task, "cancel")}
        />
        {confirmation}
        {cancelConfirmation}
      </>
    );
  }
  return (
    <section className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader
        title="任务"
        subtitle={state.context?.title}
        icon={ListTodo}
        busy={state.busy}
        {...controls}
      />
      <PageContent
        key={scope}
        ref={scroll.ref}
        onScroll={scroll.onScroll}
        className="ste:space-y-4"
      >
        {!state.context ? (
          <PageEmpty
            title="请先打开对话"
            description="绑定记忆空间后，可以提交填表任务并查看向量索引进度。"
          />
        ) : (
          <Tabs defaultValue="fill" className="ste:gap-4">
            <TabsList aria-label="任务类型">
              <TabsTrigger value="fill">填表任务</TabsTrigger>
              <TabsTrigger value="vector">向量任务</TabsTrigger>
            </TabsList>
            {state.loadError && (
              <PageError error={state.loadError} onRetry={() => void workspace.refresh()} />
            )}
            {state.error && (
              <PageError
                title="任务操作失败"
                error={state.error}
                onRetry={() => void workspace.refresh()}
              />
            )}
            {state.notice && <StatusNotice>{state.notice}</StatusNotice>}
            <TabsContent value="fill" className="ste:@container">
              <div className="ste:grid ste:grid-cols-1 ste:items-start ste:gap-4 ste:@min-[710px]:grid-cols-2">
                <div className="ste:contents ste:@min-[710px]:flex ste:@min-[710px]:min-w-0 ste:@min-[710px]:flex-col ste:@min-[710px]:gap-4">
                  <div className="ste:min-w-0 ste:empty:hidden">
                    <ProgressSection
                      coverage={coverage}
                      head={state.pending[0]}
                      workspace={workspace}
                      onOpenTrace={openTrace}
                      busy={state.busy}
                      writeBlocked={!!writeBlockReason}
                      onSelectRange={applyFillRange}
                      onOpenLog={onOpenLog}
                      onCancel={(task) => fillAction(task, "cancel")}
                      onRetry={(task) => void workspace.fillAction(task.runId, "retry")}
                    />
                  </div>
                  <div className="ste:order-2 ste:min-w-0 ste:empty:hidden">
                    <FillList
                      title="排队与阻塞"
                      items={queued}
                      busy={state.busy}
                      writeBlocked={!!writeBlockReason}
                      onOpenLog={onOpenLog}
                      onAction={fillAction}
                    />
                  </div>
                  <div className="ste:order-5 ste:min-w-0 ste:empty:hidden">
                    {history.length > 0 && (
                      <PageSection
                        title="最近结果"
                        meta={
                          <span className="ste:text-xs ste:text-muted-foreground">
                            {history.length} 条
                          </span>
                        }
                        bodyClassName="ste:p-0"
                      >
                        <ItemGroup className="ste:gap-0 ste:divide-y ste:divide-border">
                          {visibleHistory.map((task) => (
                            <div role="listitem" key={task.runId} data-fill-task={task.runId}>
                              <FillRow
                                task={task}
                                busy={state.busy}
                                writeBlocked={!!writeBlockReason}
                                onOpenTrace={workspace.getTrace(task.runId) ? openTrace : undefined}
                                onOpenLog={onOpenLog}
                                onAction={fillAction}
                              />
                            </div>
                          ))}
                        </ItemGroup>
                        {history.length > visibleHistory.length && (
                          <div className="ste:border-t ste:border-border ste:p-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="ste:w-full"
                              onClick={() => setShowAllHistory(true)}
                            >
                              <ChevronDown data-icon="inline-start" />
                              显示更早的 {history.length - visibleHistory.length} 条
                            </Button>
                          </div>
                        )}
                      </PageSection>
                    )}
                  </div>
                </div>
                <div className="ste:contents ste:@min-[710px]:flex ste:@min-[710px]:min-w-0 ste:@min-[710px]:flex-col ste:@min-[710px]:gap-4">
                  <div className="ste:order-1 ste:min-w-0">
                    <PageSection title="手动填表">
                      <form className="ste:flex ste:flex-col ste:gap-3" onSubmit={requestFill}>
                        <div className="ste:grid ste:grid-cols-3 ste:gap-2">
                          <Field className="ste:min-w-0 ste:gap-1.5">
                            <FieldLabel htmlFor="task-from">起始楼层</FieldLabel>
                            <Input
                              id="task-from"
                              inputMode="numeric"
                              disabled={state.busy}
                              value={range.from}
                              onChange={(event) => {
                                setRange({ ...range, from: event.target.value });
                                setRangeError(null);
                              }}
                            />
                          </Field>
                          <Field className="ste:min-w-0 ste:gap-1.5">
                            <FieldLabel htmlFor="task-to">结束楼层</FieldLabel>
                            <Input
                              id="task-to"
                              inputMode="numeric"
                              disabled={state.busy}
                              value={range.to}
                              onChange={(event) => {
                                setRange({ ...range, to: event.target.value });
                                setRangeError(null);
                              }}
                            />
                          </Field>
                          <Field className="ste:min-w-0 ste:gap-1.5">
                            <FieldLabel htmlFor="task-block">每批楼层数</FieldLabel>
                            <Input
                              id="task-block"
                              inputMode="numeric"
                              disabled={state.busy}
                              value={range.block}
                              onChange={(event) => {
                                setRange({ ...range, block: event.target.value });
                                setRangeError(null);
                              }}
                            />
                          </Field>
                        </div>
                        {rangeError && (
                          <p role="alert" className="ste:text-xs ste:text-destructive">
                            {rangeError}
                          </p>
                        )}
                        <div className="ste:flex ste:flex-wrap ste:items-center ste:justify-between ste:gap-2">
                          <p className="ste:min-w-0 ste:flex-1 ste:text-xs ste:text-muted-foreground">
                            {fillRangeHint(coverage.totalCount, range)}
                          </p>
                          <Button
                            type="submit"
                            size="sm"
                            disabled={!!writeBlockReason || state.busy || state.messageCount === 0}
                          >
                            开始填表
                          </Button>
                        </div>
                      </form>
                    </PageSection>
                  </div>
                  <div className="ste:order-3 ste:min-w-0">
                    <PageSection
                      title="本对话配置"
                      meta={
                        <span className="ste:text-xs ste:text-muted-foreground">随对话保存</span>
                      }
                    >
                      <TaskChatConfig
                        rules={currentSettings.cleaningRules}
                        presetSettings={currentSettings.agentPresets}
                        cleaningSelection={state.cleaningSelection}
                        presetOverride={state.agentPresetOverride}
                        autoFillSummary={autoFillSummary}
                        disabled={state.busy}
                        notice={state.configNotice}
                        error={state.configError}
                        onCleaningChange={(ruleId) => workspace.updateCleaningSelection(ruleId)}
                        onPresetChange={(presetId) => workspace.updateAgentPresetOverride(presetId)}
                        onOpenAutoFill={() => requestLeave(onAutoFill)}
                      />
                    </PageSection>
                  </div>
                  <div className="ste:order-4 ste:min-w-0 ste:space-y-3">
                    <FloorProgressForm
                      key={scope}
                      workspace={workspace}
                      state={state}
                      writeBlocked={!!writeBlockReason}
                    />
                    <Accordion>
                      <AccordionItem value="init">
                        <AccordionTrigger>初始化填表</AccordionTrigger>
                        <AccordionContent>
                          <form
                            className="ste:flex ste:flex-col ste:gap-3"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void workspace.submitInit();
                            }}
                          >
                            <Field>
                              <FieldLabel htmlFor="task-init">初始化文本</FieldLabel>
                              <Textarea
                                id="task-init"
                                className="ste:min-h-32"
                                placeholder="输入需要写入记忆的背景、设定或摘要"
                                value={state.draft}
                                disabled={state.busy}
                                onChange={(event) => workspace.setDraft(event.target.value)}
                              />
                            </Field>
                            <div className="ste:flex ste:flex-wrap ste:items-center ste:justify-between ste:gap-2">
                              <p className="ste:text-xs ste:text-muted-foreground">
                                草稿随对话保留，提交后清空。
                              </p>
                              <Button
                                type="submit"
                                disabled={!!writeBlockReason || state.busy || !state.draft.trim()}
                              >
                                提交初始化任务
                              </Button>
                            </div>
                          </form>
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                  </div>
                </div>
              </div>
            </TabsContent>
            <TabsContent value="vector" className="ste:space-y-4">
              <VectorList
                state={state}
                workspace={workspace}
                onCancel={(ids) => setPendingCancel({ scope, kind: "vector", ids })}
              />
            </TabsContent>
          </Tabs>
        )}
      </PageContent>
      {confirmation}
      {cancelConfirmation}
      <ConfirmAction
        open={pendingSubmit !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingSubmit(null);
          }
        }}
        title="开始填表任务？"
        description={
          pendingSubmit ? (
            <FillSubmitDescription
              summary={pendingSubmit}
              cleaningLabel={cleaningLabel}
              presetLabel={presetLabel}
              cleaningDisabled={cleaningDisabled}
            />
          ) : null
        }
        cancelLabel="取消"
        confirmLabel="开始填表"
        disabledReason={writeBlockReason}
        onConfirm={confirmFill}
      />
    </section>
  );
}

function FloorProgressForm({
  workspace,
  state,
  writeBlocked,
}: {
  workspace: TasksWorkspace;
  state: TasksSnapshot;
  writeBlocked: boolean;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [status, setStatus] = useState<FloorFillStatus>("processed");
  const [error, setError] = useState<string | null>(null);
  const running = state.pending.some((task) => task.status === "running");
  const disabled = writeBlocked || state.busy || state.messageCount === 0 || running;
  return (
    <Accordion>
      <AccordionItem value="floor-progress">
        <AccordionTrigger>标记楼层进度</AccordionTrigger>
        <AccordionContent>
          <form
            className="ste:flex ste:flex-col ste:gap-3"
            onSubmit={async (event) => {
              event.preventDefault();
              setError(null);
              const result = await workspace.markFloors(from, to, status);
              setError(result.error);
            }}
          >
            <p id="floor-progress-help" className="ste:text-xs ste:text-muted-foreground">
              楼层进度随当前记忆快照保存，不执行填表或修改记忆正文。楼层从 0
              开始，范围包含起止楼层；保存状态见工作台顶部。
            </p>
            <FieldGroup className="ste:grid ste:grid-cols-2 ste:gap-3">
              <Field>
                <FieldLabel htmlFor="floor-progress-from">标记起始楼层</FieldLabel>
                <Input
                  id="floor-progress-from"
                  inputMode="numeric"
                  required
                  value={from}
                  disabled={disabled}
                  aria-describedby="floor-progress-help"
                  placeholder="0"
                  onChange={(event) => setFrom(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="floor-progress-to">标记结束楼层</FieldLabel>
                <Input
                  id="floor-progress-to"
                  inputMode="numeric"
                  required
                  value={to}
                  disabled={disabled}
                  aria-describedby="floor-progress-help"
                  placeholder={String(Math.max(0, state.messageCount - 1))}
                  onChange={(event) => setTo(event.target.value)}
                />
              </Field>
              <Field className="ste:col-span-2">
                <FieldLabel htmlFor="floor-progress-status">目标状态</FieldLabel>
                <NativeSelect
                  id="floor-progress-status"
                  value={status}
                  disabled={disabled}
                  onChange={(event) => setStatus(event.target.value as FloorFillStatus)}
                >
                  <option value="processed">已处理</option>
                  <option value="untracked">未处理</option>
                  <option value="error">出错</option>
                </NativeSelect>
              </Field>
            </FieldGroup>
            {error && <PageError title="标记失败" error={error} />}
            {running && (
              <p className="ste:text-xs ste:text-muted-foreground">
                请等待运行中的填表任务结束后再标记。
              </p>
            )}
            <Button type="submit" disabled={disabled} className="ste:self-end">
              标记进度
            </Button>
          </form>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}

function ProgressSection({
  coverage,
  head,
  workspace,
  onOpenTrace,
  busy,
  onSelectRange,
  onOpenLog,
  onCancel,
  onRetry,
  writeBlocked,
}: {
  coverage: ReturnType<typeof buildCoverageViewModel>;
  head: FillTaskView | undefined;
  workspace: TasksWorkspace;
  onOpenTrace: (task: FillTaskView) => void;
  busy: boolean;
  onSelectRange: (range: { readonly from: number; readonly to: number }) => void;
  onOpenLog: (key: string, summary?: string) => void;
  onCancel: (task: FillTaskView) => void;
  onRetry: (task: FillTaskView) => void;
  writeBlocked: boolean;
}) {
  return (
    <PageSection
      title="填表进度"
      meta={
        <span className="ste:text-xs ste:text-muted-foreground">共 {coverage.totalCount} 层</span>
      }
    >
      <div className="ste:flex ste:flex-col ste:gap-3">
        {head?.status === "running" ? (
          <RunningTask
            task={head}
            workspace={workspace}
            busy={busy}
            onOpenTrace={onOpenTrace}
            onOpenLog={onOpenLog}
            onCancel={onCancel}
          />
        ) : head ? (
          <FillTaskSummary
            task={head}
            busy={busy || writeBlocked}
            onOpenTrace={workspace.getTrace(head.runId) ? onOpenTrace : undefined}
            onOpenLog={onOpenLog}
            onRetry={onRetry}
          />
        ) : null}
        <CoverageBar coverage={coverage} onSelectRange={onSelectRange} />
      </div>
    </PageSection>
  );
}

function FillTaskSummary({
  task,
  busy,
  onOpenTrace,
  onOpenLog,
  onRetry,
}: {
  task: FillTaskView;
  busy: boolean;
  onOpenTrace?: (task: FillTaskView) => void;
  onOpenLog: (key: string, summary?: string) => void;
  onRetry: (task: FillTaskView) => void;
}) {
  const status = taskStatusViewModel(task);
  return (
    <div className="ste:flex ste:flex-wrap ste:items-center ste:justify-between ste:gap-2 ste:text-sm">
      <div className="ste:flex ste:min-w-0 ste:flex-wrap ste:items-center ste:gap-2">
        <Badge variant={task.status === "failed" ? "destructive" : "outline"}>{status.label}</Badge>
        <span className="ste:font-medium">{taskRangeText(task)}</span>
        <span className="ste:text-xs ste:text-muted-foreground">
          {formatCompactTime(task.createdAt)}
        </span>
      </div>
      {task.kind === "init" && task.pendingCommit && (
        <p className="ste:basis-full ste:text-xs ste:text-muted-foreground">{status.detail}</p>
      )}
      <div className="ste:flex ste:flex-wrap ste:gap-1">
        {onOpenTrace && <TraceButton task={task} onOpenTrace={onOpenTrace} />}
        <Button
          variant="ghost"
          size="sm"
          data-action="open-task-log"
          data-task-key={task.runId}
          onClick={() => onOpenLog(task.runId, `${taskRangeText(task)} · ${status.label}`)}
        >
          查看日志
        </Button>
        {fillTaskActions(task).retry.allowed && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            data-action="retry-task"
            data-task-key={task.runId}
            onClick={() => onRetry(task)}
          >
            重试
          </Button>
        )}
      </div>
    </div>
  );
}

function FillSubmitDescription({
  summary,
  cleaningLabel,
  presetLabel,
  cleaningDisabled,
}: {
  summary: FillSubmitSummary;
  cleaningLabel: string;
  presetLabel: string;
  cleaningDisabled: boolean;
}) {
  return (
    <div className="ste:flex ste:flex-col ste:gap-2">
      <dl className="ste:grid ste:grid-cols-[auto_minmax(0,1fr)] ste:gap-x-3 ste:gap-y-1 ste:text-sm">
        <dt className="ste:text-muted-foreground">楼层</dt>
        <dd>
          {summary.from}–{summary.to}（{summary.floorCount} 层）
        </dd>
        <dt className="ste:text-muted-foreground">批次</dt>
        <dd>
          每批 {summary.blockSize} 层，共 {summary.batchCount} 批
        </dd>
        <dt className="ste:text-muted-foreground">清洗</dt>
        <dd className="ste:break-words">{cleaningLabel}</dd>
        <dt className="ste:text-muted-foreground">Agent</dt>
        <dd className="ste:break-words">{presetLabel}</dd>
      </dl>
      {(summary.processedCount > 0 ||
        summary.errorCount > 0 ||
        summary.plannedCount > 0 ||
        cleaningDisabled) && (
        <div className="ste:flex ste:flex-col ste:gap-1 ste:text-xs ste:text-destructive">
          {summary.processedCount > 0 && (
            <p>范围内有 {summary.processedCount} 层已处理，重新提交会重新填写。</p>
          )}
          {summary.errorCount > 0 && (
            <p>范围内有 {summary.errorCount} 层出错，重新提交会覆盖错误状态。</p>
          )}
          {summary.plannedCount > 0 && <p>范围内有 {summary.plannedCount} 层已在排队任务中。</p>}
          {cleaningDisabled && <p>所选清洗规则已停用，输入将保持原文。</p>}
        </div>
      )}
    </div>
  );
}

function FillList({
  title,
  items,
  busy,
  onOpenLog,
  onAction,
  writeBlocked,
}: {
  title: string;
  items: readonly FillTaskView[];
  busy: boolean;
  onOpenLog: (key: string, summary?: string) => void;
  onAction: (task: FillTaskView, action: "cancel" | "retry") => void;
  writeBlocked: boolean;
}) {
  if (items.length === 0) {
    return null;
  }
  return (
    <PageSection
      title={title}
      meta={<span className="ste:text-xs ste:text-muted-foreground">{items.length} 条</span>}
      bodyClassName="ste:p-0"
    >
      <ItemGroup className="ste:gap-0 ste:divide-y ste:divide-border">
        {items.map((task) => (
          <div role="listitem" key={task.runId} data-fill-task={task.runId}>
            <FillRow
              task={task}
              busy={busy}
              onOpenLog={onOpenLog}
              onAction={onAction}
              writeBlocked={writeBlocked}
            />
          </div>
        ))}
      </ItemGroup>
    </PageSection>
  );
}

function FillRow({
  task,
  busy,
  onOpenTrace,
  onOpenLog,
  onAction,
  writeBlocked,
}: {
  task: FillTaskView;
  busy: boolean;
  onOpenTrace?: (task: FillTaskView) => void;
  onOpenLog: (key: string, summary?: string) => void;
  onAction: (task: FillTaskView, action: "cancel" | "retry") => void;
  writeBlocked: boolean;
}) {
  const status = taskStatusViewModel(task);
  const actions = fillTaskActions(task);
  const canCancel = actions.cancel.allowed;
  const canRetry = actions.retry.allowed;
  const openLog = () => onOpenLog(task.runId, `${taskRangeText(task)} · ${status.label}`);
  return (
    <Item className="ste:gap-0 ste:rounded-none ste:border-0 ste:p-0 ste:hover:bg-muted/50">
      <div
        role="button"
        tabIndex={0}
        className="ste:flex ste:min-w-0 ste:flex-1 ste:cursor-pointer ste:flex-col ste:gap-1 ste:px-4 ste:py-3 ste:text-left ste:outline-none ste:focus-visible:bg-muted/50 ste:focus-visible:ring-3 ste:focus-visible:ring-ring/30 ste:focus-visible:ring-inset"
        aria-label={`查看日志：${taskRangeText(task)}，${status.label}`}
        title="查看任务日志"
        data-action="open-task-log"
        data-task-key={task.runId}
        onClick={openLog}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") {
            return;
          }
          event.preventDefault();
          openLog();
        }}
      >
        <span className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
          <Badge
            variant={
              task.status === "failed"
                ? "destructive"
                : task.status === "succeeded"
                  ? "outline"
                  : "secondary"
            }
          >
            {status.label}
          </Badge>
          <span className="ste:text-sm ste:font-medium">{taskRangeText(task)}</span>
        </span>
        {status.detail && (
          <span className="ste:break-words ste:text-xs ste:text-muted-foreground">
            {status.detail}
          </span>
        )}
        <span className="ste:text-xs ste:text-muted-foreground">
          {task.automatic ? "自动" : "手动"} · 每批 {task.blockSize} 层 ·{" "}
          {formatCompactTime(task.createdAt)}
        </span>
        {task.blocksQueue && (
          <span className="ste:text-xs ste:text-destructive">队列已暂停，请重试或取消。</span>
        )}
      </div>
      {(onOpenTrace || canCancel || canRetry) && (
        <ItemActions className="ste:basis-full ste:justify-end ste:gap-1 ste:px-4 ste:pb-3 ste:@min-[710px]:basis-auto ste:@min-[710px]:px-3 ste:@min-[710px]:py-3">
          {onOpenTrace && <TraceButton task={task} onOpenTrace={onOpenTrace} />}
          {canCancel && (
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || task.phase === "saving"}
              data-action="cancel-task"
              data-task-key={task.runId}
              onClick={() => onAction(task, "cancel")}
            >
              取消任务
            </Button>
          )}
          {canRetry && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || writeBlocked}
              data-action="retry-task"
              data-task-key={task.runId}
              onClick={() => onAction(task, "retry")}
            >
              重试
            </Button>
          )}
        </ItemActions>
      )}
    </Item>
  );
}

function VectorList({
  state,
  workspace,
  onCancel,
}: {
  state: TasksSnapshot;
  workspace: TasksWorkspace;
  onCancel: (ids: readonly string[]) => void;
}) {
  const selected = state.vectors.filter((task) => state.selected.includes(task.id));
  const cancelIds = selected
    .filter((task) => task.status === "queued" || task.status === "running")
    .map((task) => task.id);
  const retryIds = selected
    .filter((task) => ["failed", "interrupted", "cancelled", "obsolete"].includes(task.status))
    .map((task) => task.id);
  const draining = state.vectorQueuePaused && state.vectorRunning > 0;
  const queueStatus = draining ? "等待当前请求结束" : state.vectorQueuePaused ? "已暂停" : "";
  return (
    <div className="ste:space-y-4">
      <PageSection
        title={
          <span className="ste:flex ste:flex-col ste:gap-1">
            全局索引队列
            <span role="status" className="ste:text-xs ste:font-normal ste:text-muted-foreground">
              {queueStatus && queueStatus + " · "}运行中 {state.vectorRunning} · 排队{" "}
              {state.vectorQueued}
            </span>
          </span>
        }
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={draining}
            onClick={() => workspace.setVectorQueuePaused(!state.vectorQueuePaused)}
          >
            {draining ? "暂停中…" : state.vectorQueuePaused ? "继续" : "暂停"}
          </Button>
        }
      >
        {null}
      </PageSection>
      <PageSection
        title="当前对话"
        meta={
          <span className="ste:text-xs ste:text-muted-foreground">共 {state.vectorTotal} 项</span>
        }
        bodyClassName="ste:p-0"
      >
        <div className="ste:flex ste:flex-col ste:gap-2 ste:border-b ste:border-border ste:px-4 ste:py-3">
          <div className="ste:grid ste:grid-cols-2 ste:gap-2">
            <NativeSelect
              size="sm"
              className="ste:min-w-0 ste:w-full"
              aria-label="向量任务状态"
              value={state.status}
              disabled={state.busy}
              onChange={(event) =>
                workspace.setFilters(event.target.value as TasksSnapshot["status"], state.source)
              }
            >
              <option value="">全部状态</option>
              {Object.entries(vectorLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              size="sm"
              className="ste:min-w-0 ste:w-full"
              aria-label="向量任务来源"
              value={state.source}
              disabled={state.busy}
              onChange={(event) =>
                workspace.setFilters(state.status, event.target.value as TasksSnapshot["source"])
              }
            >
              <option value="">全部来源</option>
              <option value="manual">手动</option>
              <option value="automatic">自动</option>
            </NativeSelect>
          </div>
          {selected.length > 0 && (
            <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
              <span className="ste:mr-auto ste:text-xs ste:text-muted-foreground">
                已选 {selected.length} 项
              </span>
              <Button
                variant="destructive"
                size="sm"
                disabled={state.busy || !cancelIds.length}
                aria-label={`取消选中（${cancelIds.length}）`}
                onClick={() => onCancel(cancelIds)}
              >
                取消（{cancelIds.length}）
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={state.busy || !retryIds.length}
                aria-label={`重试选中（${retryIds.length}）`}
                onClick={() => void workspace.vectorAction(retryIds, "retry")}
              >
                重试（{retryIds.length}）
              </Button>
            </div>
          )}
        </div>
        {!state.vectors.length ? (
          <div className="ste:p-4">
            <PageEmpty
              title={state.loading ? "正在读取任务…" : "暂无向量任务"}
              description="在表格的向量索引设置中提交构建任务。"
            />
          </div>
        ) : (
          <ItemGroup className="ste:gap-0 ste:divide-y ste:divide-border">
            {state.vectors.map((task) => (
              <div role="listitem" key={task.id} data-vector-task={task.id}>
                <Item className="ste:flex-nowrap ste:gap-2 ste:rounded-none ste:border-0 ste:px-4 ste:py-3">
                  <ItemMedia>
                    <Checkbox
                      aria-label={`选择 ${task.recordDisplayText} ${task.groupName}`}
                      checked={state.selected.includes(task.id)}
                      disabled={state.busy}
                      onCheckedChange={(checked) => workspace.select(task.id, checked === true)}
                    />
                  </ItemMedia>
                  <ItemContent className="ste:min-w-0 ste:break-all">
                    <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
                      <span className="ste:break-words ste:text-sm ste:font-medium">
                        {task.recordDisplayText}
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
                        {vectorLabels[task.status]}
                      </Badge>
                    </div>
                    <p className="ste:flex ste:flex-wrap ste:gap-x-2 ste:text-xs ste:text-muted-foreground">
                      <span>
                        {task.groupName} · {task.source === "manual" ? "手动" : "自动"}
                      </span>
                      <span className="ste:whitespace-nowrap">
                        {formatCompactTime(task.createdAt)}
                      </span>
                    </p>
                    {task.waitReason && (
                      <p className="ste:break-words ste:text-sm ste:text-muted-foreground">
                        {task.waitReason}
                      </p>
                    )}
                    {task.error && (
                      <span role="alert" className="ste:text-xs ste:text-destructive">
                        {task.error}
                      </span>
                    )}
                  </ItemContent>
                  <ItemActions className="ste:shrink-0">
                    {task.status === "queued" || task.status === "running" ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={state.busy}
                        onClick={() => onCancel([task.id])}
                      >
                        取消任务
                      </Button>
                    ) : (
                      task.status !== "succeeded" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={state.busy}
                          onClick={() => void workspace.vectorAction([task.id], "retry")}
                        >
                          重试
                        </Button>
                      )
                    )}
                  </ItemActions>
                </Item>
              </div>
            ))}
          </ItemGroup>
        )}
        {(state.vectorTotal > 30 || state.vectorPage > 0) && (
          <div className="ste:flex ste:items-center ste:justify-between ste:gap-2 ste:border-t ste:border-border ste:p-3">
            <Button
              variant="outline"
              size="sm"
              disabled={state.busy || state.vectorPage === 0}
              onClick={() => workspace.setFilters(state.status, state.source, state.vectorPage - 1)}
            >
              上一页
            </Button>
            <span className="ste:text-xs ste:text-muted-foreground">
              第 {state.vectorPage + 1} 页 · 共 {state.vectorTotal} 项
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={state.busy || (state.vectorPage + 1) * 30 >= state.vectorTotal}
              onClick={() => workspace.setFilters(state.status, state.source, state.vectorPage + 1)}
            >
              下一页
            </Button>
          </div>
        )}
      </PageSection>
    </div>
  );
}
