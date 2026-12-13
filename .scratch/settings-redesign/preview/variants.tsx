import { useSyncExternalStore, type ReactNode } from "react";
import {
  SlidersHorizontal,
  ChevronRight,
  Plug,
  Network,
  ListOrdered,
  Timer,
  MessagesSquare,
  Table2,
  Eraser,
  Braces,
  ScrollText,
  ScanSearch,
  Archive,
  Database,
  MessageCircle,
  type LucideIcon,
} from "lucide-react";
import { PageSection } from "../../../src/frontend/components/page-section.tsx";
import type { PluginSettings } from "../../../src/features/settings/plugin-settings.ts";

const listen = (fn: () => void) => {
  window.addEventListener("hashchange", fn);
  return () => window.removeEventListener("hashchange", fn);
};
export const useVariant = () =>
  useSyncExternalStore(listen, () => (location.hash === "#B" ? "B" : "A"));
export function LayoutPicker() {
  const variant = useVariant();
  return (
    <div className="mem-picker" role="group" aria-label="首页方案">
      {["A 列表", "B 分区"].map((label) => (
        <button
          type="button"
          key={label}
          aria-pressed={label[0] === variant}
          onClick={() => {
            location.hash = label[0];
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
const entries: Record<string, [LucideIcon, string]> = {
  basic: [SlidersHorizontal, "基础设置"],
  connections: [Plug, "Agent 连接"],
  embedding: [Network, "Embedding"],
  rerank: [ListOrdered, "重排设置"],
  "auto-fill": [Timer, "自动填表"],
  "agent-presets": [MessagesSquare, "提示词预设"],
  "table-presets": [Table2, "表格预设"],
  cleaning: [Eraser, "清洗规则"],
  macros: [Braces, "记忆宏"],
  logs: [ScrollText, "运行日志"],
  search: [ScanSearch, "向量搜索"],
  maintenance: [Archive, "备份与维护"],
  sql: [Database, "SQL 控制台"],
};
const tasks = [
  ["填写记忆", "auto-fill", "connections", "agent-presets"],
  ["整理记忆", "table-presets", "cleaning", "macros"],
  ["检索记忆", "search", "embedding", "rerank"],
  ["数据与诊断", "maintenance", "logs", "sql"],
];
type Props = {
  variant: "A" | "B";
  groups: readonly { label: string; items: readonly (readonly [string, string])[] }[];
  settings: PluginSettings;
  summaries: Record<string, string>;
  open: (key: string) => void;
  toggle: ReactNode;
  sync: ReactNode;
  error: ReactNode;
};
export function Directory({
  variant,
  groups,
  settings,
  summaries,
  open,
  toggle,
  sync,
  error,
}: Props) {
  const placement = { top: "顶栏", wand: "魔法棒", both: "顶栏和魔法棒" }[settings.entryPlacement];
  const labels = Object.fromEntries(groups.flatMap((group) => group.items));
  const active = settings.agentPresets.presets.find(
    (p) => p.id === settings.agentPresets.activePresetId,
  );
  const descriptions: Record<string, string> = {
    ...summaries,
    basic: placement + " · " + settings.fillAgentTimeoutSeconds + " 秒",
    connections: settings.agentConnections.length ? summaries.connections : "跟随 ST",
    "agent-presets": active?.name ?? "系统默认",
    logs: "",
    maintenance: "",
    search: summaries.search.includes("打开对话") ? "打开对话后可用" : "当前对话",
    sql: summaries.sql.includes("打开对话") ? "打开对话后可用" : "",
    cleaning: settings.cleaningRules.length + " 条规则",
    macros: settings.macros.length + " 个全局宏",
  };
  function entry(key: string) {
    const [Icon, short] = entries[key];
    const label = labels[key] ?? short;
    const tile = variant === "B" && key !== "basic";
    const value = descriptions[key];
    return (
      <button
        key={key}
        type="button"
        data-action={"open-settings-" + key}
        aria-label={label}
        title={[label, value || summaries[key]].filter(Boolean).join(" · ")}
        className={tile ? "mem-tile" : "mem-row"}
        onClick={() => open(key)}
      >
        <Icon size={16} aria-hidden="true" />
        <span>{tile ? short : label}</span>
        {value && <small>{value}</small>}
        {!tile && <ChevronRight size={16} aria-hidden="true" />}
      </button>
    );
  }
  return (
    <div data-layout={variant} className="mem-directory">
      <div className="mem-pref">
        <div className="mem-enable">{toggle}</div>
        {entry("basic")}
        <div className="mem-chat">
          <MessageCircle size={16} aria-hidden="true" />
          {sync}
        </div>
      </div>
      {error}
      <div className="mem-groups">
        {variant === "A"
          ? groups.map((group) => (
              <PageSection title={group.label} key={group.label} bodyClassName="mem-items">
                {group.items.map(([key]) => entry(key))}
              </PageSection>
            ))
          : tasks.map(([name, ...keys]) => (
              <PageSection title={name} key={name} bodyClassName="mem-items">
                {keys.map(entry)}
              </PageSection>
            ))}
      </div>
    </div>
  );
}
