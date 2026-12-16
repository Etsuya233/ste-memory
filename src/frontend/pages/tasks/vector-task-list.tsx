import { useEffect, useRef, useState } from "react";
import type { MemoryTableId } from "../../../features/memory/index.ts";
import {
  activeStatuses,
  canRetry,
  groupedTasks,
  historyStatuses,
  statusLabels,
  vectorMatches,
  type VectorFilters,
  type VectorView,
} from "../../models/tasks/vector-list-model.ts";
import { PageSection } from "../../components/page-section.tsx";
import { PageEmpty } from "../../components/page-state.tsx";
import { PagePagination } from "../../components/page-pagination.tsx";
import { Input } from "../../primitives/input.tsx";
import { NativeSelect } from "../../primitives/native-select.tsx";
import { Button } from "../../primitives/button.tsx";
import { VectorTaskRow, type VectorNavigation } from "./vector-task-row.tsx";
import type { TasksWorkspace, TasksSnapshot } from "./tasks-workspace.ts";

function TableCoverage({
  tableId,
  state,
  workspace,
}: {
  tableId: MemoryTableId;
  state: TasksSnapshot;
  workspace: TasksWorkspace;
}) {
  const [label, setLabel] = useState("正在检查索引覆盖…");
  const lastChange = state.vectorHistory.find(
    (task) => task.tableId === tableId && task.memorySpaceId === state.context?.spaceId,
  )?.id;
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      void workspace.vectorCoverage(tableId).then(
        ({ vectors, ready, empty }) => {
          if (!stale) {
            setLabel(
              `索引已就绪 ${ready} / ${vectors - empty}${empty ? ` · 空输入 ${empty}` : ""}`,
            );
          }
        },
        (error) => {
          if (!stale) {
            setLabel(
              `无法读取索引覆盖 · ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },
      );
    }, 150);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [tableId, workspace, lastChange]);
  return <p className="ste:text-sm ste:break-all">{label}</p>;
}

const emptyFilters: VectorFilters = { status: "", source: "", search: "", tableId: "" };

export function VectorTaskList({
  view,
  workspace,
  state,
  onCancel,
  onRetry,
  onClear,
  onShowAll,
  onVectorRecord,
}: {
  view: VectorView;
  workspace: TasksWorkspace;
  state: TasksSnapshot;
  onCancel: (ids: readonly string[]) => void;
  onRetry: (ids: readonly string[]) => void;
  onClear: () => void;
  onShowAll: () => void;
  onVectorRecord: VectorNavigation["onVectorRecord"];
}) {
  const [filters, setFilters] = useState<VectorFilters>({
    ...emptyFilters,
    status: view.status ?? "",
  });
  const [selection, setSelection] = useState(new Set<string>());
  const [pageSize, setPageSize] = useState(20);
  const [requested, setRequested] = useState(1);
  const controls = useRef<HTMLDivElement>(null);
  const current = state.context!.spaceId;
  const rows = (view.history ? state.vectorHistory : state.vectors).filter(
    (task) =>
      (!view.spaceId || task.memorySpaceId === view.spaceId) &&
      (!view.tableId || task.tableId === view.tableId),
  );
  const tables = groupedTasks(rows, "tableId");
  const filtered = vectorMatches(rows, filters);
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(requested, totalPages);
  const visible = filtered.slice((page - 1) * pageSize, page * pageSize);
  const selected = filtered.filter((task) => selection.has(task.id));
  const retry = selected.filter((task) => canRetry(task, current)).map((task) => task.id);
  const scope = view.tableId
    ? (rows[0]?.tableName ??
      state.vectorHistory.find((t) => t.tableId === view.tableId && t.memorySpaceId === current)
        ?.tableName ??
      "当前表格")
    : view.spaceId === current
      ? "当前对话"
      : view.spaceId
        ? (rows[0]?.spaceName ?? view.spaceId)
        : "本机全部对话";
  const showingAll = filtered.length > 0 && selected.length === filtered.length;
  const statuses = view.history ? historyStatuses : activeStatuses;
  function change(update: Partial<VectorFilters>) {
    setFilters({ ...filters, ...update });
    setRequested(1);
    setSelection(new Set());
  }
  function jump(next: number) {
    setRequested(next);
    controls.current?.scrollIntoView({ block: "start" });
  }
  return (
    <PageSection
      title={
        <span className="ste:break-all">
          {view.history ? "任务历史" : scope}
          {view.status && ` · ${statusLabels[view.status]}`}
        </span>
      }
      data-vector-table={view.tableId}
      meta={<span className="ste:text-xs ste:text-muted-foreground">共 {filtered.length} 项</span>}
      action={
        view.history && state.vectorHistory.length > 0 ? (
          <Button variant="destructive" size="sm" disabled={state.busy} onClick={onClear}>
            清空历史
          </Button>
        ) : null
      }
      bodyClassName="ste:p-0"
    >
      <div
        ref={controls}
        className="ste:space-y-2 ste:border-b ste:border-border ste:px-4 ste:py-3"
      >
        {view.tableId && (
          <TableCoverage workspace={workspace} state={state} tableId={view.tableId} />
        )}
        {view.spaceId && view.spaceId !== current && (
          <p className="ste:text-xs ste:text-muted-foreground">打开该对话后才能继续执行或重试。</p>
        )}
        <Input
          type="search"
          aria-label="搜索向量任务"
          placeholder="搜索记录、分组、表格或对话"
          value={filters.search}
          disabled={state.busy}
          onChange={(e) => change({ search: e.target.value })}
        />
        <div className={view.status ? "ste:grid" : "ste:grid ste:grid-cols-2 ste:gap-2"}>
          {!view.status && (
            <NativeSelect
              size="sm"
              aria-label="向量任务状态"
              className="ste:w-full ste:min-w-0"
              disabled={state.busy}
              value={filters.status}
              onChange={(e) => change({ status: e.target.value as VectorFilters["status"] })}
            >
              <option value="">全部状态</option>
              {statuses.map((value) => (
                <option key={value} value={value}>
                  {statusLabels[value]}
                </option>
              ))}
            </NativeSelect>
          )}
          <NativeSelect
            size="sm"
            aria-label="向量任务来源"
            className="ste:w-full ste:min-w-0"
            disabled={state.busy}
            value={filters.source}
            onChange={(e) => change({ source: e.target.value as VectorFilters["source"] })}
          >
            <option value="">全部来源</option>
            <option value="manual">手动</option>
            <option value="automatic">自动</option>
          </NativeSelect>
        </div>
        {view.spaceId && !view.tableId && (tables.size > 1 || filters.tableId) && (
          <NativeSelect
            size="sm"
            aria-label="按表筛选"
            className="ste:w-full ste:min-w-0"
            disabled={state.busy}
            value={filters.tableId}
            onChange={(e) => change({ tableId: e.target.value })}
          >
            <option value="">全部表格</option>
            {Array.from(tables, ([id, items]) => (
              <option key={id} value={id}>
                {items[0]?.tableName ?? id}
              </option>
            ))}
            {filters.tableId && !rows.some((task) => task.tableId === filters.tableId) && (
              <option value={filters.tableId}>已选表格（空）</option>
            )}
          </NativeSelect>
        )}
        <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
          {Object.values(filters).some(Boolean) && (
            <Button
              variant="ghost"
              size="sm"
              disabled={state.busy}
              onClick={() => (view.status ? onShowAll() : change(emptyFilters))}
            >
              清除筛选
            </Button>
          )}
          {!view.history && filtered.length > 0 && (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={state.busy}
                onClick={() =>
                  setSelection(new Set(showingAll ? [] : filtered.map((task) => task.id)))
                }
              >
                {showingAll ? "取消全选" : `全选 ${filtered.length} 项`}
              </Button>
              {selected.length > 0 && (
                <>
                  <span className="ste:text-xs ste:text-muted-foreground">
                    已选 {selected.length} 项
                  </span>
                  <Button
                    size="sm"
                    variant="destructive"
                    aria-label={`取消选中（${selected.length}）`}
                    disabled={state.busy}
                    onClick={() => onCancel(selected.map((task) => task.id))}
                  >
                    取消（{selected.length}）
                  </Button>
                  {retry.length > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`重试选中（${retry.length}）`}
                      disabled={state.busy}
                      onClick={() => onRetry(retry)}
                    >
                      重试（{retry.length}）
                    </Button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
      {visible.length === 0 && (
        <PageEmpty
          title={
            Object.values(filters).some(Boolean)
              ? "没有符合条件的任务"
              : view.history
                ? "暂无任务历史"
                : "暂无待处理任务"
          }
        />
      )}
      {visible.map((task, index) => (
        <div key={task.id} className="ste:not-last:border-b ste:border-border">
          {!view.spaceId && visible[index - 1]?.memorySpaceId !== task.memorySpaceId && (
            <h3 className="ste:bg-muted/50 ste:px-4 ste:py-2 ste:text-xs ste:font-medium ste:break-all">
              {task.memorySpaceId === current ? "当前对话" : (task.spaceName ?? task.memorySpaceId)}
            </h3>
          )}
          <VectorTaskRow
            task={task}
            state={state}
            history={!!view.history}
            checked={selection.has(task.id)}
            onCheck={(checked) =>
              setSelection((old) => {
                const next = new Set(old);
                if (checked) {
                  next.add(task.id);
                } else {
                  next.delete(task.id);
                }
                return next;
              })
            }
            onRetry={onRetry}
            onCancel={onCancel}
            onVectorRecord={onVectorRecord}
          />
        </div>
      ))}
      {filtered.length > 10 && (
        <div className="ste:border-t ste:border-border ste:p-2">
          <PagePagination
            label="向量任务分页"
            page={page}
            totalPages={totalPages}
            total={filtered.length}
            pageSize={pageSize}
            disabled={state.busy}
            onPageChange={jump}
            onPageSizeChange={(size) => {
              setPageSize(size);
              jump(1);
            }}
          />
        </div>
      )}
    </PageSection>
  );
}
