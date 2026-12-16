import { useAppearance } from "./use-appearance.ts";
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { chatIdentityKey } from "../../features/chat-binding/chat-space-manager.ts";
import type { SteMemoryRuntime } from "../../runtime.ts";
import { StEntry } from "./st-entry.tsx";
import { RecordsWorkspace } from "../pages/records-workspace.ts";
import type { RecordsContext } from "../pages/records-workspace.ts";
import { TablesWorkspace } from "../pages/tables/tables-workspace.ts";
import { TasksWorkspace } from "../pages/tasks/tasks-workspace.ts";
import { WorkbenchApp } from "../workbench.tsx";
import { FrontendPanel } from "./panel.tsx";
import { testAgentConnection } from "../../infrastructure/sillytavern/llm/st-backends-status.ts";
import { createPresetSettingsServices } from "./preset-settings.ts";
import { createMaintenanceServices } from "./maintenance-services.ts";
import { AutoFillToasts } from "./auto-fill-notifications.tsx";

export function mountRecordsFrontend(runtime: SteMemoryRuntime): void {
  const host = document.createElement("div");
  host.id = "ste-memory-frontend-host";
  host.style.display = "contents";
  document.body.appendChild(host);
  const assertContext = (context: RecordsContext) => {
    const status = runtime.manager.getStatus();
    if (
      !runtime.settings.read().enabled ||
      status?.kind !== "active" ||
      status.space.id !== context.spaceId ||
      chatIdentityKey(runtime.adapter.getChatSnapshot()) !== context.chatKey
    ) {
      throw new Error("当前对话已切换，草稿已保留，请返回原对话后保存");
    }
  };
  const workspace = new RecordsWorkspace({
    sortStorage: localStorage,
    tables: runtime.tables,
    fields: runtime.fields,
    records: runtime.records,
    assertContext,
    onSaved: async (context) => {
      if (
        runtime.manager.getStatus()?.kind === "active" &&
        chatIdentityKey(runtime.adapter.getChatSnapshot()) === context.chatKey
      ) {
        await runtime.macro.kick();
      }
    },
  });
  const tables = new TablesWorkspace({
    tables: runtime.tables,
    fields: runtime.fields,
    records: runtime.records,
    vectorIndex: runtime.vector,
    assertContext,
    onChanged: async (context) => {
      const current = runtime.manager.getStatus();
      if (
        current?.kind === "active" &&
        current.space.id === context.spaceId &&
        chatIdentityKey(runtime.adapter.getChatSnapshot()) === context.chatKey
      ) {
        await workspace.refresh();
        await runtime.macro.kick();
      }
    },
  });
  const tasks = new TasksWorkspace({
    tasks: runtime.tasks,
    trace: runtime.fillTrace,
    retryFillTaskManually: (spaceId, runId) => runtime.autoFill.retryTaskManually(spaceId, runId),
    vector: runtime.vector,
    clearVectorHistory: runtime.clearVectorHistory,
    vectorCoverage: async (spaceId, tableId) => {
      const table = await runtime.tables.find(spaceId, tableId);
      if (!table?.vectorIndex?.enabled) {
        throw new Error("表格未启用向量索引");
      }
      return runtime.vector.previewDraftSummary(
        { memorySpaceId: spaceId, tableId },
        table.vectorIndex,
        "stored",
      );
    },
    settings: runtime.settingsService,
    chatConfig: {
      readCleaningSelection: () => runtime.cleaning.readSelection(),
      writeCleaningSelection: (ruleId) => runtime.cleaning.writeSelection(ruleId),
      readAgentPresetOverride: () => runtime.agentPresetOverride.read(),
      writeAgentPresetOverride: (presetId) => runtime.agentPresetOverride.write(presetId),
    },
    messageCount: () => runtime.adapter.chatMessageCount(),
    assertContext,
  });
  createRoot(host).render(
    <StFrontend
      runtime={runtime}
      workspace={workspace}
      tables={tables}
      tasks={tasks}
      assertContext={assertContext}
    />,
  );
}

