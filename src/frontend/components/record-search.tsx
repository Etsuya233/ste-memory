import type { MemoryField, MemoryRecord } from "../../features/memory/index.ts";
import { recordSearchHit, type RecordSearchHit } from "../models/memory/record-search.ts";
import { ItemDescription, ItemTitle } from "../primitives/item.tsx";
import { recordPreview } from "./record-fields.tsx";

export function RecordSearchText({
  hit,
  value,
  compact = false,
}: {
  hit: RecordSearchHit | null;
  value?: string;
  compact?: boolean;
}) {
  if (!hit) {
    return value;
  }
  // 多选值会被拼接；引用 ID、布尔值等可能已被转换成更友好的显示文本。
  const offset = value?.indexOf(hit.text) ?? 0;
  const text = offset < 0 ? hit.text : (value ?? hit.text);
  const start = Math.max(0, offset) + hit.start;
  const end = Math.max(0, offset) + hit.end;
  let before = text.slice(0, start);
  let after = text.slice(end);
  if (compact) {
    const left = Array.from(before.slice(-16)).slice(-8).join("");
    const right = Array.from(after.slice(0, 40)).slice(0, 20).join("");
    if (left.length < before.length) {
      before = "…" + left;
    }
    if (right.length < after.length) {
      after = right + "…";
    }
  }
  return (
    <>
      {offset < 0 && <>{value}（</>}
      {before}
      <mark
        data-record-hit=""
        className="ste:rounded-sm ste:bg-primary ste:text-primary-foreground"
      >
        {text.slice(start, end)}
      </mark>
      {after}
      {offset < 0 && "）"}
    </>
  );
}

export function RecordListSummary({
  record,
  fields,
  labels,
  search,
}: {
  record: MemoryRecord;
  fields: readonly MemoryField[];
  labels: ReadonlyMap<string, string>;
  search: string;
}) {
  const hit = recordSearchHit(record, fields, search);
  const titleHit = hit?.text === record.displayText;
  const snippet = hit && (
    <span className="ste:wrap-anywhere">
      <span className="ste:mr-1.5 ste:inline-block ste:max-w-20 ste:truncate ste:align-bottom ste:text-xs ste:text-muted-foreground">
        {hit.label}
      </span>
      <RecordSearchText hit={hit} compact />
    </span>
  );
  return (
    <>
      <ItemTitle className={titleHit ? "ste:line-clamp-none ste:max-w-full" : undefined}>
        {titleHit ? snippet : record.displayText}
      </ItemTitle>
      <ItemDescription className={hit && !titleHit ? "ste:wrap-anywhere" : "ste:line-clamp-1"}>
        {hit && !titleHit ? snippet : recordPreview(record, fields, labels) || "暂无更多内容"}
      </ItemDescription>
    </>
  );
}
