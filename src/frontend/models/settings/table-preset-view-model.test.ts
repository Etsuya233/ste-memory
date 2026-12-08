import { describe, expect, it } from "vitest";
import type { MemoryMacro } from "../../../features/macros/macro-expression.ts";
import type {
  TablePresetField,
  TablePresetTable,
} from "../../../features/table-presets/preset-model.ts";
import { STORY_MEMORY_PRESET } from "../../../features/table-presets/story-memory-preset.ts";
import {
  filterPresetTables,
  presetFieldMatchesQuery,
  presetFieldReferenceTable,
  presetFieldVectorGroupNames,
  presetMacroSummary,
  presetTableMatchesQuery,
  uniquePresetName,
} from "./table-preset-view-model.ts";

function field(
  overrides: Partial<TablePresetField> & Pick<TablePresetField, "key" | "name">,
): TablePresetField {
  return {
    type: "short_text",
    required: false,
    prompt: "",
    enabled: true,
    options: [],
    referenceTableKey: null,
    maxChars: null,
    valuePattern: null,
    valuePatternMessage: null,
    ...overrides,
  };
}

function table(
  overrides: Partial<TablePresetTable> & Pick<TablePresetTable, "key" | "name">,
): TablePresetTable {
  return {
    description: "",
    prompt: "",
    enabled: true,
    displayStrategy: null,
    fields: [],
    ...overrides,
  };
}

const people = table({
  key: "people",
  name: "人物",
  description: "主要角色",
  prompt: "只记录正文中出现的人物。",
  vectorIndex: {
    enabled: true,
    updateMode: "automatic",
    groups: [
      { key: "people_info", name: "人物信息", fieldKeys: ["name", "role"] },
      { key: "people_life", name: "人物经历", fieldKeys: ["life"] },
    ],
  },
  fields: [
    field({ key: "name", name: "名称", prompt: "人物姓名", required: true }),
    field({
      key: "role",
      name: "身份",
      prompt: "当前身份",
      type: "single_select",
      options: ["学生"],
    }),
    field({ key: "life", name: "经历", prompt: "重要经历", type: "long_text" }),
    field({
      key: "place",
      name: "地点",
      prompt: "当前位置",
      type: "single_reference",
      referenceTableKey: "places",
    }),
  ],
});

const places = table({
  key: "places",
  name: "地点",
  description: "场景",
  fields: [field({ key: "title", name: "名称", prompt: "地点名称" })],
});

describe("表格预设结构视图", () => {
  it("空搜索返回全部表与字段，表命中时保留全部字段", () => {
    const matches = filterPresetTables([people, places], "");
    expect(matches.map((match) => match.table.key)).toEqual(["people", "places"]);
    expect(matches[0]!.fields).toHaveLength(4);
    expect(matches[0]!.tableMatches).toBe(false);
  });

  it("字段命中时只返回命中的字段，表按名称或 Prompt 命中时返回全部字段", () => {
    const fieldHit = filterPresetTables([people, places], "重要经历");
    expect(fieldHit).toHaveLength(1);
    expect(fieldHit[0]!.table.key).toBe("people");
    expect(fieldHit[0]!.fields.map((item) => item.key)).toEqual(["life"]);
    expect(fieldHit[0]!.tableMatches).toBe(false);

    const tableHit = filterPresetTables([people, places], "主要角色");
    expect(tableHit).toHaveLength(1);
    expect(tableHit[0]!.tableMatches).toBe(true);
    expect(tableHit[0]!.fields).toHaveLength(4);

    const promptHit = filterPresetTables([people, places], "场景");
    expect(promptHit.map((match) => match.table.key)).toEqual(["places"]);
  });

  it("字段类型中文名与选项参与搜索，无匹配返回空列表", () => {
    expect(presetFieldMatchesQuery(people.fields[1]!, "单选")).toBe(true);
    expect(presetFieldMatchesQuery(people.fields[1]!, "学生")).toBe(true);
    expect(presetTableMatchesQuery(people, "people")).toBe(true);
    expect(filterPresetTables([people, places], "不存在的内容")).toEqual([]);
  });

  it("在真实剧情记忆预设中按字段 Prompt 找到目标表", () => {
    const matches = filterPresetTables(STORY_MEMORY_PRESET.tables, "认知现状");
    expect(matches.some((match) => match.table.key === "information_gap")).toBe(true);
    expect(
      matches.every((match) =>
        match.tableMatches
          ? true
          : match.fields.every((item) => presetFieldMatchesQuery(item, "认知现状")),
      ),
    ).toBe(true);
  });

  it("字段向量分组、引用目标与显示依赖可直接读取", () => {
    expect(presetFieldVectorGroupNames(people, "name")).toEqual(["人物信息"]);
    expect(presetFieldVectorGroupNames(people, "life")).toEqual(["人物经历"]);
    expect(presetFieldVectorGroupNames(people, "missing")).toEqual([]);
    expect(presetFieldReferenceTable([people, places], people.fields[3]!)?.name).toBe("地点");
    expect(presetFieldReferenceTable([people, places], people.fields[2]!)).toBeNull();
  });

  it("宏摘要区分查询与 SQL，并保留输出限制", () => {
    const queryMacro: MemoryMacro = {
      id: "query",
      name: "未总结纪要",
      enabled: true,
      expression: {
        language: "query",
        query: {
          table: "chronicle",
          semantic: { groups: ["event_memory"], query: { context: "last_user_message" } },
          limit: 15,
        },
      },
      output: { format: "text", maxChars: null },
    };
    expect(presetMacroSummary(queryMacro)).toEqual({
      kind: "query",
      kindLabel: "查询",
      target: "chronicle · 语义检索 · 最多 15 条",
      output: "输出 text",
    });

    const sqlMacro: MemoryMacro = {
      id: "sql",
      name: "剧情前情",
      enabled: false,
      expression: { language: "sql", sql: "SELECT 1" },
      output: { format: "markdown", maxChars: 4000 },
    };
    expect(presetMacroSummary(sqlMacro)).toEqual({
      kind: "sql",
      kindLabel: "SQL",
      target: "自定义 SQL",
      output: "输出 markdown · ≤4000 字符",
    });
  });

  it("生成不重名的预设名称并遵守长度上限", () => {
    expect(uniquePresetName(["A", "A (2)"], "A")).toBe("A (3)");
    expect(uniquePresetName([], "新建预设")).toBe("新建预设");
    const long = "名".repeat(120);
    const generated = uniquePresetName([long], long);
    expect(generated.length).toBeLessThanOrEqual(120);
    expect(generated.endsWith(" (2)")).toBe(true);
  });
});
