import { AppearanceContext } from "../../appearance/context.ts";
import { SettingsTransferPage } from "./settings-transfer-page.tsx";
import { AppearancePage } from "./appearance-page.tsx";
import { useContext, useState } from "react";
import type { ChatSnapshotSaveStatus } from "../../../features/chat-mirror/chat-snapshot-persistence.ts";
import { SnapshotSyncControl } from "./snapshot-sync-control.tsx";
import {
  Archive,
  FileJson,
  Braces,
  ChevronRight,
  Database,
  Eraser,
  ListOrdered,
  MessagesSquare,
  Network,
  Palette,
  Plug,
  ScanSearch,
  ScrollText,
  Settings,
  SlidersHorizontal,
  Table2,
  Timer,
  type LucideIcon,
} from "lucide-react";
import { AutoFillSettingsPage } from "./auto-fill-settings-page.tsx";
import { ConnectionsPage } from "./connections-page.tsx";
import { EmbeddingSettingsPage } from "./embedding-settings-page.tsx";
import { RerankSettingsPage } from "./rerank-settings-page.tsx";
import { CleaningRulesPage, type CleaningServices } from "./cleaning-rules-page.tsx";
import { MacrosPage, type MacroServices } from "./macros-page.tsx";
import { AgentPresetsPage } from "./agent-presets-page.tsx";
import { TablePresetsPage } from "./table-presets-page.tsx";
import type { PresetSettingsServices } from "./preset-settings-services.ts";
import { listTablePresets } from "../../../features/table-presets/preset-model.ts";
import { SYSTEM_TABLE_PRESET } from "../../../features/table-presets/system-preset.ts";
import type { RecordsContext } from "../records-workspace.ts";
import { LogsPage } from "../activity/logs-page.tsx";
import { MaintenancePage, type MaintenanceServices } from "../maintenance/maintenance-page.tsx";
import { MemoryHistoryPage } from "../maintenance/memory-history-page.tsx";
import { MemoryHistorySettingsPage } from "./memory-history-settings-page.tsx";
import type { QueryServices } from "../query/query-page.tsx";
import {
  SearchPage,
  type SearchDraft,
  type SearchServices,
  type SearchPageProps,
} from "../search/search-page.tsx";
import { SqlPage, type SqlServices } from "../sql/sql-page.tsx";
import type { LogRepository } from "../../../features/logging/log.ts";
import type { PluginSettings } from "../../../features/settings/plugin-settings.ts";
import { BasicSettingsPage } from "./basic-settings-page.tsx";
import { Item, ItemGroup, ItemMedia, ItemTitle } from "../../primitives/item.tsx";
import { PageHeader, PageContent, type PageControls } from "../../components/page-layout.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { SwitchField } from "../../components/form-fields.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import { usePageLeave, type RegisterLeaveGuard } from "../../components/confirmation.tsx";
import { usePageScroll } from "../../components/use-page-scroll.ts";
import { setPluginEnabled, type SettingsServices } from "./settings-actions.ts";

export type { SettingsServices } from "./settings-actions.ts";

export type SettingsSection =
  | "overview"
  | "basic"
  | "appearance"
  | "connections"
  | "embedding"
  | "rerank"
  | "auto-fill"
  | "cleaning"
  | "macros"
  | "agent-presets"
  | "table-presets"
  | "logs"
  | "transfer"
  | "maintenance"
  | "history"
  | "history-settings"
  | "search"
  | "sql";

export interface SettingsTools {
  logs: Pick<LogRepository, "recent" | "byKey" | "clearAll">;
  maintenance: MaintenanceServices;
  query: QueryServices;
  sql: SqlServices;
}

type SettingsPageProps = {
  services: SettingsServices;
  controls: PageControls;
  registerLeaveGuard?: RegisterLeaveGuard;
  persistence: ChatSnapshotSaveStatus;
  onForceSync: () => Promise<void>;
  cleaning: CleaningServices;
  macros: MacroServices;
  presets: PresetSettingsServices;
  context: RecordsContext | null;
  tools: SettingsTools;
  search: SearchServices;
  onSearchRecord: SearchPageProps["onRecord"];
  onSearchIndex: SearchPageProps["onIndex"];
  active: boolean;
};

