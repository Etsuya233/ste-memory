import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MemoryField, MemoryRecord } from "../../features/memory/index.ts";
import { recordSearchHit } from "../models/memory/record-search.ts";
import { RecordListSummary, RecordSearchText } from "./record-search.tsx";

const fields = [
  { id: "title", name: "概述", type: "short_text", enabled: true },
  { id: "start", name: "开始时间", type: "datetime", enabled: true },
  { id: "end", name: "结束时间", type: "datetime", enabled: true },
  { id: "details", name: "纪要", type: "long_text", enabled: true },
  { id: "participants", name: "人物", type: "multi_reference", enabled: true },
] as MemoryField[];
const original = "🎵".repeat(39) + "<script>Violin.*</script>" + "排练结束".repeat(8);
const record: MemoryRecord = {
  id: "record-7" as MemoryRecord["id"],
  stableId: "record-7" as MemoryRecord["id"],
  tableId: "table-A" as MemoryRecord["tableId"],
  memorySpaceId: "space-A" as MemoryRecord["memorySpaceId"],
  source: { type: "manual" },
  revisionId: "revision-1" as MemoryRecord["revisionId"],
  revisionSource: "user",
  createdAt: "2026-01-01T12:00:00.000Z",
  updatedAt: "2026-01-01T12:00:00.000Z",
  fieldEvidence: {},
  displayText: "周五排练",
  payload: {
    title: "周五排练",
    start: "2026-01-01 11:00",
    end: "2026-01-01 12:00",
    details: original,
    participants: ["ref-A", "ref-B"],
  },
};

function list(search: string) {
  return renderToStaticMarkup(
    <RecordListSummary record={record} fields={fields} labels={new Map()} search={search} />,
  );
}

describe("记录搜索命中展示", () => {
  it("未搜索时保留普通摘要；搜索时展示后部字段、保留原文大小写并转义标记", () => {
    expect(list(" ")).toContain("2026-01-01 11:00 · 2026-01-01 12:00");
    const html = list(" violin.* ");
    expect(html).toContain("纪要");
    expect(html).toContain("&lt;script&gt;<mark");
    expect(html).toContain(">Violin.*</mark>&lt;/script&gt;");
    expect(html).not.toContain("2026-01-01");
    expect(html).not.toContain("🎵");
    expect(html).not.toContain("�");
    const hit = recordSearchHit(record, fields, "violin.*");
    const detail = renderToStaticMarkup(<RecordSearchText hit={hit} value={original} />);
    expect(detail).toContain("🎵".repeat(39));
    expect(detail).toContain(">Violin.*</mark>");
    expect(detail).toContain("排练结束".repeat(8));
  });

  it("标题命中显示对应字段，保持次要摘要，不重复标题", () => {
    const html = list("周五");
    expect(html).toContain("概述");
    expect(html).toContain(">周五</mark>排练");
    expect(html.match(/周五/g)).toHaveLength(1);
    expect(html).toContain("2026-01-01 11:00");
  });

  it("数组按元素查找，不跨元素拼接。详情保留引用标签和原始命中 ID", () => {
    expect(recordSearchHit(record, fields, "A、ref")).toBeNull();
    const hit = recordSearchHit(record, fields, "ref-b");
    expect(hit?.label).toBe("人物");
    const html = renderToStaticMarkup(<RecordSearchText hit={hit} value="甲、乙" />);
    expect(html).toContain("甲、乙");
    expect(html).toContain(">ref-B</mark>");
  });

  it("模板和记录 ID 也能解释匹配结果，大小写折叠不使索引错位", () => {
    const hit = recordSearchHit({ ...record, displayText: "İ · Piano" }, fields, "piano");
    expect(hit?.source).toBe("title");
    expect(renderToStaticMarkup(<RecordSearchText hit={hit} />)).toContain(">Piano</mark>");
    expect(list("record-7")).toContain(">record-7</mark>");
  });
});
