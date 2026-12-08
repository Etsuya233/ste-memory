import type { MemoryMacro } from "../../../features/macros/macro-expression.ts";
import type {
  TablePresetField,
  TablePresetTable,
} from "../../../features/table-presets/preset-model.ts";
import { FIELD_TYPE_LABELS } from "../memory/table-list-model.ts";

/** 预设详情的只读结构视图：过滤、字段归属和宏摘要的纯函数。 */

function normalized(value: string): string {
  return value.trim().toLowerCase();
}

/** 字段命中：名称、Key、类型、Prompt、选项、引用目标与校验文案都参与搜索。 */
export function presetFieldMatchesQuery(field: TablePresetField, query: string): boolean {
  const needle = normalized(query);
  if (!needle) {
    return true;
  }
  return [
    field.name,
    field.key,
    field.type,
    FIELD_TYPE_LABELS[field.type],
    field.prompt,
    field.options.join(" "),
    field.referenceTableKey ?? "",
    field.valuePattern ?? "",
    field.valuePatternMessage ?? "",
  ].some((value) => value.toLowerCase().includes(needle));
}

/** 表命中：表名、Key、说明与表级 Prompt。字段命中由 filterPresetTables 单独判断。 */
export function presetTableMatchesQuery(table: TablePresetTable, query: string): boolean {
  const needle = normalized(query);
  if (!needle) {
    return true;
  }
  return [table.name, table.key, table.description, table.prompt].some((value) =>
    value.toLowerCase().includes(needle),
  );
}

export interface PresetTableMatch {
  readonly table: TablePresetTable;
  /** 表命中时保留全部字段；只有字段命中时只返回命中的字段。 */
  readonly fields: readonly TablePresetField[];
  readonly tableMatches: boolean;
}

export function filterPresetTables(
  tables: readonly TablePresetTable[],
  query: string,
): readonly PresetTableMatch[] {
  const needle = normalized(query);
  if (!needle) {
    return tables.map((table) => ({ table, fields: table.fields, tableMatches: false }));
  }
  return tables.flatMap((table) => {
    const tableMatches = presetTableMatchesQuery(table, needle);
    const fields = tableMatches
      ? table.fields
      : table.fields.filter((field) => presetFieldMatchesQuery(field, needle));
    return tableMatches || fields.length > 0 ? [{ table, fields, tableMatches }] : [];
  });
}

export function presetFieldVectorGroupNames(
  table: TablePresetTable,
  fieldKey: string,
): readonly string[] {
  return (
    table.vectorIndex?.groups
      .filter((group) => group.fieldKeys.includes(fieldKey))
      .map((group) => group.name) ?? []
  );
}

export function presetFieldReferenceTable(
  tables: readonly TablePresetTable[],
  field: TablePresetField,
): TablePresetTable | null {
  if (!field.referenceTableKey) {
    return null;
  }
  return tables.find((table) => table.key === field.referenceTableKey) ?? null;
}

export interface PresetMacroSummary {
  readonly kind: "query" | "sql";
  readonly kindLabel: string;
  readonly target: string;
  readonly output: string;
}

export function presetMacroSummary(macro: MemoryMacro): PresetMacroSummary {
  const expression = macro.expression;
  const output = `输出 ${macro.output.format}${
    macro.output.maxChars === null ? "" : ` · ≤${macro.output.maxChars} 字符`
  }`;
  if (expression.language === "query") {
    const query = expression.query;
    const target = [
      `${query.table}`,
      query.semantic ? "语义检索" : "",
      query.conditions?.length ? `${query.conditions.length} 个条件` : "",
      query.limit ? `最多 ${query.limit} 条` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return { kind: "query", kindLabel: "查询", target, output };
  }
  return {
    kind: "sql",
    kindLabel: "SQL",
    target: expression.usesSemantic ? "自定义 SQL · 使用语义输入" : "自定义 SQL",
    output,
  };
}

/** 预设库内为新预设生成不重名的名称；超长名称预留后缀空间。 */
export function uniquePresetName(names: Iterable<string>, base: string, maxLength = 120): string {
  const taken = new Set(names);
  const preferred = base.slice(0, maxLength);
  if (!taken.has(preferred)) {
    return preferred;
  }
  for (let suffixNumber = 2; ; suffixNumber++) {
    const suffix = ` (${suffixNumber})`;
    const candidate = `${base.slice(0, Math.max(0, maxLength - suffix.length))}${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}
