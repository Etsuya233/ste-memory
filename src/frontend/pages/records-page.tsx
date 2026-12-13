import { PageHeader, PageContent, PageFooter } from "../components/page-layout.tsx";
import {
  ConfirmAction,
  usePageLeave,
  type RegisterLeaveGuard,
} from "../components/confirmation.tsx";
import { RecordDetailPage } from "./record-detail.tsx";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, useId } from "react";
import {
  BookOpen,
  ChevronRight,
  FileText,
  LoaderCircle,
  List,
  Plus,
  RefreshCw,
  Search,
  Table2,
} from "lucide-react";
import type { MemoryRecordId, MemoryTableId } from "../../features/memory/index.ts";
import type {
  FileSnapshotRecoveryPreview,
  SpaceContextStatus,
} from "../../features/chat-binding/chat-space-manager.ts";
import type {
  StChatMessage,
  FloorJumpResult,
} from "../../infrastructure/sillytavern/chat-adapter.ts";
import type { RecordsWorkspace } from "./records-workspace.ts";
import { referenceLabels } from "../components/record-fields.tsx";
import { RecordListSummary } from "../components/record-search.tsx";
import { RecordSortMenu } from "../components/record-sort-menu.tsx";
import { RecordsTable } from "../components/records-table.tsx";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../primitives/tabs.tsx";
import { cn } from "../primitives/utils.ts";
import { Button } from "../primitives/button.tsx";
import { Input } from "../primitives/input.tsx";
import { NativeSelect } from "../primitives/native-select.tsx";
import { Field } from "../primitives/field.tsx";
import { Alert, AlertDescription, AlertTitle } from "../primitives/alert.tsx";
import { Skeleton } from "../primitives/skeleton.tsx";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
  EmptyContent,
} from "../primitives/empty.tsx";
import { Item, ItemGroup, ItemContent, ItemActions } from "../primitives/item.tsx";
import { PagePagination } from "../components/page-pagination.tsx";

export interface RecordsPageProps {
  writeBlockReason?: string;
  registerLeaveGuard?: RegisterLeaveGuard;
  workspace: RecordsWorkspace;
  status: SpaceContextStatus | undefined;
  onClose: () => void;
  onToggleTone: () => void;
  onRetryContext: () => Promise<unknown>;
  onResolveBranch: (action: "create" | "clone") => Promise<unknown>;
  onRecoverFileSnapshot: (preview: FileSnapshotRecoveryPreview) => Promise<void>;
  onOpenBackupImport: () => void;
  getMessageAt: (floor: number) => StChatMessage | undefined;
  onJumpFloor: (floor: number) => FloorJumpResult;
}

interface RecordsPosition {
  top: number;
  left: number;
  recordId: MemoryRecordId | null;
  fieldId: string | null;
}
const recordPositions = new WeakMap<RecordsWorkspace, Map<string, RecordsPosition>>();

