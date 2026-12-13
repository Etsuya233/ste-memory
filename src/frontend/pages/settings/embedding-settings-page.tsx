import { SettingNumber } from "./setting-number.tsx";
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "../../primitives/button.tsx";
import { Input } from "../../primitives/input.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../../primitives/field.tsx";
import { ConfirmAction } from "../../components/confirmation.tsx";
import { PageSection } from "../../components/page-section.tsx";
import {
  parseEmbeddingConnection,
  type EmbeddingConnection,
} from "../../../features/settings/embedding-connection.ts";
import {
  SettingsEditor,
  SecretInput,
  type SettingsSubpageProps,
} from "./connection-settings-editor.tsx";
import { persistSettingsEdit } from "./connection-settings-model.ts";

function draftFromConnection(connection: EmbeddingConnection | undefined) {
  return {
    baseUrl: connection?.baseUrl ?? "",
    apiKey: connection?.apiKey ?? "",
    model: connection?.model ?? "",
    maxInputChars: String(connection?.maxInputChars ?? 8000),
    timeoutSeconds: String(connection?.timeoutSeconds ?? 120),
    dimensions: connection?.dimensions?.toString() ?? "",
  };
}

export function EmbeddingSettingsPage({
  services,
  controls,
  onBack,
  registerLeaveGuard,
}: SettingsSubpageProps) {
  const [initial, setInitial] = useState(() =>
    draftFromConnection(services.settings.read().embeddingConnection),
  );
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  async function persist(remove = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const connection = remove
        ? undefined
        : parseEmbeddingConnection({
            ...draft,
            maxInputChars: Number(draft.maxInputChars),
            timeoutSeconds: Number(draft.timeoutSeconds),
            dimensions: draft.dimensions.trim() ? Number(draft.dimensions) : undefined,
          });
      const result = await persistSettingsEdit(
        services,
        () => services.settings.setEmbeddingConnection(connection),
        (settings) => JSON.stringify(settings.embeddingConnection) === JSON.stringify(connection),
      );
      if (result.saved) {
        const next = draftFromConnection(result.settings.embeddingConnection);
        setInitial(next);
        setDraft(next);
        setNotice(remove ? "向量连接已移除。" : "向量连接已保存，新的索引请求会使用此配置。");
      }
      if (result.error) {
        setError(
          `${result.saved ? "配置已保存，后续索引刷新失败" : "配置未保存"}：${result.error}`,
        );
      }
      if (remove && !result.saved) {
        throw new Error(result.error ?? "连接未移除");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      if (remove) {
        throw cause;
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsEditor
      title="Embedding 连接"
      scope="settings-embedding"
      controls={controls}
      onBack={onBack}
      registerLeaveGuard={registerLeaveGuard}
      dirty={dirty}
      busy={busy}
      onDiscard={() => setDraft(initial)}
      onSave={() => void persist()}
      error={error}
      notice={notice}
    >
      <div className="ste:@container">
        <div className="ste:grid ste:grid-cols-1 ste:items-start ste:gap-4 ste:@min-[670px]:grid-cols-2">
          <PageSection
            title="连接信息"
            meta={
              <span className="ste:text-xs ste:text-muted-foreground">浏览器直连，需允许跨域</span>
            }
          >
            <FieldGroup className="ste:gap-3">
              <Field className="ste:gap-1.5">
                <FieldLabel htmlFor="embedding-url">API 地址（Base URL）</FieldLabel>
                <Input
                  id="embedding-url"
                  type="url"
                  value={draft.baseUrl}
                  required
                  placeholder="https://example.com/v1"
                  onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                />
              </Field>
              <Field className="ste:gap-1.5">
                <FieldLabel htmlFor="embedding-key">API Key</FieldLabel>
                <SecretInput
                  id="embedding-key"
                  placeholder="可选"
                  label="Embedding API Key"
                  value={draft.apiKey}
                  onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                />
              </Field>
              <Field className="ste:gap-1.5">
                <FieldLabel htmlFor="embedding-model">Embedding 模型</FieldLabel>
                <Input
                  id="embedding-model"
                  placeholder="text-embedding-3-small"
                  value={draft.model}
                  required
                  onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                />
              </Field>
            </FieldGroup>
          </PageSection>
          <PageSection title="输入与超时" bodyClassName="ste:py-1.5">
            <FieldGroup className="ste:gap-0">
              <SettingNumber
                id="embedding-chars"
                label="单条输入字符上限"
                min={1}
                step={1}
                value={draft.maxInputChars}
                required
                onChange={(event) => setDraft({ ...draft, maxInputChars: event.target.value })}
              />
              <SettingNumber
                id="embedding-timeout"
                label="请求超时（秒）"
                min={1}
                max={1800}
                step={1}
                value={draft.timeoutSeconds}
                required
                onChange={(event) => setDraft({ ...draft, timeoutSeconds: event.target.value })}
              />
              <SettingNumber
                id="embedding-dimensions"
                label="向量维度（可留空）"
                placeholder="默认"
                min={1}
                step={1}
                value={draft.dimensions}
                onChange={(event) => setDraft({ ...draft, dimensions: event.target.value })}
              />
            </FieldGroup>
            {services.settings.read().embeddingConnection &&
              (initial.model !== draft.model || initial.dimensions !== draft.dimensions) && (
                <FieldDescription role="status" className="ste:pb-2">
                  更换模型或维度后，需重新生成相关索引。
                </FieldDescription>
              )}
          </PageSection>
        </div>
      </div>
      {services.settings.read().embeddingConnection ? (
        <Button
          type="button"
          variant="ghost"
          className="ste:self-center ste:text-destructive ste:hover:text-destructive"
          onClick={() => setDeleting(true)}
        >
          <Trash2 />
          移除向量连接
        </Button>
      ) : null}
      <ConfirmAction
        open={deleting}
        onOpenChange={setDeleting}
        title="移除向量连接？"
        description="之后无法提交索引和语义检索请求，记忆正文与已有索引会保留。"
        confirmLabel="移除连接"
        destructive
        onConfirm={() => persist(true)}
      />
    </SettingsEditor>
  );
}
