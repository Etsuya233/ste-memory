import type { ChatSnapshotSaveStatus } from "../features/chat-mirror/chat-snapshot-persistence.ts";
import type { MemoryRecordId, MemoryTableId } from "../features/memory/index.ts";
import { SnapshotSaveNotice } from "./components/snapshot-save-notice.tsx";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BookOpen, TableProperties, ListTodo, Settings, MessageCircle } from "lucide-react";
import { Button } from "./primitives/button.tsx";
import { RecordsPage, type RecordsPageProps } from "./pages/records-page.tsx";
import type { NavigationGuard } from "./components/confirmation.tsx";
import { TablesPage } from "./pages/tables/tables-page.tsx";
import type { TablesWorkspace } from "./pages/tables/tables-workspace.ts";
import type { TasksWorkspace } from "./pages/tasks/tasks-workspace.ts";
import type { AutoFillServices } from "./pages/tasks/auto-fill-overrides.tsx";
import { TasksPage } from "./pages/tasks/tasks-page.tsx";
import {
  SettingsPage,
  type SettingsServices,
  type SettingsSection,
} from "./pages/settings/SettingsPage.tsx";
import type { SearchServices } from "./pages/search/search-page.tsx";
import { QueryPage } from "./pages/query/query-page.tsx";
import type { CleaningServices } from "./pages/settings/cleaning-rules-page.tsx";
import type { MacroServices } from "./pages/settings/macros-page.tsx";
import type { PresetSettingsServices } from "./pages/settings/preset-settings-services.ts";
import type { SettingsTools } from "./pages/settings/SettingsPage.tsx";
import { PageHeader } from "./components/page-layout.tsx";
import { PageEmpty } from "./components/page-state.tsx";
import { StatusNotice } from "./components/page-state.tsx";

export interface WorkbenchProps extends Omit<RecordsPageProps, "onOpenBackupImport"> {
  persistence: ChatSnapshotSaveStatus;
  onRetrySave: () => Promise<void>;
  onForceSync: () => Promise<void>;
  hasPendingSnapshotWrites: () => boolean;
  tables: TablesWorkspace;
  tasks: TasksWorkspace;
  autoFill: AutoFillServices;
  settings: SettingsServices;
  search: SearchServices;
  cleaning: CleaningServices;
  macros: MacroServices;
  presets: PresetSettingsServices;
  tools: SettingsTools;
  active?: boolean;
  taskNavigationRequest?: number;
}

