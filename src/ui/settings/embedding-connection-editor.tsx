import { useState } from "react";
import type { EmbeddingConnection } from "../../features/settings/plugin-settings.ts";

export function EmbeddingConnectionEditor(props: {
  readonly connection: EmbeddingConnection | undefined;
  readonly onSave: (connection: EmbeddingConnection) => void;
}) {
  const [draft, setDraft] = useState<EmbeddingConnection>(
    () =>
      props.connection ?? {
        baseUrl: "https://api.openai.com/v1",
        apiKey: "",
        model: "text-embedding-3-small",
        dimensions: 1536,
        maxInputChars: 6000,
      },
  );
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  return (
    <details className="stm-setting-group" data-stm-section="embedding-connection">
      <summary className="stm-setting-group-title">
        语义检索连接{props.connection ? ` · ${props.connection.model}` : " · 尚未配置"}
      </summary>
      <p className="stm-setting-hint">
        选中的记忆片段和查询文本将发送到此端点。支持 OpenAI 兼容 embedding
        接口，端点需允许浏览器跨域请求（CORS）。字符上限为估算限制，请按服务商的模型限制配置。
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          try {
            const url = new URL(draft.baseUrl);
            if (!["http:", "https:"].includes(url.protocol))
              throw new Error("端点需使用 HTTP 或 HTTPS");
            if (!draft.model.trim()) throw new Error("请输入模型名");
            if (!Number.isInteger(draft.dimensions) || draft.dimensions < 1)
              throw new Error("向量维度需为正整数");
            if (!Number.isInteger(draft.maxInputChars) || draft.maxInputChars < 256)
              throw new Error("输入字符上限需为至少 256 的整数");
            props.onSave(draft);
            setError(undefined);
            setSaved(true);
          } catch (failure) {
            setError((failure as Error).message);
          }
        }}
      >
        <label className="stm-form-row">
          <span className="stm-form-label">Base URL</span>
          <input
            className="stm-input"
            type="url"
            required
            value={draft.baseUrl}
            data-stm-field="embedding-url"
            onChange={(event) => {
              setSaved(false);
              setDraft({ ...draft, baseUrl: event.target.value });
            }}
          />
        </label>
        <label className="stm-form-row">
          <span className="stm-form-label">API Key</span>
          <input
            className="stm-input"
            type="password"
            autoComplete="off"
            value={draft.apiKey}
            data-stm-field="embedding-api-key"
            onChange={(event) => {
              setSaved(false);
              setDraft({ ...draft, apiKey: event.target.value });
            }}
          />
        </label>
        <label className="stm-form-row">
          <span className="stm-form-label">模型名</span>
          <input
            className="stm-input"
            required
            value={draft.model}
            data-stm-field="embedding-model"
            onChange={(event) => {
              setSaved(false);
              setDraft({ ...draft, model: event.target.value });
            }}
          />
        </label>
        <label className="stm-form-row">
          <span className="stm-form-label">向量维度</span>
          <input
            className="stm-input"
            type="number"
            required
            min="1"
            value={draft.dimensions}
            data-stm-field="embedding-dimensions"
            onChange={(event) => {
              setSaved(false);
              setDraft({ ...draft, dimensions: Number(event.target.value) });
            }}
          />
        </label>
        <label className="stm-form-row">
          <span className="stm-form-label">输入字符上限（估算）</span>
          <input
            className="stm-input"
            type="number"
            required
            min="256"
            value={draft.maxInputChars}
            data-stm-field="embedding-max-input"
            onChange={(event) => {
              setSaved(false);
              setDraft({ ...draft, maxInputChars: Number(event.target.value) });
            }}
          />
        </label>
        {error ? (
          <p className="stm-form-error" role="alert">
            {error}
          </p>
        ) : null}
        {saved ? (
          <p className="stm-setting-hint" role="status">
            连接已保存；模型或端点变更后请同步表格索引。
          </p>
        ) : null}
        <button
          className="stm-button stm-button--primary"
          type="submit"
          data-action="save-embedding-connection"
        >
          保存连接
        </button>
      </form>
    </details>
  );
}
