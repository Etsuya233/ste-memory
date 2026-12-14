import {
  Item,
  ItemContent,
  ItemTitle,
  ItemDescription,
  ItemMedia,
} from "../../primitives/item.tsx";
import { JsonFilePicker } from "../../components/json-file-picker.tsx";
import { useEffect, useRef, useState } from "react";
import { ArchiveRestore, ChevronRight, Download, History, Trash2 } from "lucide-react";
import type { HistoryServices } from "./memory-history-page.tsx";
import type { RecordsContext } from "../records-workspace.ts";
import { Button } from "../../primitives/button.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { PageContent, PageHeader, type PageControls } from "../../components/page-layout.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import { SaveErrorDetails } from "../../components/save-error-details.tsx";
import { ImportFailure } from "../../../features/backup/import-diagnostic.ts";
import {
  ConfirmAction,
  usePageLeave,
  type RegisterLeaveGuard,
} from "../../components/confirmation.tsx";

export interface MaintenanceOutcome {
  kind: "done" | "applied-with-sync-issue" | "replacement-unverified";
  message: string;
  logKey?: string;
}
export interface MaintenanceImportPreview {
  recordCount: number;
  summary: string;
  confirmMessage: string;
  apply: () => Promise<MaintenanceOutcome>;
}
export interface MaintenanceServices {
  history: HistoryServices;
  currentContext: () => MaintenanceContext | null;
  exportBackup: () => Promise<boolean>;
  previewImport: (text: string) => Promise<MaintenanceImportPreview>;
  clearRecordHistory: (target: RecordsContext) => Promise<MaintenanceOutcome>;
  clearRecords: (target: MaintenanceContext) => Promise<MaintenanceOutcome>;
}

export interface MaintenanceContext extends Omit<RecordsContext, "spaceId"> {
  spaceId: RecordsContext["spaceId"] | null;
}