export function WorkbenchApp(props: WorkbenchProps) {
  const [page, setPage] = useState<"records" | "tables" | "tasks" | "query" | "settings">(
    "records",
  );
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("overview");
  const [logKey, setLogKey] = useState("");
  const [logSummary, setLogSummary] = useState("");
  const [logReturn, setLogReturn] = useState<"settings" | "tasks">("settings");
  const { context } = useSyncExternalStore(props.workspace.subscribe, props.workspace.getSnapshot);
  const recordRequest = useRef(0);
  useEffect(() => {
    return () => {
      recordRequest.current++;
    };
  }, [page, props.active]);
  async function openRecord(tableId: MemoryTableId, recordId: MemoryRecordId) {
    if (!context) {
      throw new Error("请先打开对话");
    }
    const request = ++recordRequest.current;
    const epoch = props.search.service.getState().epoch;
    const current = () =>
      request === recordRequest.current && epoch === props.search.service.getState().epoch;
    props.search.assertContext(context);
    if (props.workspace.getSnapshot().editor?.dirty) {
      throw new Error("请先在记录页保存或放弃当前草稿");
    }
    await props.workspace.selectTable(tableId);
    if (!current()) {
      return;
    }
    props.search.assertContext(context);
    await props.workspace.openRecord(recordId);
    if (current()) {
      props.search.assertContext(context);
      navigate(() => setPage("records"));
    }
  }
  const leaveGuard = useRef<NavigationGuard | null>(null);
  const registerLeaveGuard = useCallback((guard: NavigationGuard | null) => {
    leaveGuard.current = guard;
  }, []);
  const navigate = useCallback((action: () => void) => {
    if (leaveGuard.current) {
      leaveGuard.current(action);
    } else {
      action();
    }
  }, []);
  useEffect(() => {
    if (props.taskNavigationRequest) {
      navigate(() => {
        props.tasks.setTaskTab("fill");
        setPage("tasks");
      });
    }
  }, [props.taskNavigationRequest, props.tasks, navigate]);
  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      if (
        props.hasPendingSnapshotWrites() ||
        props.workspace.hasUnsavedChanges() ||
        props.tables.hasUnsavedChanges() ||
        props.tasks.hasUnsavedChanges() ||
        props.tools.query.store.hasPendingWrites() ||
        props.tools.query.store.storageError() !== null
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [
    props.workspace,
    props.tables,
    props.tasks,
    props.tools.query.store,
    props.hasPendingSnapshotWrites,
  ]);
  const controls = { onClose: () => navigate(props.onClose), onToggleTone: props.onToggleTone };
  const enabled = props.settings.settings.read().enabled;
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col ste:md:flex-row">
      <div className="ste:flex ste:min-h-0 ste:min-w-0 ste:flex-1 ste:flex-col">
        {/* 对话或空间变化即销毁请求展示，A → B → A 也不会接收旧请求的迟到错误。 */}
        <SnapshotSaveNotice
          key={JSON.stringify([context?.chatKey, context?.spaceId])}
          status={props.persistence}
          available={context !== null}
          onRetry={props.onRetrySave}
        />
        {props.status?.kind === "active" &&
        props.status.recoveredFromFile &&
        props.persistence.kind === "verified" &&
        props.persistence.operation === "replacement" ? (
          <StatusNotice>记忆已从聊天文件恢复并核验。</StatusNotice>
        ) : null}
        {props.writeBlockReason ? <StatusNotice>{props.writeBlockReason}</StatusNotice> : null}
        <div className="ste:min-h-0 ste:flex-1">
          {!enabled && page !== "settings" ? (
            <div className="ste:flex ste:h-full ste:flex-col">
              <PageHeader title="记忆工作台" {...controls} />
              <PageEmpty
                title="插件已停用"
                description="在设置页重新开启后，可以继续查看和管理当前对话的记忆。"
              />
            </div>
          ) : page === "records" ? (
            <RecordsPage
              {...props}
              {...controls}
              registerLeaveGuard={registerLeaveGuard}
              onOpenBackupImport={() =>
                navigate(() => {
                  setSettingsSection("maintenance");
                  setPage("settings");
                })
              }
            />
          ) : page === "tables" ? (
            <TablesPage
              workspace={props.tables}
              onOpenQueue={(tableId) =>
                navigate(() => {
                  props.tasks.openVector(tableId);
                  setPage("tasks");
                })
              }
              controls={controls}
              registerLeaveGuard={registerLeaveGuard}
              writeBlockReason={props.writeBlockReason}
            />
          ) : page === "query" ? (
            <QueryPage
              {...props.tools.query}
              context={context}
              controls={controls}
              registerLeaveGuard={registerLeaveGuard}
              writeBlockReason={props.writeBlockReason}
            />
          ) : page === "tasks" ? (
            <TasksPage
              workspace={props.tasks}
              onVectorRecord={openRecord}
              onVectorEmbedding={() =>
                navigate(() => {
                  setSettingsSection("embedding");
                  setPage("settings");
                })
              }
              autoFill={props.autoFill}
              settings={props.settings.settings}
              onOpenLog={(key, summary) =>
                navigate(() => {
                  setLogKey(key);
                  setLogSummary(summary ?? "");
                  setLogReturn("tasks");
                  setSettingsSection("logs");
                  setPage("settings");
                })
              }
              controls={controls}
              registerLeaveGuard={registerLeaveGuard}
              active={props.active ?? true}
              writeBlockReason={props.writeBlockReason}
            />
          ) : (
            <SettingsPage
              persistence={props.persistence}
              onForceSync={props.onForceSync}
              services={props.settings}
              controls={controls}
              registerLeaveGuard={registerLeaveGuard}
              initialSection={settingsSection}
              onEmbeddingBack={settingsSection === "embedding" ? () => setPage("tasks") : undefined}
              initialLogKey={logKey}
              logTitle={logReturn === "tasks" ? "任务日志" : undefined}
              logContext={logSummary}
              logBackLabel={logReturn === "tasks" ? "返回任务" : undefined}
              onLogBack={logReturn === "tasks" ? () => setPage("tasks") : undefined}
              cleaning={props.cleaning}
              macros={props.macros}
              presets={props.presets}
              context={context}
              tools={props.tools}
              search={props.search}
              onSearchRecord={openRecord}
              onSearchIndex={() => navigate(() => setPage("tables"))}
              active={props.active ?? true}
            />
          )}
        </div>
      </div>
      <nav
        data-slot="workbench-nav"
        aria-label="工作台页面"
        className="ste:flex ste:shrink-0 ste:gap-1 ste:border-t ste:border-border ste:bg-background ste:px-3 ste:pt-2 ste:pb-[max(0.5rem,env(safe-area-inset-bottom))] ste:md:order-first ste:md:w-20 ste:md:flex-col ste:md:justify-start ste:md:border-t-0 ste:md:border-r ste:md:p-2 ste:md:pt-4"
      >
        {(
          [
            { id: "records", label: "记录", icon: BookOpen },
            { id: "tables", label: "表格", icon: TableProperties },
            { id: "tasks", label: "任务", icon: ListTodo },
            { id: "query", label: "Agent", icon: MessageCircle },
            { id: "settings", label: "设置", icon: Settings },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            variant={page === id ? "secondary" : "ghost"}
            className="ste:h-auto ste:min-h-12 ste:flex-1 ste:flex-col ste:gap-1 ste:py-2 ste:transition-colors ste:md:h-14 ste:md:flex-none"
            aria-current={page === id ? "page" : undefined}
            data-action={`nav-${id}`}
            onClick={() => {
              if (page !== id) {
                navigate(() => {
                  if (id === "settings") {
                    setSettingsSection("overview");
                    setLogKey("");
                    setLogSummary("");
                    setLogReturn("settings");
                  }
                  setPage(id);
                });
              }
            }}
          >
            <Icon />
            <span className="ste:text-xs">{label}</span>
          </Button>
        ))}
      </nav>
    </div>
  );
}