const settingGroups = [
  {
    label: "连接与填写",
    items: [
      ["connections", "Agent 连接", Plug],
      ["embedding", "Embedding 连接", Network],
      ["rerank", "重排设置", ListOrdered],
      ["auto-fill", "自动填表", Timer],
    ],
  },
  {
    label: "预设与规则",
    items: [
      ["agent-presets", "Agent 提示词预设", MessagesSquare],
      ["table-presets", "表格预设", Table2],
      ["cleaning", "清洗规则", Eraser],
      ["macros", "记忆宏", Braces],
    ],
  },
  {
    label: "工具与维护",
    wide: true,
    items: [
      ["logs", "运行日志", ScrollText],
      ["search", "向量搜索", ScanSearch],
      ["transfer", "配置导入与导出", FileJson],
      ["maintenance", "备份与空间维护", Archive],
      ["sql", "SQL 控制台", Database],
    ],
  },
] as const;

function buildEntrySummaries(
  settings: PluginSettings,
  context: RecordsContext | null,
): Partial<Record<SettingsSection, string>> {
  const fillConnection = settings.agentConnections.find(
    (connection) => connection.id === settings.fillTaskConnectionId,
  );
  const activePreset = settings.agentPresets.presets.find(
    (preset) => preset.id === settings.agentPresets.activePresetId,
  );
  const defaultTablePreset = listTablePresets(settings.tablePresets, SYSTEM_TABLE_PRESET).find(
    (preset) => preset.id === settings.tablePresets.defaultPresetId,
  );
  return {
    connections: settings.agentConnections.length
      ? `${settings.agentConnections.length} 个连接 · ${fillConnection?.name ?? "填表跟随 ST"}`
      : "跟随 ST",
    embedding: settings.embeddingConnection
      ? `已配置 · ${settings.embeddingConnection.model}`
      : "未配置",
    rerank: settings.rerank.enabled
      ? `已启用 · ${settings.rerank.connection?.model ?? "无连接"}`
      : "已关闭",
    "auto-fill":
      settings.autoFill.mode === "auto"
        ? `自动 · 每 ${settings.autoFill.interval} 层`
        : settings.autoFill.mode === "remind"
          ? "仅提醒"
          : "已关闭",
    "agent-presets": activePreset?.name ?? "系统默认",
    "table-presets": `新空间默认 · ${defaultTablePreset?.name ?? "系统默认"}`,
    cleaning: `${settings.cleaningRules.length} 条规则`,
    macros: `${settings.macros.length} 个全局宏`,
    search: context ? "当前对话" : "打开对话后可用",
    sql: context ? undefined : "打开对话后可用",
  };
}

