import { defaultAppearance, parseAppearance, type Appearance } from "./appearance.ts";
import {
  DEFAULT_HISTORY_SETTINGS,
  validateHistorySettings,
  type HistorySettings,
} from "../memory-history/history.ts";
import {
  DEFAULT_RERANK_SETTINGS,
  parseRerankSettings,
  type RerankSettings,
} from "./rerank-settings.ts";
import {
  DEFAULT_AUTO_FILL_SETTINGS,
  migrateAutoFillSettings,
  validateAutoFillSettings,
  type AutoFillSettings,
} from "../fill-tasks/auto-fill-settings.ts";
/**
 * 插件设置模型（纯逻辑层 seam 的一部分）：设置形状 + 默认值合并 + 存储端口。
 * 宿主 = StSettingsStore（ST extension_settings 对象，随 ST settings.json 持久化）。
 *
 * 字段演进：新增设置项只改 DEFAULT_SETTINGS 与 mergeSettings，旧数据自动补齐
 * 默认值（向前兼容）；未知键原样丢弃（读取时只取已知形状）——已移除设置项
 * （如旧版 R2 凭证）在下一次保存时不进入写回对象，随之从宿主设置中消失。
 */

import {
  AGENT_PRESET_ROLES,
  BUILTIN_AGENT_PRESET_ID,
  DEFAULT_AGENT_PRESET_SETTINGS,
  type AgentPresetRole,
  type AgentPresetSettings,
  type AgentPromptPreset,
  type AgentPresetMessage,
} from "../agent-presets/preset-model.ts";
import {
  connectionHeaderError,
  readSessionSettings,
  type AgentConnection,
} from "./agent-connections.ts";
import { parseEmbeddingConnection, type EmbeddingConnection } from "./embedding-connection.ts";
import {
  CLEANING_SCHEMA_VERSION,
  mergeCleaningRules,
  type CleaningRule,
} from "../cleaning/cleaning-rules.ts";
import {
  parseMemoryMacros,
  migrateMemoryViews,
  type MemoryMacro,
} from "../macros/macro-expression.ts";
import {
  DEFAULT_TABLE_PRESET_SETTINGS,
  mergeTablePresetSettings,
  type TablePresetSettings,
} from "../table-presets/preset-model.ts";

/** 面板入口位置（面板入口：呼出/收起记忆面板的按钮所在的 ST 表面） */
export type EntryPlacement = "top" | "wand" | "both";

export const MACRO_SCHEMA_VERSION = 1 as const;

export interface PluginSettings {
  readonly macroSchemaVersion?: typeof MACRO_SCHEMA_VERSION;
  readonly macros: readonly MemoryMacro[];
  /** 独立的 OpenAI 兼容向量连接，浏览器直连；旧设置未配置时保持关闭。 */
  readonly embeddingConnection?: EmbeddingConnection;
  readonly vectorQueuePaused: boolean;
  readonly rerank: RerankSettings;
  /** 每批填写 Agent 总时限（秒）；缺省十分钟，保留已有显式设置。 */
  readonly fillAgentTimeoutSeconds: number;
  readonly autoFill: AutoFillSettings;
  readonly retainRecordHistory: boolean;
  readonly history: HistorySettings;
  /** 插件总开关：关闭后暂停空间业务与事件桥；已提交内容仍保存（设置面板开关） */
  readonly enabled: boolean;
  /** 记忆宏全局前缀（ticket 15 生效；默认建议 {{ste}}，用户可直接粘贴进提示词预设）：
   * {{前缀}} = 默认快照；{{前缀::名字}} = 内置宏/视图/对话宏（对话 > 全局 > 内置） */
  readonly macroName: string;
  /** 记忆宏输出上限（字符）。超出时从尾部截断并附标记。 */
  readonly macroLimit: number;
  /** Agent 提示词预设（ticket 17 生效）：全局预设列表 + 活动预设 */
  readonly agentPresets: AgentPresetSettings;
  /** Agent 连接（ADR 0010）：命名 LLM 连接池（Base URL + API Key + 模型名） */
  readonly agentConnections: readonly AgentConnection[];
  /** 表格填写 Agent 的连接选择；undefined = 跟随 ST 当前连接 */
  readonly fillTaskConnectionId?: string;
  /** 查询 Agent 的连接选择；undefined = 跟随 ST 当前连接 */
  readonly queryChatConnectionId?: string;
  /** 清洗配置版本（ADR 0022）：旧版列表直接丢弃 */
  readonly cleaningSchemaVersion: typeof CLEANING_SCHEMA_VERSION;
  /** 全局命名规则，每份直接配置标签，对话选择其中一份。 */
  readonly cleaningRules: readonly CleaningRule[];
  /** 表格预设（spec table-presets）：用户预设库 + 新空间默认预设（全局，不随对话切换） */
  readonly tablePresets: TablePresetSettings;
  /** 工作台外观和个人主题，全局生效。 */
  readonly appearance: Appearance;
  /** 面板入口位置（面板入口）：顶部导航栏 / 底部魔法棒 / 两者；默认顶部（老用户零感知） */
  readonly entryPlacement: EntryPlacement;
}

