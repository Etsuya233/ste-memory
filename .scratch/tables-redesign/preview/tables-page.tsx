import { SchemaEditorFields } from "../../components/schema-editor-fields.tsx";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { PageSection } from "../../components/page-section.tsx";
import { ChevronRight, Plus, Table2, Trash2, Network, PanelsTopLeft } from "lucide-react";
import type { MemoryFieldId } from "../../../features/memory/index.ts";
import { Button } from "../../primitives/button.tsx";
import { usePrimitivesActive } from "../../primitives/provider.tsx";
import { ItemGroup } from "../../primitives/item.tsx";
import { cn } from "../../primitives/utils.ts";
import {
  PageHeader,
  PageContent,
  SaveActions,
  type PageControls,
} from "../../components/page-layout.tsx";
import { PageEmpty, PageError, StatusNotice } from "../../components/page-state.tsx";
import { usePageScroll } from "../../components/use-page-scroll.ts";
import {
  ConfirmAction,
  usePageLeave,
  type RegisterLeaveGuard,
} from "../../components/confirmation.tsx";
import { displayStrategySummary } from "../../models/memory/display-strategy-model.ts";
import { FIELD_TYPE_LABELS } from "../../models/memory/table-list-model.ts";
import type { TablesWorkspace } from "./tables-workspace.ts";
import { VectorPreviewContent } from "./vector-preview-content.tsx";