export function SettingsPage(
  props: SettingsPageProps & {
    initialSection?: SettingsSection;
    initialLogKey?: string;
    logTitle?: string;
    logContext?: string;
    logBackLabel?: string;
    onLogBack?: () => void;
    onEmbeddingBack?: () => void;
  },
) {
  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? "overview");
  const [importLogKey, setImportLogKey] = useState("");
  const detailProps = { ...props, onBack: () => setSection("overview") };
  if (section === "logs") {
    return (
      <LogsPage
        logs={props.tools.logs}
        controls={props.controls}
        onBack={
          importLogKey
            ? () => {
                setImportLogKey("");
                setSection("maintenance");
              }
            : (props.onLogBack ?? detailProps.onBack)
        }
        title={props.logTitle ?? "运行日志"}
        backLabel={props.logBackLabel}
        context={props.logContext}
        initialKey={importLogKey || props.initialLogKey}
      />
    );
  }
  if (section === "transfer") {
    return <SettingsTransferPage {...detailProps} />;
  }
  if (section === "maintenance") {
    return (
      <MaintenancePage
        {...detailProps}
        services={props.tools.maintenance}
        onHistory={() => setSection("history")}
        onViewLog={(key) => {
          setImportLogKey(key);
          setSection("logs");
        }}
      />
    );
  }
  if (section === "history") {
    const { currentContext, history } = props.tools.maintenance;
    const context = currentContext();
    return (
      <MemoryHistoryPage
        key={context?.chatKey}
        context={context}
        currentContext={currentContext}
        services={history}
        controls={props.controls}
        registerLeaveGuard={props.registerLeaveGuard}
        onBack={() => setSection("maintenance")}
        onSettings={() => setSection("history-settings")}
      />
    );
  }
  if (section === "history-settings") {
    return <MemoryHistorySettingsPage {...props} onBack={() => setSection("history")} />;
  }
  if (section === "appearance") {
    return <AppearancePage {...detailProps} />;
  }
  if (section === "basic") {
    return <BasicSettingsPage {...detailProps} />;
  }
  if (section === "search") {
    return <SearchSettingsFlow {...detailProps} />;
  }
  if (section === "sql") {
    return (
      <SqlPage
        {...props.tools.sql}
        context={props.context}
        controls={props.controls}
        onBack={detailProps.onBack}
        active={props.active}
      />
    );
  }
  if (section === "cleaning") {
    return (
      <CleaningRulesPage
        {...detailProps}
        contextKey={
          props.context ? JSON.stringify([props.context.chatKey, props.context.spaceId]) : null
        }
      />
    );
  }
  if (section === "macros") {
    return <MacrosPage {...detailProps} macroServices={props.macros} />;
  }
  if (section === "agent-presets") {
    return <AgentPresetsPage {...detailProps} />;
  }
  if (section === "table-presets") {
    return <TablePresetsPage {...detailProps} />;
  }
  if (section === "connections") {
    return <ConnectionsPage {...detailProps} />;
  }
  if (section === "embedding") {
    return (
      <EmbeddingSettingsPage
        {...detailProps}
        onBack={props.onEmbeddingBack ?? detailProps.onBack}
      />
    );
  }
  if (section === "rerank") {
    return <RerankSettingsPage {...detailProps} />;
  }
  if (section === "auto-fill") {
    return <AutoFillSettingsPage {...detailProps} />;
  }
  return <SettingsOverview {...props} onOpen={setSection} />;
}