export function MaintenancePage({
  services,
  controls,
  onBack,
  registerLeaveGuard,
  onViewLog,
  onHistory,
}: {
  services: MaintenanceServices;
  controls: PageControls;
  onBack: () => void;
  registerLeaveGuard?: RegisterLeaveGuard;
  onViewLog: (key: string) => void;
  onHistory: () => void;
}) {
  const context = services.currentContext();
  const contextKey = JSON.stringify([context?.chatKey, context?.spaceId]);
  const [preview, setPreview] = useState<MaintenanceImportPreview | null>(null);
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorLogKey, setErrorLogKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<MaintenanceOutcome | null>(null);
  const [confirmImport, setConfirmImport] = useState(false);
  const [historyTarget, setHistoryTarget] = useState<RecordsContext | null>(null);
  const [clearTarget, setClearTarget] = useState<RecordsContext | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setPreview(null);
    setConfirmImport(false);
    setHistoryTarget(null);
    setClearTarget(null);
    setError(null);
    setErrorLogKey(null);
    setNotice(null);
    setFileName("");
    setBusy(false);
  }, [contextKey]);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const { requestLeave, confirmation } = usePageLeave({
    dirty: false,
    busy,
    scope: "maintenance",
    discard: () => setPreview(null),
    register: registerLeaveGuard,
  });
  useEffect(() => {
    if (!busy) {
      return;
    }
    const onUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [busy]);
  async function exportFile() {
    setBusy(true);
    setError(null);
    setNotice(null);
    const token = generation.current;
    try {
      const saved = await services.exportBackup();
      if (token === generation.current) {
        setNotice({ kind: "done", message: saved ? "备份文件已导出。" : "已取消导出。" });
      }
    } catch (cause) {
      if (token === generation.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (token === generation.current) {
        setBusy(false);
      }
    }
  }
  async function readFile(file: File) {
    const token = ++generation.current;
    setBusy(true);
    setError(null);
    setErrorLogKey(null);
    setNotice(null);
    setPreview(null);
    setFileName(file.name);
    try {
      const prepared = await services.previewImport(await file.text());
      if (token === generation.current) {
        setPreview(prepared);
      }
    } catch (cause) {
      if (token === generation.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setErrorLogKey(cause instanceof ImportFailure ? cause.operationId : null);
      }
    } finally {
      if (token === generation.current) {
        setBusy(false);
      }
    }
  }
  async function mutate(action: () => Promise<MaintenanceOutcome>) {
    setBusy(true);
    setError(null);
    setErrorLogKey(null);
    setNotice(null);
    const chatKey = context?.chatKey;
    try {
      const outcome = await action();
      // 导入会更换空间 ID；结果仍属于发起操作的对话，外部切聊后不可覆盖新页。
      if (services.currentContext()?.chatKey !== chatKey) {
        return;
      }
      setPreview(null);
      setFileName("");
      setHistoryTarget(null);
      setClearTarget(null);
      setConfirmImport(false);
      setNotice(outcome);
    } catch (cause) {
      if (services.currentContext()?.chatKey === chatKey) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setErrorLogKey(cause instanceof ImportFailure ? cause.operationId : null);
      }
      throw cause;
    } finally {
      if (services.currentContext()?.chatKey === chatKey) {
        setBusy(false);
      }
    }
  }
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader
        title="备份与空间维护"
        subtitle={context?.title ?? "当前对话记忆"}
        {...controls}
        busy={busy}
        onBack={() => requestLeave(onBack)}
      />
      <PageContent className="ste:space-y-4">
        {error && (
          <StatusNotice variant="destructive">
            <SaveErrorDetails message={error} />
            {errorLogKey && (
              <Button variant="link" size="xs" onClick={() => onViewLog(errorLogKey)}>
                查看本次导入日志
              </Button>
            )}
          </StatusNotice>
        )}
        {notice && (
          <StatusNotice variant={notice.kind === "done" ? "default" : "destructive"}>
            {notice.kind === "done" ? (
              notice.message
            ) : (
              <SaveErrorDetails message={notice.message} />
            )}
            {notice.logKey && (
              <Button variant="link" size="xs" onClick={() => onViewLog(notice.logKey!)}>
                查看本次导入日志
              </Button>
            )}
          </StatusNotice>
        )}

        <PageSection title="当前对话" bodyClassName="ste:p-0">
          <div className="ste:divide-y ste:divide-border">
            <div>
              <Item
                render={<button type="button" disabled={busy} />}
                onClick={() => requestLeave(onHistory)}
                className="ste:min-h-12 ste:flex-nowrap ste:gap-3 ste:rounded-none ste:border-0 ste:px-4 ste:py-2 ste:text-left ste:hover:bg-muted/60 ste:focus-visible:ring-inset"
              >
                <ItemMedia variant="icon">
                  <History />
                </ItemMedia>
                <ItemTitle className="ste:flex-1">历史版本</ItemTitle>
                <ChevronRight className="ste:size-4 ste:text-muted-foreground" />
              </Item>
            </div>
            <div>
              <Item
                render={<button type="button" disabled={busy || !context?.spaceId} />}
                aria-label="导出 JSON 文件"
                aria-describedby="backup-export-description"
                onClick={() => void exportFile()}
                className="ste:min-h-12 ste:flex-nowrap ste:gap-3 ste:rounded-none ste:border-0 ste:px-4 ste:py-2.5 ste:text-left ste:hover:bg-muted/60 ste:focus-visible:ring-inset"
              >
                <ItemMedia variant="icon">
                  <Download />
                </ItemMedia>
                <ItemContent className="ste:min-w-0">
                  <ItemTitle>导出 JSON 文件</ItemTitle>
                  <ItemDescription
                    id="backup-export-description"
                    className="ste:line-clamp-none ste:text-xs"
                  >
                    含表结构、记录、修订和证据，不含设置、向量和 Agent 会话。
                  </ItemDescription>
                </ItemContent>
              </Item>
            </div>
          </div>
        </PageSection>
        <PageSection
          title="导入备份"
          meta={<span className="ste:text-xs ste:text-muted-foreground">确认后替换当前空间</span>}
        >
          <div className="ste:flex ste:flex-col ste:gap-3">
            <JsonFilePicker
              id="backup-import-file"
              label="选择备份 JSON"
              key={contextKey}
              disabled={busy || !context}
              onFile={readFile}
            />
            {preview && (
              <div
                className="ste:flex ste:flex-col ste:gap-3 ste:rounded-xl ste:bg-muted ste:p-3"
                data-testid="backup-preview"
              >
                <p className="ste:break-all ste:text-sm ste:font-medium">{fileName}</p>
                <p className="ste:text-sm">{preview.recordCount} 条记录</p>
                <p className="ste:whitespace-pre-wrap ste:break-words ste:text-xs">
                  {preview.summary}
                </p>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => setConfirmImport(true)}
                >
                  <ArchiveRestore />
                  确认导入此文件
                </Button>
              </div>
            )}
          </div>
        </PageSection>
        <PageSection title="记忆修订历史">
          <p className="ste:mb-3 ste:text-xs ste:text-muted-foreground">
            仅删除当前空间内各条记忆的旧内容。保留当前记录、证据、填表进度和已保存的空间历史版本。
          </p>
          <Button
            variant="outline"
            disabled={busy || !context?.spaceId}
            onClick={() => {
              if (context?.spaceId) {
                setHistoryTarget({ ...context, spaceId: context.spaceId });
              }
            }}
          >
            <Trash2 />
            清空修订历史
          </Button>
        </PageSection>
        <PageSection title="清理记录">
          <p className="ste:mb-3 ste:text-xs ste:text-muted-foreground">
            保留表结构，删除记录、修订、证据和填表进度。操作无法撤销。
          </p>
          <Button
            variant="outline"
            className="ste:text-destructive ste:hover:text-destructive"
            disabled={busy || !context?.spaceId}
            onClick={() => {
              if (context?.spaceId) {
                setClearTarget({ ...context, spaceId: context.spaceId });
              }
            }}
          >
            <Trash2 />
            清除当前空间记录
          </Button>
        </PageSection>
      </PageContent>
      <ConfirmAction
        open={confirmImport && preview !== null}
        onOpenChange={setConfirmImport}
        title="确认替换当前对话的记忆空间？"
        description={preview?.confirmMessage}
        confirmLabel="执行导入"
        destructive
        onConfirm={() => mutate(preview!.apply)}
      />
      <ConfirmAction
        open={historyTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setHistoryTarget(null);
          }
        }}
        title={`清空「${historyTarget?.title ?? ""}」的修订历史？`}
        description="清空后无法从记录详情恢复旧内容。此操作无法撤销，不影响其他对话，也不会关闭修订历史开关。"
        confirmLabel="确认清空修订历史"
        destructive
        onConfirm={() => mutate(() => services.clearRecordHistory(historyTarget!))}
      />
      <ConfirmAction
        open={clearTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setClearTarget(null);
          }
        }}
        title={`清除「${clearTarget?.title ?? ""}」的全部记录？`}
        description="将删除记录、历史、证据与填表进度；表格结构保留。此操作无法撤销，建议先导出备份。"
        confirmLabel="确认清除记录"
        destructive
        onConfirm={() => mutate(() => services.clearRecords(clearTarget!))}
      />
      {confirmation}
    </div>
  );
}
