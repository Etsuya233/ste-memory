import type { MemoryField, MemoryRecord } from "../../../features/memory/index.ts";

export interface RecordSearchHit {
  readonly source: "field" | "title" | "id";
  readonly fieldId?: string;
  readonly label: string;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

// 例如 İ 的小写可占两个码元。折叠后的索引不能直接用于原文切片。
function originalRange(text: string, start: number, end: number) {
  let offset = 0;
  let foldedOffset = 0;
  let from = 0;
  for (const char of text) {
    if (foldedOffset <= start) {
      from = offset;
    }
    foldedOffset += char.toLocaleLowerCase().length;
    offset += char.length;
    if (foldedOffset >= end) {
      break;
    }
  }
  return { start: from, end: offset };
}

/** 与 MemoryRecordService.list 的逐值匹配一致。优先展示有字段名的结果，引用按原始 ID 查找。 */
export function recordSearchHit(
  record: Pick<MemoryRecord, "id" | "displayText" | "payload">,
  fields: readonly Pick<MemoryField, "id" | "name">[],
  search: string,
): RecordSearchHit | null {
  const query = search.trim().toLocaleLowerCase();
  if (!query) {
    return null;
  }

  function find(text: string) {
    const folded = text.toLocaleLowerCase();
    const start = folded.indexOf(query);
    if (start < 0) {
      return null;
    }
    const end = start + query.length;
    return folded.length === text.length
      ? { text, start, end }
      : { text, ...originalRange(text, start, end) };
  }

  for (const field of fields) {
    const value = record.payload[field.id];
    if (value === undefined) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      const hit = find(String(item));
      if (hit) {
        return { ...hit, source: "field", fieldId: field.id, label: field.name };
      }
    }
  }
  const title = find(record.displayText);
  if (title) {
    return { ...title, source: "title", label: "显示文本" };
  }
  const id = find(record.id);
  return id ? { ...id, source: "id", label: "记录 ID" } : null;
}