/** extension_settings 命名空间键（ST 全局设置对象上的插件私有键，不与其他扩展冲突） */
export const SETTINGS_KEY = "steMemory";

export const DEFAULT_SETTINGS: PluginSettings = {
  macroSchemaVersion: MACRO_SCHEMA_VERSION,
  macros: [],
  vectorQueuePaused: false,
  rerank: DEFAULT_RERANK_SETTINGS,
  fillAgentTimeoutSeconds: 600,
  autoFill: DEFAULT_AUTO_FILL_SETTINGS,
  retainRecordHistory: true,
  history: DEFAULT_HISTORY_SETTINGS,
  enabled: true,
  macroName: "{{ste}}",
  macroLimit: 1_000_000,
  agentPresets: DEFAULT_AGENT_PRESET_SETTINGS,
  agentConnections: [],
  fillTaskConnectionId: undefined,
  queryChatConnectionId: undefined,
  cleaningSchemaVersion: CLEANING_SCHEMA_VERSION,
  cleaningRules: [],
  tablePresets: DEFAULT_TABLE_PRESET_SETTINGS,
  appearance: defaultAppearance,
  entryPlacement: "top",
};

/** 设置存储端口：read 每次重取（宿主读 ST 全局对象，保证拿到最新持久化值） */
export interface SettingsStore {
  read(): PluginSettings;
  write(settings: PluginSettings): void;
}

/**
 * 把持久化的原始值合并进默认值：缺失键补默认、类型不符的键回退默认，
 * 未知键不进入结果。损坏/半旧数据（来自旧版本插件或手改）不会让运行时崩溃。
 */
export function mergeSettings(raw: unknown): PluginSettings {
  const source = isRecord(raw) ? raw : {};
  if (
    source.macroSchemaVersion !== undefined &&
    source.macroSchemaVersion !== MACRO_SCHEMA_VERSION
  ) {
    throw new Error("宏设置版本不支持，原始配置已保留");
  }
  const agentConnections = mergeAgentConnections(source.agentConnections);
  const autoFill = {
    ...DEFAULT_AUTO_FILL_SETTINGS,
    ...migrateAutoFillSettings(source.autoFill as Partial<AutoFillSettings> | undefined),
  };
  validateAutoFillSettings(autoFill);
  const history = {
    ...DEFAULT_HISTORY_SETTINGS,
    ...(source.history as Partial<HistorySettings> | undefined),
  };
  validateHistorySettings(history);
  if (
    source.fillAgentTimeoutSeconds !== undefined &&
    (typeof source.fillAgentTimeoutSeconds !== "number" ||
      !Number.isInteger(source.fillAgentTimeoutSeconds) ||
      source.fillAgentTimeoutSeconds < 30 ||
      source.fillAgentTimeoutSeconds > 1800)
  ) {
    throw new Error("每批填写超时须为 30–1800 秒的整数");
  }
  return {
    macroSchemaVersion: MACRO_SCHEMA_VERSION,
    embeddingConnection: parseEmbeddingConnection(source.embeddingConnection),
    vectorQueuePaused: source.vectorQueuePaused === true,
    rerank: parseRerankSettings(source.rerank),
    fillAgentTimeoutSeconds:
      source.fillAgentTimeoutSeconds === undefined
        ? DEFAULT_SETTINGS.fillAgentTimeoutSeconds
        : (source.fillAgentTimeoutSeconds as number),
    autoFill,
    history,
    retainRecordHistory:
      typeof source.retainRecordHistory === "boolean"
        ? source.retainRecordHistory
        : DEFAULT_SETTINGS.retainRecordHistory,
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_SETTINGS.enabled,
    macroName: typeof source.macroName === "string" ? source.macroName : DEFAULT_SETTINGS.macroName,
    macroLimit:
      typeof source.macroLimit === "number" &&
      Number.isFinite(source.macroLimit) &&
      source.macroLimit >= 0
        ? source.macroLimit
        : DEFAULT_SETTINGS.macroLimit,
    agentPresets: mergeAgentPresets(source.agentPresets),
    agentConnections,
    // 悬空选择（指向已丢弃/不存在连接）回退跟随 ST 当前连接
    fillTaskConnectionId: mergeConnectionSelection(source.fillTaskConnectionId, agentConnections),
    queryChatConnectionId: mergeConnectionSelection(source.queryChatConnectionId, agentConnections),
    cleaningSchemaVersion: CLEANING_SCHEMA_VERSION,
    cleaningRules:
      source.cleaningSchemaVersion === CLEANING_SCHEMA_VERSION
        ? mergeCleaningRules(source.cleaningRules)
        : [],
    macros:
      source.macros === undefined
        ? migrateMemoryViews(source.memoryViews ?? [], "legacy-global")
        : parseMemoryMacros(source.macros),
    tablePresets: mergeTablePresetSettings(source.tablePresets),
    appearance: parseAppearance(source.appearance),
    entryPlacement: isEntryPlacement(source.entryPlacement)
      ? source.entryPlacement
      : DEFAULT_SETTINGS.entryPlacement,
  };
}