export function RecordsPage(props: RecordsPageProps) {
  const { workspace } = props;
  const state = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const [hostError, setHostError] = useState<string | null>(null);
  const [hostBusy, setHostBusy] = useState(false);
  const [recoveryPreview, setRecoveryPreview] = useState<FileSnapshotRecoveryPreview | null>(null);
  const hostOperation = useRef(0);
  const [search, setSearch] = useState(state.search);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const listPosition = recordPositions.get(workspace) ?? new Map<string, RecordsPosition>();
  recordPositions.set(workspace, listPosition);
  const viewKey = state.context
    ? JSON.stringify([
        state.context.chatKey,
        state.context.spaceId,
        state.tableId,
        state.page,
        state.pageSize,
        state.search,
        state.order.fieldId,
        state.order.direction,
        state.viewMode,
      ])
    : "";
  const showingDetail = state.detailId !== null || state.editor !== null;
  const labels = referenceLabels(state.references);
  const totalPages = Math.max(1, state.records?.totalPages ?? 1);
  const formId = useId();
  const conflict = props.status?.kind === "snapshot-conflict" ? props.status : null;
  const showBackupImport = conflict !== null || props.status?.kind === "load-error";

  useEffect(() => {
    setSearch(state.search);
  }, [state.context?.chatKey, state.context?.spaceId, state.tableId]);
  useEffect(() => {
    const timeout = setTimeout(() => {
      if (state.context && search.trim() !== state.search) {
        void workspace.setSearch(search.trim());
      }
    }, 250);
    return () => clearTimeout(timeout);
  }, [search, state.context, state.search, workspace]);
  useEffect(() => {
    setHostError(null);
    setHostBusy(false);
    hostOperation.current++;
  }, [state.context?.chatKey, state.context?.spaceId, conflict]);

  useLayoutEffect(() => {
    if (showingDetail) {
      if (state.editor) {
        formRef.current
          ?.querySelector<HTMLElement>("input, textarea, select, button[role=switch]")
          ?.focus();
      } else {
        detailRef.current?.focus();
      }
    }
  }, [
    showingDetail,
    !!state.editor,
    state.detailId,
    state.context?.chatKey,
    state.context?.spaceId,
  ]);
  useLayoutEffect(() => {
    if (state.detail && !state.editor && state.search && state.viewMode === "list") {
      formRef.current?.querySelector("[data-record-hit]")?.scrollIntoView({ block: "nearest" });
    }
  }, [
    state.detail?.id,
    state.search,
    state.viewMode,
    state.context?.chatKey,
    state.context?.spaceId,
  ]);
  useLayoutEffect(() => {
    if (!showingDetail && listRef.current && !state.listLoading) {
      const previous = listPosition.get(viewKey);
      listRef.current.scrollTop = previous?.top ?? 0;
      listRef.current.scrollLeft = previous?.left ?? 0;
      if (previous?.recordId) {
        listRef.current
          .querySelector<HTMLButtonElement>(
            `[data-record-id="${CSS.escape(previous.recordId)}"]${previous.fieldId ? `[data-record-field="${CSS.escape(previous.fieldId)}"]` : ""}`,
          )
          ?.focus({ preventScroll: true });
      }
    }
  }, [showingDetail, state.listLoading, viewKey, listPosition]);
  useEffect(() => {
    if (state.editor && Object.keys(state.editor.errors).length) {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    }
  }, [state.editor?.errors]);

  const { requestLeave: navigate, confirmation } = usePageLeave({
    dirty: !!state.editor?.dirty,
    busy: state.saving,
    scope: JSON.stringify([state.context?.chatKey, state.context?.spaceId]),
    discard: () => workspace.cancelEdit(),
    register: props.registerLeaveGuard,
  });
  async function runHost(action: () => Promise<unknown>) {
    if (hostBusy) {
      return;
    }
    const operation = ++hostOperation.current;
    setHostError(null);
    setHostBusy(true);
    try {
      await action();
    } catch (error) {
      if (operation === hostOperation.current) {
        setHostError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (operation === hostOperation.current) {
        setHostBusy(false);
      }
    }
  }
  function openRecord(id: MemoryRecordId, fieldId: string | null = null) {
    listPosition.set(viewKey, {
      top: listRef.current!.scrollTop,
      left: listRef.current!.scrollLeft,
      recordId: id,
      fieldId,
    });
    navigate(() => void workspace.openRecord(id, fieldId === null ? "detail" : "edit"));
  }
  function changePage(page: number) {
    listRef.current?.scrollTo({ top: 0 });
    void workspace.setPage(page);
  }

  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col ste:text-sm">
      <PageHeader
        title={
          state.editor
            ? state.editor.original
              ? "编辑记录"
              : "新建记录"
            : showingDetail
              ? "记录详情"
              : "记忆记录"
        }
        subtitle={state.context?.title ?? "当前对话"}
        busy={state.saving}
        onBack={showingDetail ? () => navigate(() => workspace.closeDetail()) : undefined}
        backLabel="返回记录"
        backAction="back-to-records"
        onClose={props.onClose}
        onToggleTone={props.onToggleTone}
        actions={
          !showingDetail && state.context ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="刷新记录"
              disabled={state.listLoading}
              onClick={() => void workspace.refresh()}
            >
              <RefreshCw />
            </Button>
          ) : null
        }
      />

      {hostError ? (
        <Alert variant="destructive" className="ste:shrink-0">
          <AlertTitle>操作未完成</AlertTitle>
          <AlertDescription>{hostError}</AlertDescription>
        </Alert>
      ) : null}
      {!state.context ? (
        <Empty className="ste:m-auto ste:max-w-lg">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BookOpen />
            </EmptyMedia>
            <EmptyTitle>
              {props.status?.kind === "branch-detected"
                ? "为分支对话准备记忆"
                : !props.status
                  ? "正在切换对话"
                  : "记忆暂不可用"}
            </EmptyTitle>
            <EmptyDescription>
              {props.status?.kind === "branch-detected"
                ? "可以复制原对话的记忆，也可以从默认表格预设开始。"
                : props.status && "humanMsg" in props.status
                  ? props.status.humanMsg
                  : "正在载入当前对话的记忆空间。"}
            </EmptyDescription>
          </EmptyHeader>
          {props.status?.kind === "branch-detected" ? (
            <EmptyContent>
              <Button
                disabled={hostBusy}
                onClick={() => void runHost(() => props.onResolveBranch("clone"))}
              >
                复制原有记忆
              </Button>
              <Button
                variant="outline"
                disabled={hostBusy}
                onClick={() => void runHost(() => props.onResolveBranch("create"))}
              >
                创建空白记忆
              </Button>
            </EmptyContent>
          ) : props.status ? (
            <EmptyContent>
              {conflict ? (
                <Button disabled={hostBusy} onClick={() => setRecoveryPreview(conflict)}>
                  从聊天文件恢复记忆
                </Button>
              ) : null}
              {showBackupImport ? (
                <Button variant="outline" disabled={hostBusy} onClick={props.onOpenBackupImport}>
                  导入记忆备份
                </Button>
              ) : null}
              <Button
                variant={showBackupImport ? "ghost" : "outline"}
                disabled={hostBusy}
                onClick={() => void runHost(props.onRetryContext)}
              >
                重新加载
              </Button>
            </EmptyContent>
          ) : (
            <LoaderCircle className="ste:size-5 ste:animate-spin" />
          )}
          {state.retainedDraftCount > 0 ? (
            <EmptyDescription>
              其他对话有未保存修改，返回原对话后继续编辑。本次打开期间保留。
            </EmptyDescription>
          ) : null}
        </Empty>
      ) : (
        <>
          {state.notice || state.retainedDraftCount > 0 ? (
            <p role="status" className="ste:shrink-0 ste:bg-muted ste:px-4 ste:py-2 ste:text-xs">
              {state.notice ??
                `其他对话有 ${state.retainedDraftCount} 份未保存修改，返回原对话后可继续。本次打开期间保留。`}
            </p>
          ) : null}
          <Tabs
            value={state.viewMode}
            onValueChange={(value) => {
              if (value === "list" || value === "table") {
                workspace.setViewMode(value);
              }
            }}
            hidden={showingDetail}
            className={cn(
              "ste:min-h-0 ste:min-w-0 ste:flex-1 ste:gap-0 ste:overflow-hidden",
              showingDetail && "ste:hidden",
            )}
          >
            <PageContent className="ste:flex ste:min-w-0 ste:flex-col ste:overflow-hidden">
              <div className="ste:mb-4 ste:flex ste:shrink-0 ste:flex-col ste:gap-3">
                <div className="ste:flex ste:items-center ste:gap-2">
                  <Field className="ste:min-w-0 ste:flex-1">
                    <NativeSelect
                      id="ste-record-table"
                      aria-label="记忆表格"
                      className="ste:w-full"
                      value={state.tableId ?? ""}
                      disabled={state.listLoading || state.tables.length === 0}
                      onChange={(event) =>
                        navigate(
                          () => void workspace.selectTable(event.target.value as MemoryTableId),
                        )
                      }
                    >
                      {state.tables.length === 0 ? <option value="">暂无表格</option> : null}
                      {state.tables.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                          {item.enabled ? "" : "（已停用）"}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <TabsList aria-label="记录展示方式" className="ste:shrink-0">
                    <TabsTrigger
                      value="list"
                      aria-label="列表"
                      className="ste:h-7 ste:w-7 ste:flex-none ste:p-0"
                    >
                      <List />
                    </TabsTrigger>
                    <TabsTrigger
                      value="table"
                      aria-label="表格"
                      className="ste:h-7 ste:w-7 ste:flex-none ste:p-0"
                    >
                      <Table2 />
                    </TabsTrigger>
                  </TabsList>
                  <Button
                    aria-label="新建记录"
                    data-action="create-record"
                    disabled={!state.tableId || state.listLoading || !!state.listError}
                    onClick={() => navigate(() => workspace.startCreate())}
                  >
                    <Plus data-icon="inline-start" />
                    新建
                  </Button>
                </div>
                <div className="ste:flex ste:items-end ste:gap-2">
                  <Field className="ste:min-w-0 ste:flex-1">
                    <div className="ste:relative">
                      <Search className="ste:pointer-events-none ste:absolute ste:top-1/2 ste:left-3 ste:size-4 ste:-translate-y-1/2 ste:text-muted-foreground" />
                      <Input
                        id="ste-record-search"
                        type="search"
                        className="ste:pl-9"
                        aria-label="搜索记录"
                        placeholder="搜索当前表的记录"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                      />
                    </div>
                  </Field>
                  <RecordSortMenu
                    fields={state.fields}
                    order={state.order}
                    disabled={!state.tableId || state.listLoading || hostBusy}
                    onSelect={(fieldId) =>
                      navigate(() => {
                        listRef.current!.scrollTop = 0;
                        void runHost(() => workspace.setSort(fieldId));
                      })
                    }
                  />
                </div>
              </div>
              <TabsContent
                value={state.viewMode}
                className="ste:flex ste:min-h-0 ste:min-w-0 ste:flex-col"
              >
                <div
                  key={viewKey}
                  ref={listRef}
                  data-slot="records-scroll"
                  className={cn(
                    "ste:min-h-0 ste:min-w-0 ste:flex-1 ste:overflow-auto ste:overscroll-contain",
                    state.viewMode === "table" && "ste:rounded-xl ste:border ste:border-border",
                  )}
                  onScroll={(event) => {
                    if (showingDetail || state.listLoading) {
                      return;
                    }
                    const previous = listPosition.get(viewKey);
                    listPosition.set(viewKey, {
                      top: event.currentTarget.scrollTop,
                      left: event.currentTarget.scrollLeft,
                      recordId: previous?.recordId ?? null,
                      fieldId: previous?.fieldId ?? null,
                    });
                  }}
                >
                  {state.listError ? (
                    <Alert variant="destructive">
                      <AlertTitle>记录加载失败</AlertTitle>
                      <AlertDescription>
                        {state.listError}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void workspace.refresh()}
                        >
                          重新加载
                        </Button>
                      </AlertDescription>
                    </Alert>
                  ) : null}
                  {state.listLoading ? (
                    <div aria-label="正在加载记录" className="ste:flex ste:flex-col ste:gap-3">
                      {[0, 1, 2, 3].map((item) => (
                        <Skeleton key={item} className="ste:h-24 ste:w-full ste:rounded-2xl" />
                      ))}
                    </div>
                  ) : state.records?.records.length ? (
                    state.viewMode === "table" ? (
                      <RecordsTable
                        fields={state.fields}
                        records={state.records.records}
                        labels={labels}
                        offset={(state.page - 1) * state.pageSize}
                        onEdit={openRecord}
                      />
                    ) : (
                      <ItemGroup
                        aria-label="记录列表"
                        className="ste:gap-0 ste:divide-y ste:divide-border ste:overflow-hidden ste:rounded-xl ste:border ste:border-border"
                      >
                        {state.records.records.map((record) => (
                          <div key={record.id} role="listitem">
                            <Item
                              render={<button type="button" />}
                              className="ste:cursor-pointer ste:rounded-none ste:px-4 ste:py-2.5 ste:text-left ste:hover:bg-muted/60 ste:focus-visible:ring-inset"
                              data-action="open-record"
                              data-record-id={record.id}
                              onClick={() => openRecord(record.id)}
                            >
                              <ItemContent className="ste:min-w-0">
                                <RecordListSummary
                                  record={record}
                                  fields={state.fields}
                                  labels={labels}
                                  search={state.search}
                                />
                              </ItemContent>
                              <ItemActions>
                                <ChevronRight className="ste:size-4 ste:text-muted-foreground" />
                              </ItemActions>
                            </Item>
                          </div>
                        ))}
                      </ItemGroup>
                    )
                  ) : !state.listError ? (
                    <Empty>
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <FileText />
                        </EmptyMedia>
                        <EmptyTitle>{state.search ? "没有匹配的记录" : "还没有记录"}</EmptyTitle>
                        <EmptyDescription>
                          {state.search
                            ? "试试其他关键词，或清空搜索查看全部记录。"
                            : "新建第一条记录，开始整理这段对话的记忆。"}
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  ) : null}
                </div>
              </TabsContent>
            </PageContent>
          </Tabs>

          {showingDetail ? (
            <RecordDetailPage
              key={JSON.stringify([state.context.chatKey, state.context.spaceId, state.detailId])}
              state={state}
              workspace={workspace}
              detailRef={detailRef}
              formRef={formRef}
              formId={formId}
              navigate={navigate}
              runHost={runHost}
              getMessageAt={props.getMessageAt}
              onJumpFloor={props.onJumpFloor}
              writeBlocked={!!props.writeBlockReason}
            />
          ) : null}
          {!showingDetail ? (
            <PageFooter className="ste:px-3 ste:py-2">
              <PagePagination
                label="记录分页"
                page={state.page}
                totalPages={totalPages}
                total={state.records?.total ?? 0}
                pageSize={state.pageSize}
                disabled={state.listLoading}
                onPageChange={changePage}
                onPageSizeChange={(size) => {
                  listRef.current?.scrollTo({ top: 0 });
                  void workspace.setPageSize(size);
                }}
              />
            </PageFooter>
          ) : null}
        </>
      )}
      {recoveryPreview && recoveryPreview === conflict ? (
        <ConfirmAction
          open
          onOpenChange={(open) => {
            if (!open) {
              setRecoveryPreview(null);
            }
          }}
          title="从聊天文件恢复记忆"
          description={
            <>
              <span className="ste:block ste:break-words">{recoveryPreview.name}</span>
              <span className="ste:block">
                {new Date(recoveryPreview.updatedAt).toLocaleString("zh-CN", { hour12: false })}
                {" 保存 · "}
                {recoveryPreview.tableCount} 张表 · {recoveryPreview.recordCount} 条记录
              </span>
              <span className="ste:mt-2 ste:block">
                将把这份快照复制到当前对话。快照可能早于你最后一次使用 Memory。
              </span>
              {recoveryPreview.hasFloorProgress ? null : (
                <span className="ste:mt-2 ste:block">
                  这份快照没有填表进度，自动填表可能从第 0 楼开始计算。
                </span>
              )}
            </>
          }
          confirmLabel="确认恢复"
          onConfirm={() => props.onRecoverFileSnapshot(recoveryPreview)}
        />
      ) : null}
      {confirmation}
    </div>
  );
}