export function TablesPage({
  workspace,
  controls,
  registerLeaveGuard,
  writeBlockReason,
}: {
  workspace: TablesWorkspace;
  controls: PageControls;
  registerLeaveGuard?: RegisterLeaveGuard;
  writeBlockReason?: string;
}) {
  const state = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const active = usePrimitivesActive();
  useLayoutEffect(() => {
    if (!active) {
      return;
    }
    const preview = workspace.getSnapshot().vectorPreview;
    if (preview?.record) {
      void workspace.selectVectorRecord(preview.record.id);
    } else if (preview) {
      void workspace.loadVectorRecords(preview.page);
    }
  }, [workspace, active]);
  const contextKey = [state.context?.chatKey, state.context?.spaceId];
  const viewKey = JSON.stringify([
    ...contextKey,
    state.tableId,
    state.editor?.kind ?? null,
    state.editor?.kind === "field" ? state.editor.original?.id : null,
    ...(state.vectorPreview
      ? [
          "vector-preview",
          state.vectorPreview.record?.id ?? null,
          state.vectorPreview.page,
          state.vectorPreview.search,
        ]
      : []),
  ]);
  const scroll = usePageScroll(
    workspace,
    viewKey,
    active && !state.loading && !state.vectorPreview?.loading,
    !state.editor || state.editor.kind === "vector" || !!state.vectorPreview,
  );
  const [deletion, setDeletion] = useState<{
    kind: "table" | "field" | "vectors";
    fieldId?: MemoryFieldId;
    name: string;
  } | null>(null);
  useEffect(() => setDeletion(null), [state.context?.chatKey, state.context?.spaceId]);
  const { requestLeave, confirmation } = usePageLeave({
    dirty: !!state.editor?.dirty,
    busy: state.saving,
    scope: JSON.stringify([state.context?.chatKey, state.context?.spaceId]),
    discard: workspace.discard,
    register: registerLeaveGuard,
  });
  const table = state.tables.find((item) => item.id === state.tableId);
  const [managing, setManaging] = useState(false);
  useEffect(
    () => setManaging(false),
    [state.context?.chatKey, state.context?.spaceId, state.tableId, state.editor?.kind],
  );
  const listing = !state.editor && !state.tableId && !state.vectorPreview;
  const back = () => {
    if (state.vectorPreview) {
      if (state.vectorPreview.record) {
        void workspace.selectVectorRecord(null);
      } else {
        workspace.closeVectorPreview();
      }
      return;
    }
    requestLeave(() => {
      if (state.editor) {
        workspace.discard();
      } else {
        void workspace.selectTable(null);
      }
    });
  };
  const title = state.vectorPreview
    ? state.vectorPreview.record
      ? "向量输入预览"
      : "选择预览记录"
    : state.editor
      ? {
          table: state.editor.kind === "table" && !state.editor.original ? "创建表格" : "编辑表格",
          field: state.editor.kind === "field" && !state.editor.original ? "新增字段" : "编辑字段",
          display: "显示策略",
          vector: "向量索引",
        }[state.editor.kind]
      : (table?.name ?? "表格");
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader
        title={title}
        subtitle={
          state.vectorPreview
            ? `${state.vectorPreview.configuration ? "当前草稿" : "已保存配置"} · ${state.context?.title}`
            : state.editor
              ? (table?.name ?? state.context?.title)
              : state.context?.title
        }
        icon={Table2}
        onBack={state.tableId || state.editor ? back : undefined}
        {...controls}
        busy={state.saving}
      />
      <PageContent
        key={viewKey}
        ref={scroll.ref}
        onScroll={scroll.onScroll}
        data-page-scroll="tables"
      >
        <fieldset
          disabled={state.saving}
          className={cn(
            "ste:mx-auto ste:flex ste:w-full ste:min-w-0 ste:flex-col ste:border-0 ste:p-0",
            listing || (table && !state.editor) ? "ste:gap-4" : "ste:max-w-3xl ste:gap-4",
          )}
        >
          {state.error ? (
            <PageError
              title="操作失败"
              error={state.error}
              onRetry={!state.editor ? () => void workspace.refresh() : undefined}
            />
          ) : null}
          {state.notice ? <StatusNotice>{state.notice}</StatusNotice> : null}
          {!state.context ? (
            <PageEmpty title="请选择对话" />
          ) : state.loading ? (
            <p role="status">正在加载表结构…</p>
          ) : null}
          {state.vectorPreview ? (
            <VectorPreviewContent workspace={workspace} preview={state.vectorPreview} />
          ) : state.editor ? (
            <form
              id="ste-table-editor"
              onSubmit={(event) => {
                event.preventDefault();
                void workspace.save();
              }}
            >
              <fieldset
                disabled={state.saving}
                className="ste:flex ste:min-w-0 ste:flex-col ste:gap-4 ste:border-0 ste:p-0"
              >
                <SchemaEditorFields
                  state={state}
                  editor={
                    state.editor.kind === "table" || state.editor.kind === "field"
                      ? { ...state.editor, original: !!state.editor.original }
                      : state.editor
                  }
                  onChange={(editor) => {
                    if (editor.kind === "table" && state.editor?.kind === "table") {
                      workspace.change({ ...editor, original: state.editor.original });
                    } else if (editor.kind === "field" && state.editor?.kind === "field") {
                      workspace.change({ ...editor, original: state.editor.original });
                    } else if (editor.kind === "display" || editor.kind === "vector") {
                      workspace.change(editor);
                    }
                  }}
                />
                {state.editor.kind === "display" || state.editor.kind === "vector" ? (
                  <>
                    <div
                      className={
                        state.editor.kind === "vector"
                          ? "ste:grid ste:grid-cols-2 ste:gap-2"
                          : "ste:grid"
                      }
                    >
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void workspace.preview()}
                      >
                        {state.editor.kind === "vector" ? "向量状态" : "预览当前草稿"}
                      </Button>
                      {state.editor.kind === "vector" ? (
                        <Button
                          type="button"
                          variant="outline"
                          data-action="preview-vector-records"
                          onClick={() => void workspace.openVectorPreview()}
                        >
                          逐条预览
                        </Button>
                      ) : null}
                    </div>
                    {state.previews.map((preview, index) => (
                      <div
                        key={index}
                        className="ste:rounded-xl ste:bg-muted ste:p-3 ste:break-words"
                      >
                        {preview}
                      </div>
                    ))}
                  </>
                ) : null}
              </fieldset>
            </form>
          ) : table ? (
            <div className="ste:@container">
              <div className="ste:grid ste:grid-cols-1 ste:items-start ste:gap-4 ste:@min-[710px]:grid-cols-[1.2fr_1fr] ste:@min-[710px]:grid-rows-[auto_1fr]">
                <div className="ste:min-w-0 ste:@min-[710px]:col-start-2 ste:@min-[710px]:row-start-1">
                  <PageSection
                    title={<span className="ste:break-all">{table.key}</span>}
                    bodyClassName="ste:divide-y ste:divide-border ste:p-0"
                    meta={
                      <span className="ste:text-xs ste:text-muted-foreground">
                        {table.enabled ? "已启用" : "已停用"}
                      </span>
                    }
                    action={
                      <Button variant="outline" size="sm" onClick={() => workspace.begin("table")}>
                        编辑表格
                      </Button>
                    }
                  >
                    {table.description?.trim() && (
                      <p className="ste:whitespace-pre-wrap ste:break-words ste:text-sm ste:px-4 ste:py-3">
                        {table.description}
                      </p>
                    )}
                    {table.prompt && (
                      <details className="ste:px-4 ste:py-3 ste:text-sm">
                        <summary className="ste:cursor-pointer ste:font-medium">填写提示词</summary>
                        <p className="ste:mt-2 ste:whitespace-pre-wrap ste:break-words">
                          {table.prompt}
                        </p>
                      </details>
                    )}
                    <button
                      type="button"
                      className="ste:flex ste:w-full ste:min-h-11 ste:cursor-pointer ste:appearance-none ste:items-center ste:gap-3 ste:border-0 ste:bg-transparent ste:px-4 ste:py-2 ste:text-left ste:text-sm ste:font-medium ste:text-foreground ste:hover:bg-muted/60 ste:focus-visible:ring-inset ste:focus-visible:ring-2 ste:focus-visible:ring-ring ste:outline-none"
                      onClick={() => workspace.begin("display")}
                    >
                      <PanelsTopLeft className="ste:size-4 ste:shrink-0" />
                      显示策略
                      <span className="ste:min-w-0 ste:flex-1 ste:truncate ste:text-right ste:text-xs ste:font-normal ste:text-muted-foreground">
                        {table.displayStrategy?.type === "template"
                          ? "字段模板"
                          : table.displayStrategy
                            ? displayStrategySummary(table.displayStrategy, state.fields).replace(
                                /^显示字段：/,
                                "",
                              )
                            : "未配置"}
                      </span>
                      <ChevronRight className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
                    </button>
                    <button
                      type="button"
                      className="ste:flex ste:w-full ste:min-h-11 ste:cursor-pointer ste:appearance-none ste:items-center ste:gap-3 ste:border-0 ste:bg-transparent ste:px-4 ste:py-2 ste:text-left ste:text-sm ste:font-medium ste:text-foreground ste:hover:bg-muted/60 ste:focus-visible:ring-inset ste:focus-visible:ring-2 ste:focus-visible:ring-ring ste:outline-none"
                      onClick={() => {
                        scroll.forget(
                          JSON.stringify([...contextKey, state.tableId, "vector", null]),
                        );
                        workspace.begin("vector");
                      }}
                    >
                      <Network className="ste:size-4 ste:shrink-0" />
                      向量索引
                      <span className="ste:ml-auto ste:text-xs ste:font-normal ste:text-muted-foreground">
                        {table.vectorIndex?.enabled ? "已启用" : "未启用"}
                      </span>
                      <ChevronRight className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
                    </button>
                  </PageSection>
                </div>
                <div className="ste:min-w-0 ste:@min-[710px]:col-start-1 ste:@min-[710px]:row-start-1 ste:@min-[710px]:row-span-2">
                  <PageSection
                    title={
                      <span>
                        字段{" "}
                        <span className="ste:ml-1 ste:font-normal ste:text-muted-foreground">
                          {state.fields.length}
                        </span>
                      </span>
                    }
                    bodyClassName="ste:p-0"
                    action={
                      <>
                        {state.fields.length > 0 && (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-pressed={managing}
                            onClick={() => setManaging(!managing)}
                          >
                            {managing ? "完成" : "管理"}
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => workspace.begin("field")}
                        >
                          <Plus />
                          新增字段
                        </Button>
                      </>
                    }
                  >
                    {state.fields.length ? (
                      <ItemGroup className="ste:gap-0 ste:divide-y ste:divide-border">
                        {state.fields.map((field) => (
                          <div
                            key={field.id}
                            role="listitem"
                            className="ste:flex ste:items-center ste:gap-1"
                          >
                            <button
                              type="button"
                              className="ste:flex ste:w-full ste:min-h-11 ste:cursor-pointer ste:appearance-none ste:items-center ste:gap-3 ste:border-0 ste:bg-transparent ste:px-4 ste:py-2 ste:text-left ste:text-sm ste:font-medium ste:text-foreground ste:hover:bg-muted/60 ste:focus-visible:ring-inset ste:focus-visible:ring-2 ste:focus-visible:ring-ring ste:outline-none ste:min-w-0 ste:flex-1"
                              onClick={() => workspace.begin("field", field)}
                            >
                              <span className="ste:flex ste:flex-1 ste:min-w-0 ste:items-baseline ste:flex-wrap ste:gap-x-2">
                                <span className="ste:text-sm ste:font-medium ste:break-all">
                                  {field.name}
                                  {field.required ? " *" : ""}
                                </span>

                                <span className="ste:font-normal ste:text-xs ste:text-muted-foreground ste:break-all">
                                  {field.key}
                                </span>
                              </span>
                              <span className="ste:shrink-0 ste:text-xs ste:font-normal ste:text-muted-foreground">
                                {field.enabled ? "" : "停用 · "}
                                {FIELD_TYPE_LABELS[field.type]}
                              </span>
                              {!managing && (
                                <ChevronRight className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
                              )}
                            </button>
                            {managing && (
                              <div className="ste:pr-3">
                                {" "}
                                <Button
                                  variant="destructive"
                                  size="icon"
                                  aria-label={`删除字段 ${field.name}`}
                                  disabled={!!writeBlockReason || state.saving}
                                  onClick={() =>
                                    setDeletion({
                                      kind: "field",
                                      fieldId: field.id,
                                      name: field.name,
                                    })
                                  }
                                >
                                  <Trash2 />
                                </Button>
                              </div>
                            )}
                          </div>
                        ))}
                      </ItemGroup>
                    ) : (
                      <div className="ste:p-4">
                        <PageEmpty title="尚未添加字段" />
                      </div>
                    )}
                  </PageSection>
                </div>
                <div className="ste:flex ste:flex-col ste:gap-4 ste:min-w-0 ste:@min-[710px]:col-start-2 ste:@min-[710px]:row-start-2 ste:@min-[710px]:self-start">
                  {table.vectorIndex?.enabled ? (
                    <PageSection title="索引维护">
                      <div className="ste:flex ste:flex-wrap ste:gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={state.saving}
                          onClick={() => void workspace.index("build").catch(() => {})}
                        >
                          补建索引
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={state.saving}
                          onClick={() => void workspace.index("rebuild").catch(() => {})}
                        >
                          强制重算
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={state.saving}
                          onClick={() => setDeletion({ kind: "vectors", name: table.name })}
                        >
                          清除向量
                        </Button>
                      </div>
                    </PageSection>
                  ) : null}

                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={!!writeBlockReason || state.saving}
                    className="ste:self-start"
                    onClick={() => setDeletion({ kind: "table", name: table.name })}
                  >
                    <Trash2 />
                    删除表格
                  </Button>
                </div>
              </div>
            </div>
          ) : !state.loading && state.context ? (
            <PageSection
              title={"共 " + state.tables.length + " 张表"}
              action={
                <Button
                  size="sm"
                  data-action="create-table"
                  disabled={!!writeBlockReason || state.saving || !state.context}
                  onClick={() => workspace.begin("table")}
                >
                  <Plus />
                  创建表格
                </Button>
              }
              bodyClassName="ste:p-0"
            >
              {state.tables.length ? (
                <ItemGroup
                  aria-label="表格列表"
                  className="ste:gap-0 ste:divide-y ste:divide-border"
                >
                  {state.tables.map((item) => (
                    <div key={item.id} role="listitem">
                      <button
                        className="ste:flex ste:w-full ste:min-h-11 ste:cursor-pointer ste:appearance-none ste:items-center ste:gap-3 ste:border-0 ste:bg-transparent ste:px-4 ste:py-2 ste:text-left ste:text-sm ste:font-medium ste:text-foreground ste:hover:bg-muted/60 ste:focus-visible:ring-inset ste:focus-visible:ring-2 ste:focus-visible:ring-ring ste:outline-none ste:min-h-12 ste:py-3"
                        type="button"
                        data-action="open-table"
                        onClick={() => {
                          scroll.forget(JSON.stringify([...contextKey, item.id, null, null]));
                          void workspace.selectTable(item.id);
                        }}
                      >
                        <Table2 className="ste:size-4 ste:shrink-0" />
                        <span className="ste:flex ste:flex-1 ste:min-w-0 ste:flex-col ste:gap-1">
                          <span className="ste:flex ste:items-center ste:justify-between ste:gap-2">
                            <span className="ste:min-w-0 ste:break-all">
                              {item.name}
                              {!item.enabled && (
                                <span className="ste:ml-2 ste:font-normal ste:text-muted-foreground ste:text-xs">
                                  已停用
                                </span>
                              )}
                            </span>
                            <span className="ste:max-w-1/2 ste:truncate ste:text-xs ste:text-muted-foreground ste:font-normal">
                              {item.key}
                            </span>
                          </span>
                          {item.description && (
                            <span className="ste:line-clamp-1 ste:break-all ste:text-xs ste:font-normal ste:text-muted-foreground">
                              {item.description}
                            </span>
                          )}
                        </span>
                        <ChevronRight className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
                      </button>
                    </div>
                  ))}
                </ItemGroup>
              ) : (
                <div className="ste:p-4">
                  <PageEmpty
                    title="还没有表格"
                    description="创建一张表，定义需要保存的记忆结构。"
                  />
                </div>
              )}
            </PageSection>
          ) : null}
        </fieldset>
      </PageContent>
      {state.editor && !state.vectorPreview ? (
        <SaveActions
          formId="ste-table-editor"
          busy={state.saving}
          dirty={state.editor.dirty}
          disabled={!!writeBlockReason}
          onCancel={back}
          saveAction={`save-${state.editor.kind}`}
        />
      ) : null}
      {confirmation}
      <ConfirmAction
        open={deletion !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeletion(null);
          }
        }}
        title={`删除${deletion?.name ?? ""}${deletion?.kind === "vectors" ? "的向量" : ""}？`}
        description={
          deletion?.kind === "table"
            ? "表格、字段及表内记录将被删除，其他表对这些记录的引用可能失效。此操作无法撤销。"
            : deletion?.kind === "field"
              ? "删除后此字段的数据将不可用；显示策略依赖的字段需要先更换显示策略。此操作无法撤销。"
              : "将清除这张表的向量索引，记忆正文、证据与修订保留。之后需要重新补建才能用于向量检索。"
        }
        confirmLabel="确认删除"
        disabledReason={writeBlockReason}
        destructive
        onConfirm={async () => {
          if (deletion?.kind === "vectors") {
            await workspace.index("clear");
          } else {
            await workspace.remove(deletion?.fieldId);
          }
          setDeletion(null);
        }}
      />
    </div>
  );
}
