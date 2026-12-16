import { useContext, useState } from "react";
import { Download, Undo2 } from "lucide-react";
import {
  parseSettingsFile,
  serializeSettings,
} from "../../../features/settings/settings-transfer.ts";
import { downloadTextFile } from "../../../infrastructure/browser/download.ts";
import { AppearanceContext } from "../../appearance/context.ts";
import {
  ConfirmAction,
  usePageLeave,
  type RegisterLeaveGuard,
} from "../../components/confirmation.tsx";
import { JsonFilePicker } from "../../components/json-file-picker.tsx";
import { PageHeader, PageContent, type PageControls } from "../../components/page-layout.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import { Button } from "../../primitives/button.tsx";
import type { SettingsServices } from "./settings-actions.ts";

const backupKey = "steMemory.settingsImportBackup.v1";
type Preview = ReturnType<typeof parseSettingsFile>;
function lastBackup() {
  try {
    const text = sessionStorage.getItem(backupKey);
    return text ? parseSettingsFile(text).exportedAt : null;
  } catch {
    return null;
  }
}

export function SettingsTransferPage({
  services,
  controls,
  registerLeaveGuard,
  onBack,
}: {
  services: SettingsServices;
  controls: PageControls;
  registerLeaveGuard?: RegisterLeaveGuard;
  onBack: () => void;
}) {
  const { settings, version } = services;
  const appearance = useContext(AppearanceContext);
  const [backup, setBackup] = useState(lastBackup);
  const [preview, setPreview] = useState<Preview & { undo?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const { requestLeave, confirmation } = usePageLeave({
    dirty: false,
    busy,
    scope: "settings-transfer",
    discard: () => setPreview(undefined),
    register: registerLeaveGuard,
  });
  function failed(error: unknown) {
    setNotice({ error: true, text: error instanceof Error ? error.message : String(error) });
  }
  function download() {
    setNotice(undefined);
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      downloadTextFile(
        serializeSettings(settings.read(), version),
        `ste-memory-config-${stamp}.json`,
      );
    } catch (error) {
      failed(error);
    }
  }
  async function choose(file: File) {
    setNotice(undefined);
    setBusy(true);
    try {
      setPreview(parseSettingsFile(await file.text()));
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  }
  async function apply(next: Preview, undo: boolean) {
    setBusy(true);
    setNotice(undefined);
    try {
      if (!undo) {
        try {
          sessionStorage.setItem(backupKey, serializeSettings(settings.read(), version));
        } catch {
          throw new Error("无法备份当前配置，请检查浏览器会话存储。配置未覆盖。");
        }
      }
      const result = await settings.applySettings(next.settings);
      let error = result.refreshFailed;
      try {
        if (undo) {
          sessionStorage.removeItem(backupKey);
        }
        appearance?.reload();
        await services.onChanged();
      } catch {
        error = true;
      }
      const message = undo ? "已恢复导入前的配置" : "已导入全部配置";
      setNotice({
        error,
        text: error ? message + "，但刷新未完成，请重新加载页面。" : message + "。",
      });
    } finally {
      setBusy(false);
      setBackup(lastBackup());
    }
  }
  const undo = preview?.undo === true;
  const current = settings.read();
  const next = preview?.settings;
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader
        title="配置导入与导出"
        {...controls}
        busy={busy}
        onBack={() => requestLeave(onBack)}
      />
      <PageContent className="ste:space-y-4">
        {notice && (
          <StatusNotice variant={notice.error ? "destructive" : "default"}>
            {notice.text}
          </StatusNotice>
        )}
        <PageSection title="导出全局配置" bodyClassName="ste:space-y-3">
          <p className="ste:text-sm">文件包含明文 API Key 和自定义请求头，请妥善保管。</p>
          <Button className="ste:w-full" disabled={busy} onClick={download}>
            <Download />
            导出全部配置
          </Button>
        </PageSection>
        <PageSection title="导入全局配置" bodyClassName="ste:space-y-3">
          <p className="ste:text-sm">
            导入会覆盖所有全局设置、连接、预设和规则。对话记忆和对话级设置保持不变。请只导入可信文件。
          </p>
          <JsonFilePicker
            id="settings-import-file"
            label="选择配置文件"
            disabled={busy}
            onFile={choose}
          />
        </PageSection>
        {backup && (
          <PageSection title="导入前的备份" bodyClassName="ste:space-y-3">
            <p className="ste:text-sm">
              {new Date(backup).toLocaleString()} · 仅保留在当前标签页，下一次导入会替换此备份。
            </p>
            <div className="ste:flex ste:flex-wrap ste:gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  try {
                    const text = sessionStorage.getItem(backupKey);
                    const saved = text && parseSettingsFile(text);
                    if (!saved || saved.exportedAt !== backup) {
                      throw new Error("备份已失效。");
                    }
                    setPreview({ ...saved, undo: true });
                  } catch (error) {
                    failed(error);
                  }
                }}
              >
                <Undo2 />
                撤销上一次导入
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  try {
                    sessionStorage.removeItem(backupKey);
                    setBackup(null);
                    setNotice(undefined);
                  } catch (error) {
                    failed(error);
                  }
                }}
              >
                清除备份
              </Button>
            </div>
          </PageSection>
        )}
      </PageContent>
      <ConfirmAction
        open={!!preview}
        onOpenChange={(open) => {
          if (!open) {
            setPreview(undefined);
          }
        }}
        title={undo ? "恢复导入前的配置？" : "覆盖全部全局配置？"}
        description={
          next && (
            <span className="ste:grid ste:gap-1">
              <span>
                {undo ? "导入后的设置修改也会丢失。" : "现有连接及密钥将被替换。"}以下为当前数量 →
                变更后数量。
              </span>
              <span>
                Agent 连接 {current.agentConnections.length} → {next.agentConnections.length}
              </span>
              <span>
                提示词预设 {current.agentPresets.presets.length} →{" "}
                {next.agentPresets.presets.length}
              </span>
              <span>
                表格预设 {current.tablePresets.userPresets.length} →{" "}
                {next.tablePresets.userPresets.length}
              </span>
              <span>
                清洗规则 {current.cleaningRules.length} → {next.cleaningRules.length}
              </span>
              <span>
                全局宏 {current.macros.length} → {next.macros.length}
              </span>
              {preview?.resetsCleaning && (
                <strong>此文件的清洗规则版本不兼容，导入后清洗规则将清空。</strong>
              )}
            </span>
          )
        }
        destructive
        confirmLabel={undo ? "确认恢复" : "确认导入"}
        onConfirm={() => apply(preview!, undo)}
      />
      {confirmation}
    </div>
  );
}