export function isEntryPlacement(value: unknown): value is EntryPlacement {
  return value === "top" || value === "wand" || value === "both";
}

/**
 * 合并持久化的预设设置：损坏的预设项/片段项逐项丢弃（保留其余），
 * activePresetId 未知或指向已丢弃项时回退系统默认。
 */
export function mergeAgentPresets(raw: unknown): AgentPresetSettings {
  const source = isRecord(raw) ? raw : {};
  const presets: AgentPromptPreset[] = [];
  if (Array.isArray(source.presets)) {
    for (const item of source.presets) {
      const preset = mergeAgentPreset(item);
      if (preset) {
        presets.push(preset);
      }
    }
  }
  const activePresetId =
    typeof source.activePresetId === "string" &&
    (source.activePresetId === BUILTIN_AGENT_PRESET_ID ||
      presets.some((p) => p.id === source.activePresetId))
      ? source.activePresetId
      : BUILTIN_AGENT_PRESET_ID;
  return { presets, activePresetId };
}

function mergeAgentPreset(raw: unknown): AgentPromptPreset | undefined {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "string" ||
    raw.id === "" ||
    typeof raw.name !== "string" ||
    (!Array.isArray(raw.messages) && !Array.isArray(raw.fragments))
  ) {
    return undefined;
  }
  // v2 消息编排：messages 数组；旧版片段（fragments，无角色）按 system 消息迁移
  const items: unknown[] = Array.isArray(raw.messages)
    ? raw.messages
    : Array.isArray(raw.fragments)
      ? raw.fragments
      : [];
  const messages: AgentPresetMessage[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id === "" ||
      typeof item.name !== "string" ||
      typeof item.content !== "string" ||
      typeof item.enabled !== "boolean"
    ) {
      continue;
    }
    messages.push({
      id: item.id,
      name: item.name,
      role: isAgentPresetRole(item.role) ? item.role : "system",
      content: item.content,
      enabled: item.enabled,
    });
  }
  return { id: raw.id, name: raw.name, messages };
}

function isAgentPresetRole(value: unknown): value is AgentPresetRole {
  return AGENT_PRESET_ROLES.includes(value as AgentPresetRole);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 合并持久化的 Agent 连接：损坏项逐项丢弃（保留其余），id 非空才有效。 */
export function mergeAgentConnections(raw: unknown): readonly AgentConnection[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const connections: AgentConnection[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id === "" ||
      typeof item.name !== "string" ||
      typeof item.baseUrl !== "string" ||
      typeof item.apiKey !== "string" ||
      typeof item.model !== "string"
    ) {
      continue;
    }
    if (item.customHeaders !== undefined) {
      if (
        !isRecord(item.customHeaders) ||
        Object.values(item.customHeaders).some((value) => typeof value !== "string")
      ) {
        throw new Error("连接的自定义请求头必须为字符串键值表");
      }
      const error = connectionHeaderError(Object.entries(item.customHeaders) as [string, string][]);
      if (error) {
        throw new Error(error);
      }
    }
    connections.push({
      id: item.id,
      name: item.name,
      baseUrl: item.baseUrl,
      apiKey: item.apiKey,
      model: item.model,
      ...readSessionSettings(item.sessionMode, item.sessionHeader),
      ...(item.customHeaders === undefined
        ? {}
        : { customHeaders: item.customHeaders as Readonly<Record<string, string>> }),
    });
  }
  return connections;
}

/** Agent 连接选择合并：非字符串或指向不存在连接的 id → undefined（跟随 ST 当前连接）。 */
function mergeConnectionSelection(
  raw: unknown,
  connections: readonly AgentConnection[],
): string | undefined {
  if (typeof raw !== "string" || raw === "") {
    return undefined;
  }
  return connections.some((c) => c.id === raw) ? raw : undefined;
}
