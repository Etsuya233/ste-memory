import { CLEANING_SCHEMA_VERSION } from "../cleaning/cleaning-rules.ts";
import { DEFAULT_SETTINGS, mergeSettings, type PluginSettings } from "./plugin-settings.ts";

const FORMAT = "ste-memory-config";
const VERSION = 1;

export function serializeSettings(settings: PluginSettings, pluginVersion: string) {
  const exportedAt = new Date().toISOString();
  return JSON.stringify(
    { format: FORMAT, version: VERSION, pluginVersion, exportedAt, settings },
    null,
    2,
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseSettingsFile(text: string) {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw new Error("无法解析 JSON，请检查文件是否完整。");
  }
  if (!record(file) || file.format !== FORMAT) {
    throw new Error("请选择 Memory 导出的全局配置文件。");
  }
  if (file.version !== VERSION) {
    throw new Error("不支持此配置文件版本，请检查插件版本。");
  }
  const raw = file.settings;
  if (
    !record(raw) ||
    !Object.keys(raw).some((key) => Object.hasOwn(DEFAULT_SETTINGS, key) || key === "memoryViews")
  ) {
    throw new Error("文件缺少可识别的 Memory 设置。");
  }
  if (Number(raw.cleaningSchemaVersion) > CLEANING_SCHEMA_VERSION) {
    throw new Error("清洗规则版本过新，请升级 Memory 后再导入。");
  }
  // 宏版本及其他模块的兼容处理沿用插件启动时的读取路径。
  const settings = mergeSettings(raw);
  const resetsCleaning =
    raw.cleaningSchemaVersion !== CLEANING_SCHEMA_VERSION &&
    [raw.cleaningRules, raw.cleaningRuleLists].some(
      (rules) => Array.isArray(rules) && rules.length > 0,
    );
  return {
    settings,
    resetsCleaning,
    exportedAt: typeof file.exportedAt === "string" ? file.exportedAt : "",
  };
}
