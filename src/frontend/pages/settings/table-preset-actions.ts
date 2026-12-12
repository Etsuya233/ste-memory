import { defaultIdFactory } from "../../../common/id.ts";
import { copyMemoryMacros } from "../../../features/macros/macro-expression.ts";
import {
  listTablePresets,
  type ResolvedTablePreset,
  type TablePreset,
  type TablePresetSettings,
} from "../../../features/table-presets/preset-model.ts";
import {
  deleteUserTablePreset,
  saveUserTablePreset,
  setDefaultTablePreset,
} from "../../../features/table-presets/table-preset-library.ts";
import { serializeTablePresetExport } from "../../../features/table-presets/preset-transfer.ts";
import { SYSTEM_TABLE_PRESET } from "../../../features/table-presets/system-preset.ts";
import { downloadTextFile } from "../../../infrastructure/browser/download.ts";
import { uniquePresetName } from "../../models/settings/table-preset-view-model.ts";
import { persistSettingsEdit } from "./connection-settings-model.ts";
import type { PresetSettingsServices } from "./preset-settings-services.ts";
import type { SettingsServices } from "./settings-actions.ts";

/** 表格预设列表与详情共用的设置写入动作；只改预设库，不触碰已有空间。 */

export interface PresetActionResult {
  readonly settings: TablePresetSettings;
  /** 设置已写入，但后续刷新失败时的提示；调用方按“已保存”处理。 */
  readonly warning?: string;
}

export interface CopiedPresetResult extends PresetActionResult {
  readonly preset: ResolvedTablePreset;
}

function presetNames(settings: TablePresetSettings): readonly string[] {
  return listTablePresets(settings, SYSTEM_TABLE_PRESET).map((preset) => preset.name);
}

function resolvedUserPreset(preset: TablePreset): ResolvedTablePreset {
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    prompt: preset.prompt,
    tables: preset.tables,
    macros: preset.macros,
    builtIn: false,
  };
}

/** 复制任意预设为用户预设；复制的是传入结构（可包含详情页尚未保存的草稿）。 */
export async function copyPresetAsUserPreset(input: {
  services: SettingsServices;
  presets: Pick<PresetSettingsServices, "validateTablePreset">;
  source: ResolvedTablePreset;
}): Promise<CopiedPresetResult> {
  const { services, presets, source } = input;
  const id = defaultIdFactory("memory");
  const now = new Date().toISOString();
  const structure = await presets.validateTablePreset({
    ...source,
    id,
    builtIn: false,
    macros: copyMemoryMacros(source.macros ?? [], () => defaultIdFactory("memory")),
  });
  const name = uniquePresetName(
    presetNames(services.settings.read().tablePresets),
    `${source.name} 副本`,
  );
  const result = await persistSettingsEdit(
    services,
    () => {
      const latest = services.settings.read();
      const next = saveUserTablePreset(latest.tablePresets, {
        id,
        name,
        description: source.description,
        structure,
        now,
      });
      services.settings.save({ ...latest, tablePresets: next.settings });
    },
    (value) => value.tablePresets.userPresets.some((preset) => preset.id === id),
  );
  if (!result.saved) {
    throw new Error(result.error ?? "副本未保存");
  }
  const saved = result.settings.tablePresets.userPresets.find((preset) => preset.id === id)!;
  return {
    settings: result.settings.tablePresets,
    preset: resolvedUserPreset(saved),
    warning: result.error,
  };
}

/** 新建空白用户预设；空结构本身通过完整校验后落库。 */
export async function createBlankTablePreset(input: {
  services: SettingsServices;
  presets: Pick<PresetSettingsServices, "validateTablePreset">;
}): Promise<CopiedPresetResult> {
  const { services, presets } = input;
  const id = defaultIdFactory("memory");
  const now = new Date().toISOString();
  const name = uniquePresetName(presetNames(services.settings.read().tablePresets), "新建预设");
  const validated = await presets.validateTablePreset({
    id,
    name,
    description: "",
    prompt: "",
    tables: [],
    macros: [],
    builtIn: false,
  });
  const result = await persistSettingsEdit(
    services,
    () => {
      const latest = services.settings.read();
      const next = saveUserTablePreset(latest.tablePresets, {
        id,
        name,
        description: "",
        structure: validated,
        now,
      });
      services.settings.save({ ...latest, tablePresets: next.settings });
    },
    (value) => value.tablePresets.userPresets.some((preset) => preset.id === id),
  );
  if (!result.saved) {
    throw new Error(result.error ?? "空白预设未保存");
  }
  const saved = result.settings.tablePresets.userPresets.find((preset) => preset.id === id)!;
  return {
    settings: result.settings.tablePresets,
    preset: resolvedUserPreset(saved),
    warning: result.error,
  };
}

export async function deletePresetFromSettings(input: {
  services: SettingsServices;
  presetId: string;
}): Promise<PresetActionResult> {
  const { services, presetId } = input;
  const result = await persistSettingsEdit(
    services,
    () => {
      const latest = services.settings.read();
      services.settings.save({
        ...latest,
        tablePresets: deleteUserTablePreset(latest.tablePresets, presetId),
      });
    },
    (value) => !value.tablePresets.userPresets.some((preset) => preset.id === presetId),
  );
  if (!result.saved) {
    throw new Error(result.error ?? "预设未删除");
  }
  return { settings: result.settings.tablePresets, warning: result.error };
}

export async function setDefaultPresetInSettings(input: {
  services: SettingsServices;
  presetId: string;
}): Promise<PresetActionResult> {
  const { services, presetId } = input;
  const result = await persistSettingsEdit(
    services,
    () => {
      const latest = services.settings.read();
      services.settings.save({
        ...latest,
        tablePresets: setDefaultTablePreset(latest.tablePresets, SYSTEM_TABLE_PRESET, presetId),
      });
    },
    (value) => value.tablePresets.defaultPresetId === presetId,
  );
  if (!result.saved) {
    throw new Error(result.error ?? "默认预设未保存");
  }
  return { settings: result.settings.tablePresets, warning: result.error };
}

export function exportTablePresetFile(preset: ResolvedTablePreset): void {
  downloadTextFile(
    serializeTablePresetExport(preset, new Date().toISOString()),
    `table-preset-${preset.name.replace(/[\\/:*?"<>|]/g, "_")}.json`,
  );
}

export function presetSavedMessage(action: string, warning: string | undefined): string {
  return warning ? `${action}，后续刷新失败：${warning}` : action;
}
