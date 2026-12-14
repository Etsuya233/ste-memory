import { useState } from "react";
import { isEntryPlacement } from "../../../features/settings/plugin-settings.ts";
import { SwitchField } from "../../components/form-fields.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { Input } from "../../primitives/input.tsx";
import { NativeSelect, NativeSelectOption } from "../../primitives/native-select.tsx";
import { Field, FieldLabel, FieldDescription } from "../../primitives/field.tsx";
import { SettingsEditor, type SettingsSubpageProps } from "./connection-settings-editor.tsx";
import { persistSettingsEdit } from "./connection-settings-model.ts";
import { saveFillTimeout, type SettingsSaveResult } from "./settings-actions.ts";

export function BasicSettingsPage({ services, ...props }: SettingsSubpageProps) {
  const [settings, setSettings] = useState(() => services.settings.read());
  const savedTimeout = String(settings.fillAgentTimeoutSeconds);
  const [timeout, setTimeoutValue] = useState(savedTimeout);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  async function save(
    operation: () => Promise<SettingsSaveResult>,
    field: "入口位置" | "超时" | "修订历史设置",
  ) {
    setBusy(true);
    setNotice(null);
    try {
      const result = await operation();
      setSettings(result.settings);
      if (field === "超时" && result.saved) {
        setTimeoutValue(String(result.settings.fillAgentTimeoutSeconds));
      }
      setNotice({
        text: result.error
          ? `${field}${result.saved ? "已保存，后续刷新失败" : "未保存"}：${result.error}`
          : `${field}已保存。`,
        error: Boolean(result.error),
      });
    } catch (cause) {
      setNotice({ text: cause instanceof Error ? cause.message : String(cause), error: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsEditor
      {...props}
      title="基础设置"
      scope="basic-settings"
      busy={busy}
      dirty={timeout !== savedTimeout}
      saveLabel="保存超时"
      onDiscard={() => setTimeoutValue(savedTimeout)}
      onSave={() => void save(() => saveFillTimeout(services, timeout), "超时")}
      error={notice?.error ? notice.text : null}
      notice={notice && !notice.error ? notice.text : null}
    >
      <PageSection
        title="工作台"
        meta={<span className="ste:text-xs ste:text-muted-foreground">立即生效</span>}
      >
        <Field>
          <FieldLabel htmlFor="settings-entry-placement">入口位置</FieldLabel>
          <NativeSelect
            id="settings-entry-placement"
            value={settings.entryPlacement}
            disabled={busy}
            aria-describedby="settings-entry-placement-description"
            onChange={(event) => {
              const placement = event.target.value;
              if (!isEntryPlacement(placement)) {
                throw new Error("无效的入口位置");
              }
              void save(
                () =>
                  persistSettingsEdit(
                    services,
                    () => services.settings.setEntryPlacement(placement),
                    (current) => current.entryPlacement === placement,
                  ),
                "入口位置",
              );
            }}
          >
            <NativeSelectOption value="top">顶栏</NativeSelectOption>
            <NativeSelectOption value="wand">魔法棒</NativeSelectOption>
            <NativeSelectOption value="both">顶栏和魔法棒</NativeSelectOption>
          </NativeSelect>
          <FieldDescription id="settings-entry-placement-description">
            更改后立即保存，取消编辑不会还原入口位置。
          </FieldDescription>
        </Field>
      </PageSection>
      <PageSection title="记忆修订历史">
        <SwitchField
          label="保留记忆修订历史"
          description="更改后立即对所有对话生效。关闭后，修改或删除记录时不再保留旧内容。已有修订和空间历史版本不受影响。"
          checked={settings.retainRecordHistory}
          disabled={busy}
          onCheckedChange={(retainRecordHistory) =>
            void save(
              () =>
                persistSettingsEdit(
                  services,
                  () =>
                    services.settings.save({ ...services.settings.read(), retainRecordHistory }),
                  (current) => current.retainRecordHistory === retainRecordHistory,
                ),
              "修订历史设置",
            )
          }
        />
      </PageSection>
      <PageSection title="表格填写">
        <Field>
          <FieldLabel htmlFor="settings-fill-timeout">每批填写 Agent 超时（秒）</FieldLabel>
          <Input
            id="settings-fill-timeout"
            type="number"
            min={30}
            max={1800}
            step={1}
            required
            value={timeout}
            disabled={busy}
            onChange={(event) => {
              setNotice(null);
              setTimeoutValue(event.target.value);
            }}
            aria-describedby="settings-fill-timeout-description"
          />
          <FieldDescription id="settings-fill-timeout-description">
            30–1800 秒的整数，包含当前批次中的重试等待。
          </FieldDescription>
        </Field>
      </PageSection>
    </SettingsEditor>
  );
}
