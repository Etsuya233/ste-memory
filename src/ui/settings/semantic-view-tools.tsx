import { useEffect, useRef, useState } from "react";
import type { MemorySpaceId, MemoryTable } from "../../features/memory/index.ts";
import type { MemoryView } from "../../features/macros/memory-views.ts";
import type {
  SemanticChunk,
  SemanticMessage,
  SemanticRetrievalService,
  SemanticSearchResult,
} from "../../features/semantic-retrieval/semantic-retrieval-service.ts";

export interface SemanticViewToolsPorts {
  readonly service: SemanticRetrievalService;
  readonly readEnabledNames: () => readonly string[];
  readonly writeEnabledNames: (names: readonly string[]) => void;
  readonly readMessages: (count: number) => readonly SemanticMessage[];
  readonly previewIndex?: (
    spaceId: MemorySpaceId,
    table: MemoryTable,
  ) => Promise<{ readonly recordName: string; readonly chunks: readonly SemanticChunk[] }>;
  readonly enableIndex: (spaceId: MemorySpaceId, table: MemoryTable) => Promise<void>;
}

export function SemanticViewTools(props: {
  readonly spaceId: string;
  readonly view: MemoryView;
  readonly table: MemoryTable | undefined;
  readonly ports: SemanticViewToolsPorts;
  readonly saved: boolean;
}) {
  const currentView = useRef("");
  const viewSignature = JSON.stringify([props.spaceId, props.view]);
  currentView.current = viewSignature;
  const enabled = props.ports.readEnabledNames().includes(props.view.name);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SemanticSearchResult>();
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<{
    readonly recordName: string;
    readonly chunks: readonly SemanticChunk[];
  }>();
  const [indexEnabled, setIndexEnabled] = useState(false);
  const [snapshot, setSnapshot] = useState(() => props.ports.service.readSnapshot(props.view.name));
  useEffect(() => {
    setPreview(undefined);
    setResult(undefined);
    setError(undefined);
    setSnapshot(props.ports.service.readSnapshot(props.view.name));
  }, [props.spaceId, props.view, props.ports.service]);
  useEffect(() => {
    setIndexEnabled(false);
  }, [props.spaceId, props.table?.id]);
  async function run(action: () => Promise<void>) {
    const signature = viewSignature;
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      if (currentView.current === signature) setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stm-setting-subgroup" data-stm-section="semantic-view-tools">
      {props.saved ? (
        <label className="stm-checkbox-label">
          <input
            type="checkbox"
            data-action="toggle-semantic-view"
            checked={enabled}
            onChange={(event) => {
              const selected = event.target.checked;
              const names = props.ports
                .readEnabledNames()
                .filter((name) => name !== props.view.name);
              props.ports.writeEnabledNames(selected ? [...names, props.view.name] : names);
            }}
          />
          本聊天启用 · <span className="stm-mono">{props.view.name}</span>
        </label>
      ) : null}
      {props.saved && !enabled ? (
        <p className="stm-setting-hint">本聊天未启用；勾选后在下一次生成前准备此视图。</p>
      ) : null}
      {props.table && !props.table.semanticIndex?.enabled && !indexEnabled ? (
        <div className="stm-setting-actions">
          <span className="stm-setting-hint">此表尚未启用索引。</span>
          <button
            className="stm-button"
            type="button"
            data-action="enable-view-table-index"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await props.ports.enableIndex(props.spaceId as MemorySpaceId, props.table!);
                setIndexEnabled(true);
              })
            }
          >
            使用默认配置建立索引
          </button>
        </div>
      ) : null}
      <div className="stm-setting-actions">
        <button
          className="stm-button"
          type="button"
          data-action="test-semantic-search"
          disabled={busy || !props.table}
          onClick={() =>
            void run(async () => {
              setResult(undefined);
              const next = await props.ports.service.search(
                props.spaceId as MemorySpaceId,
                props.view,
                props.ports.readMessages(props.view.semantic!.recentMessages),
              );
              if (currentView.current === viewSignature) setResult(next);
            })
          }
        >
          {busy ? "处理中…" : "试检索"}
        </button>
        {props.ports.previewIndex ? (
          <button
            type="button"
            className="stm-button"
            data-action="preview-view-table-chunks"
            disabled={
              busy || !props.table || (!props.table.semanticIndex?.enabled && !indexEnabled)
            }
            onClick={() =>
              void run(async () =>
                setPreview(
                  await props.ports.previewIndex!(props.spaceId as MemorySpaceId, props.table!),
                ),
              )
            }
          >
            预览示例片段
          </button>
        ) : null}
        {props.saved ? (
          <button
            className="stm-button"
            type="button"
            data-action="refresh-semantic-snapshot"
            onClick={() => setSnapshot(props.ports.service.readSnapshot(props.view.name))}
          >
            查看本轮宏状态
          </button>
        ) : null}
      </div>
      <p className="stm-setting-hint">
        试检索会调用 embedding 服务，结果单独展示。表格页「语义检索」可预览片段和调整字段分组。
      </p>
      {preview ? (
        <div data-stm-field="view-table-chunk-preview">
          <p className="stm-setting-hint">
            示例记录：{preview.recordName} · {preview.chunks.length} 个片段 · 本地处理，不调用
            embedding；更多记录在表格页预览
          </p>
          {preview.chunks.map((chunk) => (
            <div key={chunk.position} className="stm-preset-fragment">
              <p className="stm-setting-hint">
                片段 {chunk.position + 1} · {Array.from(chunk.text).length} 字符（估算长度）
              </p>
              <pre className="stm-semantic-text">{chunk.text}</pre>
            </div>
          ))}
        </div>
      ) : null}
      {indexEnabled ? (
        <p className="stm-setting-hint" role="status">
          已启用索引，正在后台同步；已完成记录即可检索。
        </p>
      ) : null}
      {props.saved ? (
        <div data-stm-field="semantic-snapshot">
          <p className="stm-setting-hint">
            宏快照：
            {snapshot
              ? (
                  {
                    preparing: "本轮准备中",
                    current: "本轮结果",
                    previous: "上次结果",
                    error: "准备失败",
                  } as const
                )[snapshot.state]
              : "尚无生成结果"}
          </p>
          {snapshot?.result ? (
            <>
              <p className="stm-setting-hint">查询：{snapshot.result.queryText}</p>
              <pre className="stm-semantic-text">{snapshot.result.text || "（无命中）"}</pre>
            </>
          ) : null}
          {snapshot?.error ? <p className="stm-form-error">{snapshot.error}</p> : null}
        </div>
      ) : null}
      {result ? (
        <div data-stm-field="semantic-search-result">
          <p className="stm-setting-hint">
            候选 {result.coverage.total} · 可检索 {result.coverage.completed} · 待更新{" "}
            {result.coverage.pending} · 失败 {result.coverage.failed} · 无正文{" "}
            {result.coverage.empty}
          </p>
          <p className="stm-setting-hint">实际查询：{result.queryText}</p>
          <p className="stm-setting-hint">
            命中 {result.hits.length} 条 · 预算跳过 {result.budgetSkipped.length} 条
          </p>
          {result.budgetSkipped.length ? (
            <p className="stm-setting-hint">
              完整记录超出剩余预算：{result.budgetSkipped.join("、")}
            </p>
          ) : null}
          {result.hits.map((hit) => (
            <details className="stm-preset-fragment" key={hit.recordId}>
              <summary>
                相似度 {hit.score.toFixed(4)} · {hit.recordId}
              </summary>
              <pre className="stm-semantic-text">{hit.chunkText}</pre>
            </details>
          ))}
          <p className="stm-setting-name">最终宏文本</p>
          <pre className="stm-semantic-text">{result.text || "（无命中）"}</pre>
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
