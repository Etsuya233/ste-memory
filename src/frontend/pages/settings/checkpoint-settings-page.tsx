import { useState } from "react";
import { parseCheckpointSettings } from "../../../features/checkpoints/checkpoint-model.ts";
import { SettingsEditor, type SettingsSubpageProps } from "./connection-settings-editor.tsx";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../../primitives/field.tsx";
import { Input } from "../../primitives/input.tsx";
import { SwitchField } from "../../components/form-fields.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { ConfirmAction } from "../../components/confirmation.tsx";
import { CheckpointList, type CheckpointUiServices } from "../../components/checkpoint-list.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import { usePageScroll } from "../../components/use-page-scroll.ts";

export function CheckpointSettingsPage({
  services,
  controls,
  onBack,
  registerLeaveGuard,
  checkpoints,
}: SettingsSubpageProps & { checkpoints?: CheckpointUiServices }) {
  const scroll = usePageScroll(services, "settings-checkpoints", true);
  const [initial, setInitial] = useState(() => services.settings.read().checkpoints);
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const dirty = JSON.stringify(initial) !== JSON.stringify(draft);
  async function save() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const value = parseCheckpointSettings(draft);
      services.settings.save({ ...services.settings.read(), checkpoints: value });
      setInitial(value);
      if (checkpoints) {
        await checkpoints.service.applyRetention();
      }
      await services.onChanged();
      setNotice("设置已保存。聊天文件的保留裁剪在该聊天下一次保存时生效。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsEditor
      title="记忆回溯"
      contentProps={{ ref: scroll.ref, onScroll: scroll.onScroll }}
      scope="settings-checkpoints"
      controls={controls}
      onBack={onBack}
      registerLeaveGuard={registerLeaveGuard}
      dirty={dirty}
      busy={busy}
      onDiscard={() => setDraft(initial)}
      onSave={() => {
        if (
          (draft.chatRetention === 0 && initial.chatRetention !== 0) ||
          (draft.localRetention === 0 && initial.localRetention !== 0)
        ) {
          setConfirm(true);
        } else {
          void save();
        }
      }}
      error={error}
      notice={notice}
    >
      <PageSection title="全局回溯设置">
        <FieldGroup>
          <SwitchField
            label="自动保存回溯点"
            description="完整填表任务成功后，新增处理的不同楼层达到间隔才保存；初始化成功可保存。手动编辑不自动建点。"
            checked={draft.automatic}
            onCheckedChange={(automatic) => setDraft({ ...draft, automatic })}
          />
          <Field>
            <FieldLabel htmlFor="checkpoint-interval">保存间隔（楼层）</FieldLabel>
            <Input
              id="checkpoint-interval"
              type="number"
              min={1}
              step={1}
              required
              value={draft.floorInterval}
              onChange={(event) =>
                setDraft({ ...draft, floorInterval: Number(event.target.value) })
              }
            />
            <FieldDescription>
              重复填写同一楼层不累加；一次任务跨过多个间隔保存一份。
            </FieldDescription>
          </Field>
          <SwitchField
            label="保存修订历史"
            description="仅决定新回溯点是否包含此前记录修订。当前活动空间的修订归档、普通导出及已有回溯点保持各自内容。"
            checked={draft.includeRevisionHistory}
            onCheckedChange={(includeRevisionHistory) =>
              setDraft({ ...draft, includeRevisionHistory })
            }
          />
          <Field>
            <FieldLabel htmlFor="checkpoint-chat-retention">聊天文件最多保留</FieldLabel>
            <Input
              id="checkpoint-chat-retention"
              type="number"
              min={0}
              step={1}
              required
              value={draft.chatRetention}
              onChange={(event) =>
                setDraft({ ...draft, chatRetention: Number(event.target.value) })
              }
            />
            <FieldDescription>
              每个聊天按最旧顺序淘汰，0 清理该位置历史。随聊天文件带到其他设备。
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="checkpoint-local-retention">本机保留份数</FieldLabel>
            <Input
              id="checkpoint-local-retention"
              type="number"
              min={0}
              step={1}
              required
              value={draft.localRetention}
              onChange={(event) =>
                setDraft({ ...draft, localRetention: Number(event.target.value) })
              }
            />
            <FieldDescription>
              每个聊天在当前浏览器独立保留，0 清理本机历史；文件淘汰不删除仍在本机窗口中的点。
            </FieldDescription>
          </Field>
        </FieldGroup>
      </PageSection>
      <PageSection title="当前对话回溯点">
        <StatusNotice>
          恢复前先保留 ST
          原文。相容性按存档依赖的完整消息前缀判断，实际填表覆盖可能存在空洞；回溯不恢复聊天正文。
        </StatusNotice>
        {checkpoints ? (
          <CheckpointList services={checkpoints} manage />
        ) : (
          <StatusNotice>当前环境没有可管理的聊天回溯目录。</StatusNotice>
        )}
      </PageSection>
      <ConfirmAction
        open={confirm}
        onOpenChange={setConfirm}
        title="清理该位置的回溯历史？"
        description="设为 0 的位置会清理其历史副本。本机立即执行，聊天文件在原聊天下一次保存时执行；当前记忆继续保存。"
        confirmLabel="保存并清理"
        destructive
        onConfirm={save}
      />
    </SettingsEditor>
  );
}
