import { useEffect, useState } from "react";
import type {
  MemoryField,
  MemoryRecord,
  MemorySpaceId,
  MemoryTable,
} from "../../features/memory/index.ts";
import {
  automaticSemanticConfig,
  type SemanticChunk,
  type SemanticRetrievalService,
} from "../../features/semantic-retrieval/semantic-retrieval-service.ts";

type IndexConfig = NonNullable<MemoryTable["semanticIndex"]>;
export function SemanticTableEditor(props: {
  readonly spaceId: MemorySpaceId;
  readonly table: MemoryTable;
  readonly fields: readonly MemoryField[];
  readonly semantic: SemanticRetrievalService;
  readonly readRecords: () => Promise<readonly MemoryRecord[]>;
  readonly onSave: (config: IndexConfig) => Promise<void>;
}) {
  const [draft, setDraft] = useState<IndexConfig>(
    () => props.table.semanticIndex ?? automaticSemanticConfig(),
  );
  const [records, setRecords] = useState<readonly MemoryRecord[]>([]);
  const [recordId, setRecordId] = useState("");
  const [chunks, setChunks] = useState<readonly SemanticChunk[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [status, setStatus] = useState(() => props.semantic.status());
  useEffect(() => {
    const timer = window.setInterval(() => setStatus(props.semantic.status()), 1000);
    return () => window.clearInterval(timer);
  }, [props.semantic]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      setStatus(props.semantic.status());
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const fields = props.fields.filter((field) => field.enabled);
  const invalidFields = [
    ...new Set([...draft.contextFieldIds, ...draft.groups.flatMap((group) => group.fieldIds)]),
  ].filter((id) => !fields.some((field) => field.id === id));
  return (
    <div className="stm-preset-editor" data-stm-section="semantic-table-editor">
      <label className="stm-checkbox-label">
        <input
          type="checkbox"
          checked={draft.enabled}
          data-stm-field="semantic-index-enabled"
          onChange={(event) => {
            setSaved(false);
            setDraft({ ...draft, enabled: event.target.checked });
          }}
        />
        启用此表语义索引
      </label>
      <label className="stm-form-row">
        <span className="stm-form-label">片段配置</span>
        <select
          className="stm-input"
          data-stm-field="semantic-index-mode"
          value={draft.mode}
          onChange={(event) => {
            const mode = event.target.value as IndexConfig["mode"];
            setSaved(false);
            if (mode === "preset")
              setDraft({ ...props.table.semanticIndex!, enabled: draft.enabled });
            else
              setDraft({
                ...draft,
                mode,
                groups:
                  mode === "custom" && draft.groups.length === 0
                    ? fields.map((field) => ({
                        name: field.name,
                        fieldIds: [field.id],
                        split: "paragraph",
                      }))
                    : draft.groups,
              });
          }}
        >
          <option value="auto">自动配置（推荐）</option>
          {props.table.semanticIndex?.mode === "preset" ? (
            <option value="preset">使用预设配置（推荐）</option>
          ) : null}
          <option value="custom">自定义字段分组</option>
        </select>
      </label>
      <p className="stm-setting-hint">
        自动配置使用当前启用字段；分组预览与实际发送的片段一致。索引保存在本地，备份恢复后需重新生成。
      </p>
      {draft.mode !== "auto" && invalidFields.length ? (
        <p className="stm-form-error" role="alert">
          配置引用了已删除或停用字段：{invalidFields.join("、")}。请启用对应字段或修改分组。
          <button
            type="button"
            className="stm-button"
            data-action="remove-invalid-semantic-fields"
            onClick={() =>
              setDraft({
                ...draft,
                mode: "custom",
                contextFieldIds: draft.contextFieldIds.filter((id) => !invalidFields.includes(id)),
                groups: draft.groups.map((group) => ({
                  ...group,
                  fieldIds: group.fieldIds.filter((id) => !invalidFields.includes(id)),
                })),
              })
            }
          >
            移除失效字段
          </button>
        </p>
      ) : null}
      {draft.mode === "custom" ? (
        <>
          <label className="stm-checkbox-label">
            <input
              type="checkbox"
              checked={draft.includeTitle}
              onChange={(event) => setDraft({ ...draft, includeTitle: event.target.checked })}
            />
            每个片段附加记录显示文本
          </label>
          <div className="stm-form-row">
            <span className="stm-form-label">上下文字段</span>
            <div className="stm-checkbox-group">
              {fields.map((field) => (
                <label className="stm-checkbox-label" key={field.id}>
                  <input
                    type="checkbox"
                    checked={draft.contextFieldIds.includes(field.id)}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        contextFieldIds: event.target.checked
                          ? [...draft.contextFieldIds, field.id]
                          : draft.contextFieldIds.filter((id) => id !== field.id),
                      })
                    }
                  />
                  {field.name}
                </label>
              ))}
            </div>
          </div>
          {draft.groups.map((group, index) => (
            <div className="stm-preset-fragment" key={index}>
              <label className="stm-form-row">
                <span className="stm-form-label">分组名称</span>
                <input
                  className="stm-input"
                  aria-label={`分组 ${index + 1} 名称`}
                  value={group.name}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      groups: draft.groups.map((item, i) =>
                        i === index ? { ...item, name: event.target.value } : item,
                      ),
                    })
                  }
                />
              </label>
              <div className="stm-checkbox-group">
                {fields.map((field) => (
                  <label className="stm-checkbox-label" key={field.id}>
                    <input
                      type="checkbox"
                      disabled={
                        !group.fieldIds.includes(field.id) &&
                        draft.groups.some((item) => item.fieldIds.includes(field.id))
                      }
                      checked={group.fieldIds.includes(field.id)}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          groups: draft.groups.map((item, i) =>
                            i === index
                              ? {
                                  ...item,
                                  fieldIds: event.target.checked
                                    ? [...item.fieldIds, field.id]
                                    : item.fieldIds.filter((id) => id !== field.id),
                                }
                              : item,
                          ),
                        })
                      }
                    />
                    {field.name}
                  </label>
                ))}
              </div>
              <span className="stm-setting-hint">
                {group.split === "whole" ? "整组一个片段" : "按段落与长度切分"}
              </span>
              <button
                className="stm-button"
                type="button"
                onClick={() =>
                  setDraft({ ...draft, groups: draft.groups.filter((_, i) => i !== index) })
                }
              >
                删除分组
              </button>
            </div>
          ))}
          <button
            className="stm-button"
            type="button"
            data-action="add-semantic-group"
            onClick={() =>
              setDraft({
                ...draft,
                groups: [
                  ...draft.groups,
                  { name: `分组 ${draft.groups.length + 1}`, fieldIds: [], split: "paragraph" },
                ],
              })
            }
          >
            添加分组
          </button>
        </>
      ) : null}
      <div className="stm-setting-actions">
        <button
          className="stm-button stm-button--primary"
          type="button"
          disabled={busy}
          data-action="save-semantic-index"
          onClick={() =>
            void run(async () => {
              await props.onSave(draft);
              setSaved(true);
              if (draft.enabled) await props.semantic.scan(props.spaceId, [props.table.id]);
            })
          }
        >
          保存并更新索引
        </button>
        <button
          className="stm-button"
          type="button"
          disabled={busy || !props.table.semanticIndex?.enabled}
          data-action="sync-semantic-index"
          onClick={() => void run(() => props.semantic.scan(props.spaceId, [props.table.id]))}
        >
          同步索引
        </button>
        <button
          className="stm-button"
          type="button"
          disabled={busy || !props.table.semanticIndex?.enabled}
          data-action="retry-semantic-index"
          onClick={() => void run(() => props.semantic.scan(props.spaceId, [props.table.id], true))}
        >
          重试失败项
        </button>
        <button
          className="stm-button"
          type="button"
          disabled={!status.running && status.pending === 0}
          data-action="stop-semantic-index"
          onClick={() => {
            props.semantic.stop();
            setStatus(props.semantic.status());
          }}
        >
          停止更新
        </button>
        <button
          className="stm-button"
          type="button"
          disabled={busy}
          data-action="clear-semantic-index"
          onClick={() => {
            if (
              window.confirm(
                "清除此表本地索引？记忆记录与片段配置保留，下次同步会再次调用 embedding 服务。",
              )
            )
              void run(() => props.semantic.clear(props.spaceId, props.table.id));
          }}
        >
          清除索引
        </button>
      </div>
      <p className="stm-setting-hint" role="status">
        本页面更新进度：{status.running ? "更新中" : "空闲"} · 本次完成 {status.completed} · 待处理{" "}
        {status.pending} · 错误 {status.errors.length}
        {saved ? " · 配置已保存" : ""}
      </p>
      {status.errors.length ? (
        <details>
          <summary>更新错误</summary>
          {status.errors.map((item) => (
            <p className="stm-form-error" key={item.recordId}>
              {item.recordId}：{item.message}
            </p>
          ))}
        </details>
      ) : null}
      <div className="stm-setting-actions">
        <button
          className="stm-button"
          type="button"
          disabled={busy}
          data-action="load-semantic-preview-records"
          onClick={() =>
            void run(async () => {
              const list = await props.readRecords();
              setRecords(list);
              setRecordId(list[0]?.id ?? "");
              setChunks(undefined);
            })
          }
        >
          选择示例记录（最近 100 条）
        </button>
        <select
          className="stm-input"
          aria-label="片段预览记录"
          value={recordId}
          onChange={(event) => {
            setRecordId(event.target.value);
            setChunks(undefined);
          }}
        >
          <option value="">选择记录…</option>
          {records.map((record) => (
            <option key={record.id} value={record.id}>
              {record.displayText || "空显示文本"}
            </option>
          ))}
        </select>
        <button
          className="stm-button"
          type="button"
          disabled={busy || !recordId || !draft.enabled}
          data-action="preview-semantic-chunks"
          onClick={() =>
            void run(async () =>
              setChunks(
                await props.semantic.preview(props.spaceId, props.table.id, recordId, draft),
              ),
            )
          }
        >
          刷新片段预览
        </button>
      </div>
      {chunks ? (
        <div data-stm-field="semantic-chunks">
          <p className="stm-setting-hint">共 {chunks.length} 个片段 · 本地预览，不调用 embedding</p>
          {chunks.map((chunk) => (
            <div key={chunk.position} className="stm-preset-fragment">
              <p className="stm-setting-hint">
                片段 {chunk.position + 1} · {Array.from(chunk.text).length} 字符（估算长度） ·{" "}
                {chunk.fieldIds
                  .map((id) => props.fields.find((field) => field.id === id)?.name ?? id)
                  .join("、")}
              </p>
              <pre className="stm-semantic-text">{chunk.text}</pre>
            </div>
          ))}
        </div>
      ) : null}
      {error ? (
        <p className="stm-form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
