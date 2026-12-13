import { PageFooter, SaveActions } from "../components/page-layout.tsx";
import { useId, useState, type RefObject } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { ConfirmAction } from "../components/confirmation.tsx";
import type {
  StChatMessage,
  FloorJumpResult,
} from "../../infrastructure/sillytavern/chat-adapter.ts";
import type { RecordsWorkspace, RecordsSnapshot } from "./records-workspace.ts";
import { RecordFieldInput, referenceLabels } from "../components/record-fields.tsx";
import { RecordSearchText } from "../components/record-search.tsx";
import { recordSearchHit } from "../models/memory/record-search.ts";
import { copyText } from "../components/copy-text.ts";
import { formatRecordTime } from "../components/format-time.ts";
import { recordFieldValueText } from "../models/memory/record-form-model.ts";
import { Button } from "../primitives/button.tsx";
import { Badge } from "../primitives/badge.tsx";
import { Field, FieldLabel, FieldGroup } from "../primitives/field.tsx";
import { Alert, AlertTitle, AlertDescription } from "../primitives/alert.tsx";
import { Skeleton } from "../primitives/skeleton.tsx";
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from "../primitives/accordion.tsx";
import {
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
  TooltipContent,
} from "../primitives/tooltip.tsx";
export function RecordDetailPage({
  state,
  workspace,
  detailRef,
  formRef,
  formId,
  navigate,
  runHost,
  getMessageAt,
  onJumpFloor,
  writeBlocked = false,
}: {
  state: RecordsSnapshot;
  workspace: RecordsWorkspace;
  detailRef: RefObject<HTMLHeadingElement | null>;
  formRef: RefObject<HTMLFormElement | null>;
  formId: string;
  navigate: (action: () => void) => void;
  runHost: (action: () => Promise<unknown>) => Promise<void>;
  getMessageAt: (floor: number) => StChatMessage | undefined;
  onJumpFloor: (floor: number) => FloorJumpResult;
  writeBlocked?: boolean;
}) {
  const table = state.tables.find((item) => item.id === state.tableId);
  const labels = referenceLabels(state.references);
  const [deleteTarget, setDeleteTarget] = useState<typeof state.detail>(null);
  const record = state.editor?.original ?? state.detail;
  const hit =
    state.detail && !state.editor && state.viewMode === "list"
      ? recordSearchHit(state.detail, state.fields, state.search)
      : null;
  return (
    <form
      id={formId}
      ref={formRef}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void workspace.save();
      }}
      className="ste:flex ste:min-h-0 ste:flex-1 ste:flex-col"
      aria-label={state.editor ? "记录编辑" : "记录详情"}
    >
      <div
        className="ste:min-h-0 ste:flex-1 ste:overflow-y-auto ste:overscroll-contain ste:p-5"
        key={state.detailId ?? "new"}
      >
        <div className="ste:mb-6 ste:flex ste:flex-col ste:gap-2">
          <p className="ste:text-xs ste:text-muted-foreground">{table?.name}</p>
          <h2
            ref={detailRef}
            tabIndex={-1}
            className="ste:wrap-anywhere ste:text-xl ste:font-semibold ste:tracking-tight ste:outline-none"
          >
            {hit?.source === "title" ? (
              <RecordSearchText hit={hit} />
            ) : (
              (state.editor?.original?.displayText ??
              state.detail?.displayText ??
              (state.editor ? "新建记录" : "正在加载…"))
            )}
          </h2>
          {hit?.source === "id" && (
            <p className="ste:wrap-anywhere ste:text-xs ste:text-muted-foreground">
              {hit.label} <RecordSearchText hit={hit} />
            </p>
          )}
          {!state.editor && state.detail ? (
            <p className="ste:text-xs ste:text-muted-foreground">
              更新于 {formatRecordTime(state.detail.updatedAt)}
            </p>
          ) : null}
          {record ? (
            <Button
              type="button"
              variant="destructive"
              className="ste:self-start"
              data-action="delete-record"
              disabled={writeBlocked || state.saving || state.detailLoading || !!state.detailError}
              onClick={() => setDeleteTarget(record)}
            >
              <Trash2 data-icon="inline-start" />
              删除记录
            </Button>
          ) : null}
        </div>
        {state.detailLoading ? <Skeleton className="ste:h-48 ste:w-full" /> : null}
        {state.detailError ? (
          <Alert variant="destructive">
            <AlertTitle>记录暂不可用</AlertTitle>
            <AlertDescription>{state.detailError}</AlertDescription>
          </Alert>
        ) : null}
        {state.editor ? (
          <>
            {state.editor.restoredFrom ? (
              <Alert className="ste:mb-4">
                <AlertTitle>已载入历史修订</AlertTitle>
                <AlertDescription>
                  归档于 {formatRecordTime(state.editor.restoredFrom)}
                  ，点击保存后生效。 仅恢复当前启用字段；已停用字段保持当前值，已删除字段不恢复。
                </AlertDescription>
              </Alert>
            ) : null}
            <fieldset disabled={state.saving} className="ste:m-0 ste:min-w-0 ste:border-0 ste:p-0">
              <FieldGroup>
                {state.editor.fields.map((field) =>
                  field.enabled ? (
                    <RecordFieldInput
                      key={field.id}
                      field={field}
                      value={state.editor!.draft.values[field.id]!}
                      references={state.references}
                      error={state.editor!.errors[field.id]}
                      onChange={(value) => workspace.setField(field.id, value)}
                    />
                  ) : (
                    <Field key={field.id}>
                      <FieldLabel>
                        {field.name}
                        <Badge variant="secondary">已停用</Badge>
                      </FieldLabel>
                      <p className="ste:wrap-anywhere ste:whitespace-pre-wrap ste:text-muted-foreground">
                        {recordFieldValueText(
                          field,
                          state.editor!.original?.payload[field.id],
                          labels,
                        )}
                      </p>
                    </Field>
                  ),
                )}
              </FieldGroup>
            </fieldset>
            {state.editor.error ? (
              <Alert variant="destructive" className="ste:mt-6">
                <AlertTitle>
                  {state.editor.conflict ? "记录已变化，草稿已保留" : "尚未保存"}
                </AlertTitle>
                <AlertDescription>
                  {state.editor.error}
                  {state.editor.conflict ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void runHost(() =>
                          copyText(JSON.stringify(state.editor!.draft.values, null, 2)),
                        )
                      }
                    >
                      复制草稿
                    </Button>
                  ) : null}
                </AlertDescription>
              </Alert>
            ) : null}
          </>
        ) : state.detail ? (
          <div className="ste:flex ste:flex-col ste:gap-4">
            <div className="ste:divide-y ste:divide-border ste:overflow-hidden ste:rounded-xl ste:border ste:border-border">
              {state.fields.map((field) => (
                <div key={field.id} className="ste:flex ste:flex-col ste:gap-1.5 ste:px-4 ste:py-3">
                  <div className="ste:flex ste:items-center ste:gap-2">
                    <span className="ste:text-xs ste:font-medium ste:text-muted-foreground">
                      {field.name}
                    </span>
                    {!field.enabled ? <Badge variant="secondary">已停用</Badge> : null}
                  </div>
                  <p className="ste:wrap-anywhere ste:whitespace-pre-wrap ste:leading-relaxed">
                    <RecordSearchText
                      hit={hit?.fieldId === field.id ? hit : null}
                      value={recordFieldValueText(field, state.detail!.payload[field.id], labels)}
                    />
                  </p>
                  <div className="ste:flex ste:flex-wrap ste:gap-2">
                    {(state.detail!.fieldEvidence[field.id] ?? [])
                      .filter(
                        (evidence) =>
                          evidence.source_type === "sync_floor" &&
                          typeof evidence.source_id === "number",
                      )
                      .map((evidence, index) => (
                        <EvidenceChip
                          key={index}
                          floor={evidence.source_id as number}
                          getMessageAt={getMessageAt}
                          onJump={onJumpFloor}
                        />
                      ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {state.history.length && state.detail && !state.detailError ? (
          <Accordion className="ste:mt-4">
            <AccordionItem value="history">
              <AccordionTrigger>
                修订历史 <Badge variant="secondary">{state.history.length}</Badge>
              </AccordionTrigger>
              <AccordionContent>
                {state.history.map((entry) => (
                  <div key={entry.id} className="ste:mb-4 ste:flex ste:flex-col ste:gap-2">
                    <p className="ste:text-xs ste:text-muted-foreground">
                      {formatRecordTime(entry.archivedAt)}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ste:self-start"
                      data-action="restore-revision"
                      data-history-id={entry.id}
                      disabled={
                        state.saving ||
                        state.detailLoading ||
                        state.listLoading ||
                        !!state.listError
                      }
                      onClick={() =>
                        navigate(() => {
                          workspace.restoreRevision(entry.id);
                          formRef.current
                            ?.querySelector<HTMLElement>(
                              "input, textarea, select, button[role=switch]",
                            )
                            ?.focus();
                        })
                      }
                    >
                      恢复到编辑
                    </Button>
                    {state.fields.map((field) => (
                      <p key={field.id} className="ste:wrap-anywhere ste:whitespace-pre-wrap">
                        <span className="ste:mr-2 ste:text-muted-foreground">{field.name}</span>
                        {recordFieldValueText(field, entry.payload[field.id], labels)}
                      </p>
                    ))}
                  </div>
                ))}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        ) : null}
        {state.saveWarning ? (
          <Alert className="ste:mt-4">
            <AlertTitle>记录修改已提交</AlertTitle>
            <AlertDescription>{state.saveWarning}</AlertDescription>
          </Alert>
        ) : null}
      </div>
      {state.editor ? (
        <SaveActions
          saveAction="save-record"
          busy={state.saving}
          dirty={state.editor.dirty}
          disabled={writeBlocked || state.editor.conflict}
          onCancel={() => navigate(() => workspace.cancelEdit())}
        />
      ) : (
        <PageFooter>
          <>
            <span className="ste:text-xs ste:text-muted-foreground">
              {state.detail?.source.type === "manual" ? "手动记录" : "来源于对话"}
            </span>
            <Button
              data-action="edit-record"
              disabled={
                state.saving ||
                !state.detail ||
                state.detailLoading ||
                !!state.detailError ||
                state.listLoading ||
                !!state.listError
              }
              onClick={() => workspace.startEdit()}
            >
              <Pencil data-icon="inline-start" />
              编辑记录
            </Button>
          </>
        </PageFooter>
      )}
      <ConfirmAction
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
        title="删除这条记录？"
        description={
          <>
            将删除「{deleteTarget?.displayText}」。此操作无法在记录页撤销。
            {state.editor?.dirty ? "当前未保存的修改也会丢弃。" : ""}
          </>
        }
        confirmLabel="确认删除"
        disabledReason={writeBlocked ? "当前空间暂停写入，请等待保存核验完成" : undefined}
        destructive
        onConfirm={() => workspace.deleteRecord(deleteTarget!)}
      />
    </form>
  );
}

function EvidenceChip({
  floor,
  getMessageAt,
  onJump,
}: {
  floor: number;
  getMessageAt: (floor: number) => StChatMessage | undefined;
  onJump: (floor: number) => FloorJumpResult;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const message = open ? getMessageAt(floor) : undefined;
  return (
    <TooltipProvider delay={200}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          render={<Button variant="secondary" size="xs" />}
          aria-label={`查看楼层 ${floor} 的证据`}
          aria-describedby={open ? id : undefined}
          onClick={() => {
            setOpen(true);
            const result = onJump(floor);
            if (result.kind !== "jumped") {
              setHint("当前对话中未找到对应消息");
            }
          }}
        >
          #{floor}
        </TooltipTrigger>
        <TooltipContent
          id={id}
          role="tooltip"
          className="ste:max-w-72 ste:flex-col ste:items-start"
        >
          <span className="ste:font-medium">{message?.name ?? `楼层 ${floor}`}</span>
          <span className="ste:max-h-40 ste:overflow-y-auto ste:whitespace-pre-wrap ste:wrap-anywhere">
            {message?.content ?? "当前对话中未找到对应消息"}
          </span>
          {hint ? <span>{hint}</span> : null}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
