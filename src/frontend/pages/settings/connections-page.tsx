import { defaultIdFactory } from "../../../common/id.ts";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, Plus, Trash2 } from "lucide-react";
import { Button } from "../../primitives/button.tsx";
import { Input } from "../../primitives/input.tsx";
import { NativeSelect, NativeSelectOption } from "../../primitives/native-select.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../../primitives/field.tsx";
import {
  Item,
  ItemContent,
  ItemTitle,
  ItemDescription,
  ItemActions,
  ItemGroup,
} from "../../primitives/item.tsx";
import { PageContent, PageHeader } from "../../components/page-layout.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { ConfirmAction, usePageLeave } from "../../components/confirmation.tsx";
import { PageEmpty, StatusNotice } from "../../components/page-state.tsx";
import { usePageScroll } from "../../components/use-page-scroll.ts";
import {
  createConnectionDraft,
  connectionFromDraft,
  type AgentConnectionDraft,
} from "../../models/settings/agent-connection-draft.ts";
import {
  agentConnectionSelection,
  SESSION_MODES,
  removeAgentConnection,
  setAgentConnection,
  upsertAgentConnection,
  type AgentConnection,
  type AgentConnectionTarget,
} from "../../../features/settings/agent-connections.ts";
import {
  SettingsEditor,
  SecretInput,
  type SettingsSubpageProps,
} from "./connection-settings-editor.tsx";
import { normalizedAgentConnection, persistSettingsEdit } from "./connection-settings-model.ts";

export function ConnectionsPage(props: SettingsSubpageProps) {
  const [editing, setEditing] = useState<AgentConnectionDraft | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  return editing ? (
    <AgentConnectionEditor
      {...props}
      key={editing.id}
      initial={editing}
      onBack={() => setEditing(null)}
      onSaved={(message) => {
        setNotice(message);
        setEditing(null);
      }}
    />
  ) : (
    <ConnectionList
      {...props}
      notice={notice}
      onEdit={(connection) =>
        setEditing(createConnectionDraft(connection, () => defaultIdFactory("memory")))
      }
      onCreate={() =>
        setEditing({
          id: defaultIdFactory("memory"),
          name: "",
          baseUrl: "",
          apiKey: "",
          model: "",
          headerRows: [],
        })
      }
    />
  );
}