/** Opening Embedding from search should resume the same chat's unsent query. */
function SearchSettingsFlow(props: SettingsPageProps & { onBack: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<SearchDraft>();
  if (editing) {
    return <EmbeddingSettingsPage {...props} onBack={() => setEditing(false)} />;
  }
  return (
    <SearchPage
      {...props.search}
      context={props.context}
      controls={props.controls}
      onBack={props.onBack}
      active={props.active}
      connection={props.services.settings.read().embeddingConnection}
      onRecord={props.onSearchRecord}
      onIndex={props.onSearchIndex}
      draft={draft}
      onSettings={(value) => {
        setDraft(value);
        setEditing(true);
      }}
    />
  );
}

function SettingsOverview({
  services,
  controls,
  registerLeaveGuard,
  persistence,
  onForceSync,
  context,
  onOpen,
}: SettingsPageProps & { onOpen: (section: SettingsSection) => void }) {
  const scroll = usePageScroll(services, "settings-overview", true);
  const [settings, setSettings] = useState(() => services.settings.read());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { requestLeave } = usePageLeave({
    dirty: false,
    busy,
    scope: "global-settings",
    register: registerLeaveGuard,
    discard: () => {},
  });

  async function toggle(value: boolean) {
    setBusy(true);
    setError(null);
    try {
      const result = await setPluginEnabled(services, value);
      setSettings(result.settings);
      if (result.error) {
        setError(
          `${result.saved ? "设置已保存，后续同步或界面刷新失败" : "设置未保存"}：${result.error}`,
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const appearance = useContext(AppearanceContext);
  const summaries = buildEntrySummaries(settings, context);
  const placement = { top: "顶栏", wand: "魔法棒", both: "顶栏和魔法棒" }[settings.entryPlacement];
  function entry(id: SettingsSection, label: string, Icon: LucideIcon, value = summaries[id]) {
    return (
      <Item
        render={<button type="button" />}
        aria-label={label}
        title={value ? `${label} · ${value}` : label}
        data-action={`open-settings-${id}`}
        className="ste:min-h-11 ste:flex-nowrap ste:gap-2 ste:@min-[316px]:gap-3 ste:rounded-none ste:border-0 ste:px-4 ste:py-2 ste:text-left ste:hover:bg-muted/60 ste:active:bg-muted/60 ste:focus-visible:ring-inset"
        onClick={() => requestLeave(() => onOpen(id))}
      >
        <ItemMedia variant="icon">
          <Icon aria-hidden="true" />
        </ItemMedia>
        <ItemTitle className="ste:flex-1 ste:line-clamp-none">{label}</ItemTitle>
        {value && (
          <span className="ste:max-w-[38%] ste:@min-[316px]:max-w-[45%] ste:line-clamp-2 ste:text-right ste:text-xs ste:wrap-anywhere ste:text-muted-foreground">
            {value}
          </span>
        )}
        <ChevronRight
          className="ste:size-4 ste:shrink-0 ste:text-muted-foreground"
          aria-hidden="true"
        />
      </Item>
    );
  }

  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader
        title="设置"
        subtitle={`v${services.version}`}
        icon={Settings}
        {...controls}
        busy={busy}
      />
      <PageContent ref={scroll.ref} onScroll={scroll.onScroll} className="ste:@container">
        <div className="ste:space-y-3 ste:@min-[316px]:space-y-4">
          <div className="ste:divide-y ste:divide-border ste:overflow-hidden ste:rounded-xl ste:border ste:border-border ste:@min-[670px]:grid ste:@min-[670px]:grid-cols-[1fr_1.2fr_1fr_1.1fr] ste:@min-[670px]:items-center ste:@min-[670px]:divide-x ste:@min-[670px]:divide-y-0 ste:@min-[670px]:py-1.5">
            <div className="ste:flex ste:min-h-11 ste:items-center ste:px-4 ste:py-2.5">
              <SwitchField
                label="启用记忆插件"
                checked={settings.enabled}
                disabled={busy}
                description={
                  settings.enabled ? undefined : "记忆和宏已暂停，已提交的内容仍会保存。"
                }
                onCheckedChange={(value) => void toggle(value)}
              />
            </div>
            <div>
              {entry(
                "basic",
                "基础设置",
                SlidersHorizontal,
                `${placement} · ${settings.fillAgentTimeoutSeconds} 秒`,
              )}
            </div>
            <div>{entry("appearance", "外观", Palette, appearance?.name ?? "默认")}</div>
            <SnapshotSyncControl
              key={JSON.stringify([context?.chatKey, context?.spaceId])}
              status={persistence}
              available={context !== null}
              onSync={onForceSync}
            />
          </div>
          {error && <StatusNotice variant="destructive">{error}</StatusNotice>}
          <div className="ste:grid ste:grid-cols-1 ste:items-start ste:gap-4 ste:@min-[670px]:grid-cols-2">
            {settingGroups.map((group) => {
              const tools = "wide" in group && group.wide;
              return (
                <div
                  key={group.label}
                  className={tools ? "ste:@min-[670px]:col-span-2" : undefined}
                >
                  <PageSection title={group.label} bodyClassName="ste:p-0">
                    <ItemGroup
                      className={
                        tools
                          ? "ste:grid ste:grid-cols-1 ste:gap-0 ste:@min-[670px]:grid-cols-2"
                          : "ste:gap-0"
                      }
                    >
                      {group.items.map(([id, label, Icon]) => (
                        <div
                          role="listitem"
                          key={id}
                          className={
                            tools
                              ? "ste:border-border ste:not-first:border-t ste:@min-[670px]:even:border-l ste:@min-[670px]:nth-2:border-t-0"
                              : "ste:border-border ste:not-first:border-t"
                          }
                        >
                          {entry(id, label, Icon)}
                        </div>
                      ))}
                    </ItemGroup>
                  </PageSection>
                </div>
              );
            })}
          </div>
        </div>
      </PageContent>
    </div>
  );
}