function StFrontend({
  runtime,
  workspace,
  tables,
  tasks,
  assertContext,
}: {
  runtime: SteMemoryRuntime;
  workspace: RecordsWorkspace;
  tables: TablesWorkspace;
  tasks: TasksWorkspace;
  assertContext: (context: RecordsContext) => void;
}) {
  const [open, setOpen] = useState(false);
  const [taskNavigationRequest, setTaskNavigationRequest] = useState(0);
  const openTasks = useCallback(
    (identity: string) => {
      if (chatIdentityKey(runtime.adapter.getChatSnapshot()) !== identity) {
        return;
      }
      setOpen(true);
      setTaskNavigationRequest((request) => request + 1);
    },
    [runtime],
  );
  const queryStore = runtime.queryChat.store;
  const appearance = useAppearance(runtime.settingsService);
  const status = useSyncExternalStore(
    (listener) => runtime.manager.onStatusChange(listener),
    () => runtime.manager.getStatus(),
  );
  const persistence = useSyncExternalStore(
    (listener) => runtime.persistence.onStatusChange(listener),
    () => runtime.persistence.getStatus(chatIdentityKey(runtime.adapter.getChatSnapshot())),
  );
  const writeBlockReason = useSyncExternalStore(runtime.onMemoryWriteStateChange, () => {
    const state = runtime.getMemoryWriteState();
    return state && state.kind !== "editable" ? state.message : null;
  });
  const [, refreshSettings] = useState(0);
  const synchronize = useCallback(() => {
    const current = runtime.manager.getStatus();
    const chatKey = chatIdentityKey(runtime.adapter.getChatSnapshot());
    const context =
      runtime.settings.read().enabled && current?.kind === "active" && chatKey
        ? {
            chatKey,
            spaceId: current.space.id,
            title: current.space.name,
          }
        : null;
    void workspace.setContext(context);
    void tables.setContext(context);
    void tasks.setContext(context);
  }, [runtime, workspace, tables, tasks]);
  useEffect(() => {
    synchronize();
    return runtime.manager.onStatusChange(synchronize);
  }, [runtime, synchronize]);
  const settings = useMemo(
    () => ({
      settings: runtime.settingsService,
      version: runtime.version,
      testAgentConnection,
      onChanged: () => {
        synchronize();
        refreshSettings((value) => value + 1);
      },
    }),
    [runtime, synchronize],
  );
  const macros = useMemo(
    () => ({
      settings: runtime.settingsService,
      readChatMacros: () => runtime.cleaning.readChatScopeMacros(),
      macro: runtime.macro,
      overview: () => runtime.macroOverview(),
      tables: runtime.tables,
      fields: runtime.fields,
      assertContext,
    }),
    [runtime, assertContext],
  );
  const presets = useMemo(
    () =>
      createPresetSettingsServices(
        runtime,
        async (context) => {
          if (chatIdentityKey(runtime.adapter.getChatSnapshot()) === context.chatIdentity) {
            await Promise.all([workspace.refresh(), tables.refresh(), tasks.refresh()]);
          }
        },
        (id) => {
          queryStore.cancelSpace(id);
        },
        async (context) => {
          const current = runtime.manager.getStatus();
          if (
            current?.kind === "active" &&
            current.space.id === context.spaceId &&
            chatIdentityKey(runtime.adapter.getChatSnapshot()) === context.chatIdentity
          ) {
            await Promise.all([workspace.refresh(), tables.refresh(), tasks.refresh()]);
          }
        },
      ),
    [runtime, workspace, tables, tasks, queryStore],
  );
  const tools = useMemo(() => {
    const refresh = async () => {
      if (runtime.manager.getStatus()?.kind === "active") {
        await Promise.all([workspace.refresh(), tables.refresh(), tasks.refresh()]);
      }
    };
    return {
      logs: runtime.logs,
      maintenance: createMaintenanceServices(runtime, refresh),
      query: {
        store: queryStore,
        service: runtime.queryChat,
        assertContext,
        onDataChanged: async (context: RecordsContext) => {
          assertContext(context);
          await refresh();
        },
      },
      sql: {
        console: runtime.sqlConsole,
        assertContext,
        onExecuted: async (context: RecordsContext) => {
          assertContext(context);
          runtime.retrieval.invalidate(context.spaceId);
          await refresh();
        },
      },
    };
  }, [runtime, workspace, tables, tasks, queryStore, assertContext]);
  const autoFill = useMemo(
    () => ({
      read: () => runtime.autoFill.read(),
      settings: () => runtime.autoFill.settings(),
      saveOverrides: (overrides: Parameters<typeof runtime.autoFill.saveOverrides>[0]) =>
        runtime.autoFill.saveOverrides(overrides),
      assertContext,
    }),
    [runtime, assertContext],
  );
  const { enabled, entryPlacement } = runtime.settings.read();
  const chatKey = chatIdentityKey(runtime.adapter.getChatSnapshot());
  return (
    <>
      <StEntry
        placement={entryPlacement}
        runtime={runtime}
        context={
          enabled && status?.kind === "active" && chatKey
            ? { chatKey, spaceId: status.space.id }
            : null
        }
        open={open}
        onOpen={() => setOpen(true)}
      />
      <FrontendPanel open={open} appearance={appearance}>
        <WorkbenchApp
          taskNavigationRequest={taskNavigationRequest}
          workspace={workspace}
          tables={tables}
          tasks={tasks}
          autoFill={autoFill}
          search={{ service: runtime.retrieval, assertContext }}
          cleaning={runtime.cleaning}
          macros={macros}
          presets={presets}
          tools={tools}
          settings={settings}
          active={open}
          status={status}
          persistence={persistence}
          writeBlockReason={writeBlockReason ?? undefined}
          hasPendingSnapshotWrites={() => runtime.persistence.hasPendingWrites()}
          onClose={() => setOpen(false)}
          onToggleTone={appearance.toggleTone}
          onRetryContext={() => runtime.manager.syncToCurrentChat()}
          onRecoverFileSnapshot={(preview) => runtime.manager.recoverFileSnapshot(preview)}
          onResolveBranch={(action) => {
            const current = runtime.manager.getStatus();
            if (current?.kind !== "branch-detected") {
              throw new Error("当前对话状态已变化，请重新加载");
            }
            return runtime.manager.resolveBranch(
              action === "clone" ? { action, sourceSpaceId: current.binding.spaceId } : { action },
            );
          }}
          onRetrySave={() => runtime.retryMemorySave()}
          onForceSync={() => runtime.forceSyncMemory()}
          getMessageAt={(floor) => runtime.adapter.getMessageAt(floor)}
          onJumpFloor={(floor) => runtime.adapter.scrollToFloor(floor)}
        />
      </FrontendPanel>
      <AutoFillToasts
        appearance={appearance}
        panelOpen={open}
        identity={chatIdentityKey(runtime.adapter.getChatSnapshot())}
        onOpenTasks={openTasks}
      />
    </>
  );
}