function ConnectionList({
  services,
  controls,
  onBack,
  registerLeaveGuard,
  notice: savedNotice,
  onEdit,
  onCreate,
}: SettingsSubpageProps & {
  notice: string | null;
  onEdit: (connection: AgentConnection) => void;
  onCreate: () => void;
}) {
  const [settings, setSettings] = useState(() => services.settings.read());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState(savedNotice);
  const [selectionSaved, setSelectionSaved] = useState(false);
  const scroll = usePageScroll(services, "global-connections-list", true);
  const { requestLeave, confirmation } = usePageLeave({
    dirty: false,
    busy,
    scope: "connection-list",
    discard: () => {},
    register: registerLeaveGuard,
  });
  async function select(target: AgentConnectionTarget, id: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    setSelectionSaved(false);
    try {
      if (
        id &&
        !services.settings.read().agentConnections.some((connection) => connection.id === id)
      ) {
        throw new Error("所选连接已不存在，请重新选择");
      }
      const result = await persistSettingsEdit(
        services,
        () =>
          services.settings.save(
            setAgentConnection(services.settings.read(), target, id || undefined),
          ),
        (value) => agentConnectionSelection(value, target) === (id || undefined),
      );
      setSettings(result.settings);
      if (result.error) {
        setError(`${result.saved ? "选择已保存，后续刷新失败" : "选择未保存"}：${result.error}`);
      } else {
        setSelectionSaved(true);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader
        title="Agent 连接"
        {...controls}
        onBack={() => requestLeave(onBack)}
        busy={busy}
      />
      <PageContent
        ref={scroll.ref}
        onScroll={scroll.onScroll}
        className="ste:flex ste:flex-col ste:gap-5"
      >
        {error ? (
          <StatusNotice variant="destructive">{error}</StatusNotice>
        ) : notice ? (
          <StatusNotice>{notice}</StatusNotice>
        ) : null}
        <PageSection
          title="默认连接"
          meta={
            <span className="ste:text-xs ste:text-muted-foreground" role="status">
              {busy
                ? "保存中…"
                : selectionSaved
                  ? "已保存，仅影响新任务"
                  : "自动保存，仅影响新任务"}
            </span>
          }
          bodyClassName="ste:py-1.5"
        >
          <FieldGroup className="ste:gap-0">
            {(
              [
                ["fillTask", "表格填写"],
                ["queryChat", "Agent 对话"],
              ] as const
            ).map(([target, label]) => (
              <Field key={target} orientation="horizontal" className="ste:min-h-12 ste:gap-2">
                <FieldLabel htmlFor={`connection-${target}`}>{label}</FieldLabel>
                <NativeSelect
                  id={`connection-${target}`}
                  className="ste:min-w-0 ste:w-[65%] ste:max-w-72"
                  disabled={busy}
                  value={agentConnectionSelection(settings, target) ?? ""}
                  onChange={(event) => void select(target, event.target.value)}
                >
                  <NativeSelectOption value="">跟随 SillyTavern</NativeSelectOption>
                  {settings.agentConnections.map((connection) => (
                    <NativeSelectOption key={connection.id} value={connection.id}>
                      {connection.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            ))}
          </FieldGroup>
        </PageSection>
        <PageSection
          title="独立连接"
          action={
            <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={onCreate}
                disabled={busy}
                data-action="create-connection"
              >
                <Plus />
                新建
              </Button>
            </div>
          }
          bodyClassName="ste:p-0"
        >
          {settings.agentConnections.length ? (
            <ItemGroup className="ste:gap-0 ste:divide-y ste:divide-border">
              {settings.agentConnections.map((connection) => (
                <div role="listitem" key={connection.id}>
                  <Item
                    render={<button type="button" disabled={busy} />}
                    className="ste:rounded-none ste:border-0 ste:px-4 ste:py-2.5 ste:text-left ste:hover:bg-muted/60 ste:focus-visible:ring-inset"
                    onClick={() => onEdit(connection)}
                    data-action="edit-connection"
                  >
                    <ItemContent className="ste:min-w-0">
                      <ItemTitle className="ste:text-sm ste:break-all">{connection.name}</ItemTitle>
                      <ItemDescription className="ste:break-all ste:text-xs">
                        {connection.model}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <span className="ste:whitespace-nowrap ste:text-xs ste:text-muted-foreground">
                        {[
                          settings.fillTaskConnectionId === connection.id && "填表",
                          settings.queryChatConnectionId === connection.id && "对话",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      <ChevronRight className="ste:size-4 ste:text-muted-foreground" />
                    </ItemActions>
                  </Item>
                </div>
              ))}
            </ItemGroup>
          ) : (
            <PageEmpty title="暂无独立连接" />
          )}
        </PageSection>
      </PageContent>
      {confirmation}
    </div>
  );
}

function AgentConnectionEditor({
  services,
  controls,
  onBack,
  registerLeaveGuard,
  initial,
  onSaved,
}: SettingsSubpageProps & { initial: AgentConnectionDraft; onSaved: (notice: string) => void }) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [models, setModels] = useState<readonly string[]>([]);
  const [testResult, setTestResult] = useState<{ error: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const testGeneration = useRef(0);
  useEffect(
    () => () => {
      testGeneration.current++;
    },
    [],
  );
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const [exists] = useState(() =>
    services.settings.read().agentConnections.some((connection) => connection.id === initial.id),
  );
  function change(next: AgentConnectionDraft) {
    if (
      next.baseUrl !== draft.baseUrl ||
      next.apiKey !== draft.apiKey ||
      JSON.stringify(next.headerRows) !== JSON.stringify(draft.headerRows)
    ) {
      testGeneration.current++;
      setModels([]);
      setTestResult(null);
      setTesting(false);
    }
    setDraft(next);
    setError(null);
  }
  function addHeader() {
    change({
      ...draft,
      headerRows: [...draft.headerRows, { id: defaultIdFactory("memory"), name: "", value: "" }],
    });
  }
  function updateHeader(id: string, patch: { name?: string; value?: string }) {
    change({
      ...draft,
      headerRows: draft.headerRows.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }
  async function runTest() {
    const token = ++testGeneration.current;
    setTesting(true);
    setModels([]);
    setTestResult(null);
    try {
      const connection = connectionFromDraft(draft);
      if (!connection.baseUrl.trim()) {
        throw new Error("请填写连接地址");
      }
      const result = await services.testAgentConnection(connection);
      if (token !== testGeneration.current) {
        return;
      }
      if (result.ok) {
        setModels(result.models);
        setTestResult({ error: false, text: `已连接 · ${result.models.length} 个模型` });
      } else {
        setTestResult({ error: true, text: result.error });
      }
    } catch (cause) {
      if (token === testGeneration.current) {
        setTestResult({
          error: true,
          text: cause instanceof Error ? cause.message : String(cause),
        });
      }
    } finally {
      if (token === testGeneration.current) {
        setTesting(false);
      }
    }
  }
  async function save() {
    setBusy(true);
    setError(null);
    try {
      const connection = normalizedAgentConnection(connectionFromDraft(draft));
      const result = await persistSettingsEdit(
        services,
        () => {
          const latest = services.settings.read();
          if (exists && !latest.agentConnections.some((item) => item.id === connection.id)) {
            throw new Error("连接已被删除，请返回后重新创建");
          }
          services.settings.save(upsertAgentConnection(latest, connection));
        },
        (settings) =>
          JSON.stringify(settings.agentConnections.find((item) => item.id === connection.id)) ===
          JSON.stringify(connection),
      );
      if (result.saved) {
        onSaved(result.error ? `连接已保存，后续刷新失败：${result.error}` : "连接已保存。");
      } else {
        setError(`连接未保存：${result.error ?? "保存结果与草稿不一致"}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    try {
      const result = await persistSettingsEdit(
        services,
        () => services.settings.save(removeAgentConnection(services.settings.read(), draft.id)),
        (settings) => !settings.agentConnections.some((item) => item.id === draft.id),
      );
      if (!result.saved) {
        throw new Error(result.error ?? "连接未删除");
      }
      onSaved(
        result.error
          ? `连接已删除，后续刷新失败：${result.error}`
          : "连接已删除，原有选择已改为跟随 SillyTavern。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsEditor
      title={exists ? "编辑 Agent 连接" : "新建 Agent 连接"}
      scope={`connection-${initial.id}`}
      controls={controls}
      onBack={onBack}
      registerLeaveGuard={registerLeaveGuard}
      dirty={dirty}
      busy={busy}
      onDiscard={() => setDraft(initial)}
      onSave={() => void save()}
      error={error}
    >
      <PageSection title="连接信息">
        <FieldGroup className="ste:gap-3">
          <Field className="ste:gap-1.5">
            <FieldLabel htmlFor="agent-connection-name">名称</FieldLabel>
            <Input
              id="agent-connection-name"
              placeholder="例如：日常填表"
              value={draft.name}
              required
              onChange={(event) => change({ ...draft, name: event.target.value })}
            />
          </Field>
          <Field className="ste:gap-1.5">
            <FieldLabel htmlFor="agent-connection-url">API 地址（Base URL）</FieldLabel>
            <Input
              id="agent-connection-url"
              value={draft.baseUrl}
              required
              type="url"
              placeholder="https://example.com/v1"
              onChange={(event) => change({ ...draft, baseUrl: event.target.value })}
            />
          </Field>
          <Field className="ste:gap-1.5">
            <FieldLabel htmlFor="agent-connection-key">API Key</FieldLabel>
            <SecretInput
              id="agent-connection-key"
              label="API Key"
              placeholder="可选"
              value={draft.apiKey}
              onChange={(event) => change({ ...draft, apiKey: event.target.value })}
            />
          </Field>
        </FieldGroup>
      </PageSection>
      <PageSection
        title="模型"
        meta={
          testResult && !testResult.error ? (
            <span role="status" className="ste:text-xs ste:text-muted-foreground">
              {testResult.text}
            </span>
          ) : null
        }
        action={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={testing || !draft.baseUrl.trim()}
            onClick={() => void runTest()}
            data-action="test-connection"
          >
            {testing ? "正在测试…" : "测试连接"}
          </Button>
        }
      >
        <FieldGroup className="ste:gap-3">
          <Field orientation="horizontal" className="ste:grid ste:grid-cols-[auto_minmax(0,1fr)]">
            <FieldLabel htmlFor="agent-connection-model-list" className="ste:shrink-0">
              可用模型
            </FieldLabel>
            <NativeSelect
              id="agent-connection-model-list"
              className="ste:min-w-0 ste:w-full"
              disabled={testing || !models.length}
              value={models.includes(draft.model) ? draft.model : ""}
              onChange={(event) => change({ ...draft, model: event.target.value })}
            >
              <NativeSelectOption value="" disabled>
                {testing
                  ? "获取中…"
                  : models.length
                    ? "选择模型"
                    : testResult && !testResult.error
                      ? "暂无可用模型"
                      : "测试连接后可选"}
              </NativeSelectOption>
              {models.map((model) => (
                <NativeSelectOption key={model} value={model}>
                  {model}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field orientation="horizontal" className="ste:grid ste:grid-cols-[auto_minmax(0,1fr)]">
            <FieldLabel htmlFor="agent-connection-model" className="ste:shrink-0">
              模型名称
            </FieldLabel>
            <Input
              id="agent-connection-model"
              className="ste:min-w-0 ste:w-full"
              placeholder="可直接输入"
              value={draft.model}
              required
              onChange={(event) => change({ ...draft, model: event.target.value })}
            />
          </Field>
          {testResult?.error && (
            <StatusNotice variant="destructive">{testResult.text}</StatusNotice>
          )}
          <Field className="ste:gap-1.5">
            <FieldLabel htmlFor="agent-connection-session">会话标识</FieldLabel>
            <NativeSelect
              id="agent-connection-session"
              className="ste:min-w-0 ste:w-full"
              value={draft.sessionMode ?? "auto"}
              onChange={(event) =>
                change({
                  ...draft,
                  sessionMode: event.target.value as keyof typeof SESSION_MODES,
                })
              }
            >
              {Object.entries(SESSION_MODES).map(([mode, label]) => (
                <NativeSelectOption key={mode} value={mode}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldDescription>
              {draft.sessionMode === "off"
                ? "不自动添加会话标识，手动填写的请求头仍会发送。"
                : "每段 Agent 对话或每个填表任务共用一个标识。自动识别仅支持官方地址。"}
            </FieldDescription>
          </Field>
          {draft.sessionMode === "custom" && (
            <Field className="ste:gap-1.5">
              <FieldLabel htmlFor="agent-session-header">会话标识请求头名称</FieldLabel>
              <Input
                id="agent-session-header"
                value={draft.sessionHeader ?? ""}
                required
                placeholder="X-Session-Id"
                onChange={(event) => change({ ...draft, sessionHeader: event.target.value })}
              />
              <FieldDescription>已填写的同名自定义请求头优先。</FieldDescription>
            </Field>
          )}
        </FieldGroup>
      </PageSection>
      <PageSection
        title="自定义请求头"

        action={
          <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
            <Button type="button" size="sm" variant="outline" onClick={addHeader}>
              <Plus />
              添加
            </Button>
          </div>
        }
      >
        {draft.headerRows.length ? (
          <div className="ste:flex ste:flex-col ste:gap-4">
            <FieldDescription>
              名称不可重复，Content-Type 固定为 application/json。
            </FieldDescription>
            {draft.headerRows.map((row, index) => (
              <div
                key={row.id}
                className="ste:flex ste:min-w-0 ste:flex-col ste:gap-3 ste:rounded-lg ste:border ste:border-border ste:bg-muted/30 ste:p-3"
              >
                <Field className="ste:gap-1.5">
                  <FieldLabel htmlFor={`header-name-${row.id}`}>请求头 {index + 1} 名称</FieldLabel>
                  <Input
                    id={`header-name-${row.id}`}
                    value={row.name}
                    required
                    onChange={(event) => updateHeader(row.id, { name: event.target.value })}
                  />
                </Field>
                <Field className="ste:gap-1.5">
                  <FieldLabel htmlFor={`header-value-${row.id}`}>请求头 {index + 1} 值</FieldLabel>
                  <Input
                    id={`header-value-${row.id}`}
                    type="text"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={row.value}
                    onChange={(event) => updateHeader(row.id, { value: event.target.value })}
                  />
                </Field>
                <Button
                  type="button"
                  variant="ghost"
                  className="ste:self-start"
                  onClick={() =>
                    change({
                      ...draft,
                      headerRows: draft.headerRows.filter((item) => item.id !== row.id),
                    })
                  }
                >
                  <Trash2 />
                  移除请求头 {index + 1}
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </PageSection>
      {exists ? (
        <Button
          type="button"
          variant="ghost"
          className="ste:self-center ste:text-destructive ste:hover:text-destructive"
          onClick={() => setDeleting(true)}
        >
          <Trash2 />
          删除连接
        </Button>
      ) : null}
      <ConfirmAction
        open={deleting}
        onOpenChange={setDeleting}
        title={`删除连接「${draft.name}」？`}
        description="使用此连接的 Agent 将改为跟随 SillyTavern 当前连接。"
        confirmLabel="删除连接"
        destructive
        onConfirm={remove}
      />
    </SettingsEditor>
  );
}
