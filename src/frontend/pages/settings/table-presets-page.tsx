import { defaultIdFactory } from "../../../common/id.ts";
import { useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  Copy,
  Download,
  MoreHorizontal,
  Plus,
  Save,
  Star,
  Trash2,
} from "lucide-react";
import { Button } from "../../primitives/button.tsx";
import { Badge } from "../../primitives/badge.tsx";
import { Input } from "../../primitives/input.tsx";
import { Textarea } from "../../primitives/textarea.tsx";
import { Field, FieldDescription, FieldLabel } from "../../primitives/field.tsx";
import { NativeSelect, NativeSelectOption } from "../../primitives/native-select.tsx";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "../../primitives/item.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../primitives/dropdown-menu.tsx";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from "../../primitives/alert-dialog.tsx";
import { PageContent, PageHeader } from "../../components/page-layout.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { usePageScroll } from "../../components/use-page-scroll.ts";
import { ConfirmAction, usePageLeave } from "../../components/confirmation.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import {
  listTablePresets,
  type ResolvedTablePreset,
  type TablePresetSettings,
} from "../../../features/table-presets/preset-model.ts";
import { SYSTEM_TABLE_PRESET } from "../../../features/table-presets/system-preset.ts";
import {
  renameUserTablePreset,
  overwriteUserTablePreset,
  saveUserTablePreset,
  setDefaultTablePreset,
} from "../../../features/table-presets/table-preset-library.ts";
import {
  importTablePreset,
  parseTablePresetExport,
  serializeTablePresetExport,
} from "../../../features/table-presets/preset-transfer.ts";
import { SettingsEditor, type SettingsSubpageProps } from "./connection-settings-editor.tsx";
import { persistSettingsEdit } from "./connection-settings-model.ts";
import type { PresetContext, PresetSettingsServices } from "./preset-settings-services.ts";
import {
  TablePresetStructureEditor,
  type TablePresetStructureTarget,
} from "./table-presets-structure-editor.tsx";
import { PresetMacroSection, PresetStructureView } from "./table-presets-structure-view.tsx";
import {
  copyPresetAsUserPreset,
  createBlankTablePreset,
  deletePresetFromSettings,
  exportTablePresetFile,
  presetSavedMessage,
  setDefaultPresetInSettings,
} from "./table-preset-actions.ts";
import { PresetUpdatePage } from "./preset-update-page.tsx";

type Props = SettingsSubpageProps & { presets: PresetSettingsServices };

interface DetailState {
  readonly preset: ResolvedTablePreset;
  readonly notice: string | null;
}

export function TablePresetsPage(props: Props) {
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [capture, setCapture] = useState<PresetContext | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saved = (message: string) => {
    setNotice(message);
    setDetail(null);
    setCapture(null);
  };
  if (detail) {
    return (
      <TablePresetDetail
        {...props}
        key={detail.preset.id}
        initial={detail.preset}
        initialNotice={detail.notice}
        onBack={() => setDetail(null)}
        onSaved={saved}
        onCopied={(preset, message) => {
          setNotice(message);
          setDetail({ preset, notice: message });
        }}
      />
    );
  }
  if (capture) {
    return (
      <CaptureTablePreset
        {...props}
        context={capture}
        onBack={() => setCapture(null)}
        onSaved={saved}
      />
    );
  }
  return (
    <TablePresetList
      {...props}
      notice={notice}
      onOpen={(preset, message = null) => setDetail({ preset, notice: message })}
      onCapture={setCapture}
    />
  );
}

function TablePresetList({
  services,
  presets,
  controls,
  onBack,
  registerLeaveGuard,
  notice: initialNotice,
  onOpen,
  onCapture,
}: Props & {
  notice: string | null;
  onOpen: (preset: ResolvedTablePreset, notice?: string | null) => void;
  onCapture: (context: PresetContext) => void;
}) {
  const [settings, setSettings] = useState(() => services.settings.read().tablePresets);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState(initialNotice);
  const [deleting, setDeleting] = useState<ResolvedTablePreset | null>(null);
  const scroll = usePageScroll(services, "global-table-presets", true);
  const { confirmation } = usePageLeave({
    dirty: false,
    busy,
    scope: "table-presets-list",
    discard: () => {},
    register: registerLeaveGuard,
  });
  const rows = listTablePresets(settings, SYSTEM_TABLE_PRESET);
  async function change(
    update: (latest: TablePresetSettings) => TablePresetSettings,
    wasSaved: (saved: TablePresetSettings) => boolean,
    text: string,
  ) {
    setBusy(true);
    setError(null);
    try {
      const result = await persistSettingsEdit(
        services,
        () => {
          const latest = services.settings.read();
          services.settings.save({ ...latest, tablePresets: update(latest.tablePresets) });
        },
        (value) => wasSaved(value.tablePresets),
      );
      setSettings(result.settings.tablePresets);
      if (result.error) {
        setError(
          `${result.saved ? "预设设置已保存，后续刷新失败" : "预设设置未保存"}：${result.error}`,
        );
      } else {
        setNotice(text);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function importFile(file: File) {
    setBusy(true);
    setError(null);
    try {
      const imported = parseTablePresetExport(await file.text());
      const validated = await presets.validateTablePreset({
        ...imported,
        id: "import-validation",
        builtIn: false,
      });
      const id = defaultIdFactory("memory");
      await change(
        (latest) =>
          importTablePreset(
            latest,
            SYSTEM_TABLE_PRESET,
            {
              ...imported,
              ...parseTablePresetExport(
                serializeTablePresetExport(validated, new Date().toISOString()),
              ),
            },
            { id, now: new Date().toISOString() },
          ).settings,
        (value) => value.userPresets.some((preset) => preset.id === id),
        "表格预设已导入；默认选择和当前空间保持原有内容。",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function copyPreset(preset: ResolvedTablePreset) {
    setBusy(true);
    setError(null);
    try {
      const result = await copyPresetAsUserPreset({ services, presets, source: preset });
      setSettings(result.settings);
      const message = presetSavedMessage(
        `已创建副本「${result.preset.name}」，可以直接编辑。`,
        result.warning,
      );
      setNotice(message);
      onOpen(result.preset, message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function createBlank() {
    setBusy(true);
    setError(null);
    try {
      const result = await createBlankTablePreset({ services, presets });
      setSettings(result.settings);
      const message = presetSavedMessage(
        `已创建空白预设「${result.preset.name}」。`,
        result.warning,
      );
      setNotice(message);
      onOpen(result.preset, message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function makeDefault(preset: ResolvedTablePreset) {
    setBusy(true);
    setError(null);
    try {
      const result = await setDefaultPresetInSettings({
        services,
        presetId: preset.id,
      });
      setSettings(result.settings);
      setNotice(presetSavedMessage(`已将「${preset.name}」设为新空间默认预设。`, result.warning));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function removePreset(preset: ResolvedTablePreset) {
    setError(null);
    const result = await deletePresetFromSettings({ services, presetId: preset.id });
    setSettings(result.settings);
    setNotice(presetSavedMessage(`预设「${preset.name}」已删除。`, result.warning));
  }
  const context = presets.currentContext();
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader title="表格预设" {...controls} onBack={onBack} busy={busy} />
      <PageContent
        ref={scroll.ref}
        onScroll={scroll.onScroll}
        className="ste:flex ste:flex-col ste:gap-4 ste:*:shrink-0"
      >
        {error ? (
          <StatusNotice variant="destructive">{error}</StatusNotice>
        ) : notice ? (
          <StatusNotice>{notice}</StatusNotice>
        ) : null}
        <PageSection title="新空间默认">
          <Field>
            <FieldLabel htmlFor="default-table-preset">新空间默认预设</FieldLabel>
            <NativeSelect
              id="default-table-preset"
              className="ste:w-full"
              disabled={busy}
              value={settings.defaultPresetId}
              onChange={(event) => {
                const id = event.target.value;
                void change(
                  (latest) => setDefaultTablePreset(latest, SYSTEM_TABLE_PRESET, id),
                  (value) => value.defaultPresetId === id,
                  "默认预设已保存，只影响之后创建的新空间。",
                );
              }}
            >
              {rows.map((preset) => (
                <NativeSelectOption key={preset.id} value={preset.id}>
                  {preset.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldDescription>已有对话的表格、字段和记录保持原有内容。</FieldDescription>
          </Field>
        </PageSection>
        <PageSection
          title="表格预设"
          meta={<span className="ste:text-xs ste:text-muted-foreground">{rows.length} 个</span>}
          bodyClassName="ste:p-0"
        >
          <div className="ste:flex ste:flex-col ste:gap-2 ste:border-b ste:border-border ste:p-3 ste:sm:flex-row ste:sm:flex-wrap ste:sm:justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ste:w-full ste:sm:w-auto"
              disabled={busy}
              data-action="create-blank-table-preset"
              onClick={() => void createBlank()}
            >
              <Plus />
              新建空白预设
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ste:w-full ste:sm:w-auto"
              disabled={busy || !context}
              onClick={() => onCapture(context!)}
            >
              <Save />
              将当前表结构另存为预设
            </Button>
          </div>
          <ItemGroup className="ste:gap-0 ste:divide-y ste:divide-border">
            {rows.map((preset) => {
              const isDefault = settings.defaultPresetId === preset.id;
              const fieldCount = preset.tables.reduce((sum, table) => sum + table.fields.length, 0);
              return (
                <div role="listitem" key={preset.id}>
                  <Item className="ste:gap-0 ste:rounded-none ste:border-0 ste:p-0 ste:hover:bg-muted/60">
                    <button
                      type="button"
                      disabled={busy}
                      className="ste:flex ste:min-w-0 ste:flex-1 ste:appearance-none ste:items-center ste:gap-3 ste:border-0 ste:bg-transparent ste:px-4 ste:py-2.5 ste:text-left ste:text-foreground ste:outline-none ste:focus-visible:bg-muted/50 ste:focus-visible:ring-3 ste:focus-visible:ring-ring/30 ste:focus-visible:ring-inset ste:disabled:pointer-events-none ste:disabled:opacity-60"
                      data-action="open-table-preset"
                      onClick={() => onOpen(preset)}
                    >
                      <ItemContent>
                        <ItemTitle>{preset.name}</ItemTitle>
                        <ItemDescription className="ste:flex ste:flex-wrap ste:items-center ste:gap-1.5 ste:line-clamp-none">
                          {preset.builtIn ? <Badge variant="secondary">内置</Badge> : null}
                          {isDefault ? <Badge>默认</Badge> : null}
                          <span className="ste:line-clamp-1 ste:min-w-0">
                            {preset.tables.length} 张表 · {fieldCount} 个字段
                            {preset.description ? ` · ${preset.description}` : ""}
                          </span>
                        </ItemDescription>
                      </ItemContent>
                      <ChevronRight className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
                    </button>
                    <ItemActions className="ste:px-2">
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={<Button type="button" variant="ghost" size="icon-sm" />}
                          disabled={busy}
                          aria-label={`预设操作：${preset.name}`}
                          data-action="table-preset-menu"
                        >
                          <MoreHorizontal />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="ste:w-56 ste:max-w-[calc(100vw-2rem)]"
                        >
                          <DropdownMenuItem
                            data-action="copy-table-preset"
                            onClick={() => void copyPreset(preset)}
                          >
                            <Copy />
                            {preset.builtIn ? "复制并编辑" : "创建副本"}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-action="export-table-preset"
                            onClick={() => exportTablePresetFile(preset)}
                          >
                            <Download />
                            导出预设
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-action="default-table-preset"
                            disabled={isDefault}
                            onClick={() => void makeDefault(preset)}
                          >
                            <Star />
                            设为新空间默认
                          </DropdownMenuItem>
                          {!preset.builtIn ? (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                data-action="delete-table-preset"
                                onClick={() => setDeleting(preset)}
                              >
                                <Trash2 />
                                删除预设
                              </DropdownMenuItem>
                            </>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </ItemActions>
                  </Item>
                </div>
              );
            })}
          </ItemGroup>
          {!context ? (
            <p className="ste:border-t ste:border-border ste:px-4 ste:py-2 ste:text-xs ste:break-words ste:text-muted-foreground">
              打开已绑定记忆空间的对话后，可以另存结构或应用预设。
            </p>
          ) : null}
        </PageSection>
        <PageSection title="导入">
          <Field>
            <FieldLabel htmlFor="import-table-preset">导入表格预设 JSON</FieldLabel>
            <Input
              id="import-table-preset"
              type="file"
              accept=".json,application/json"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) {
                  void importFile(file);
                }
              }}
            />
          </Field>
        </PageSection>
      </PageContent>
      {confirmation}
      <ConfirmAction
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(null);
          }
        }}
        title={`删除预设「${deleting?.name ?? ""}」？`}
        description="已有空间保持原有内容；删除默认用户预设后，新空间改用系统默认。"
        confirmLabel="删除预设"
        destructive
        onConfirm={async () => {
          if (deleting) {
            await removePreset(deleting);
          }
        }}
      />
    </div>
  );
}

function CaptureTablePreset({
  services,
  presets,
  controls,
  onBack,
  registerLeaveGuard,
  context,
  onSaved,
}: Props & { context: PresetContext; onSaved: (message: string) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      const structure = await presets.readCurrentStructure(context);
      const id = defaultIdFactory("memory");
      const validated = await presets.validateTablePreset({
        ...structure,
        id,
        name,
        description,
        builtIn: false,
      });
      const result = await persistSettingsEdit(
        services,
        () => {
          const latest = services.settings.read();
          const next = saveUserTablePreset(latest.tablePresets, {
            id,
            name,
            description,
            structure: validated,
            now: new Date().toISOString(),
          });
          services.settings.save({ ...latest, tablePresets: next.settings });
        },
        (value) => value.tablePresets.userPresets.some((preset) => preset.id === id),
      );
      if (result.saved) {
        onSaved(
          result.error
            ? `预设已保存，后续刷新失败：${result.error}`
            : `已将「${context.title}」的表结构另存为预设。`,
        );
      } else {
        setError(result.error ?? "预设未保存");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsEditor
      title="另存当前表结构"
      scope="capture-table-preset"
      controls={controls}
      onBack={onBack}
      registerLeaveGuard={registerLeaveGuard}
      dirty={Boolean(name || description)}
      busy={busy}
      onDiscard={() => {
        setName("");
        setDescription("");
      }}
      onSave={() => void save()}
      error={error}
    >
      <PageSection
        title="预设内容"
        meta={
          <span className="ste:text-xs ste:break-words ste:text-muted-foreground">
            来源：{context.title}
          </span>
        }
      >
        <div className="ste:flex ste:flex-col ste:gap-4">
          <Field>
            <FieldLabel htmlFor="capture-preset-name">预设名称</FieldLabel>
            <Input
              id="capture-preset-name"
              required
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <FieldDescription>
              保存表结构、填写规则、向量分组和宏，不包含记忆记录、索引或连接密钥。
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="capture-preset-description">预设说明</FieldLabel>
            <Textarea
              id="capture-preset-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
        </div>
      </PageSection>
    </SettingsEditor>
  );
}

function TablePresetDetail({
  services,
  presets,
  controls,
  onBack,
  registerLeaveGuard,
  initial,
  initialNotice,
  onSaved,
  onCopied,
}: Props & {
  initial: ResolvedTablePreset;
  initialNotice: string | null;
  onSaved: (message: string) => void;
  onCopied: (preset: ResolvedTablePreset, message: string) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [baseline, setBaseline] = useState(initial);
  const [notice, setNotice] = useState<string | null>(initialNotice);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [applying, setApplying] = useState<{
    context: PresetContext;
    preset: ResolvedTablePreset;
  } | null>(null);
  const [updateTarget, setUpdateTarget] = useState<PresetContext | null>(null);
  const [structureTarget, setStructureTarget] = useState<TablePresetStructureTarget | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [expandedTables, setExpandedTables] = useState<ReadonlySet<string>>(
    () => new Set(initial.tables.length === 1 ? [initial.tables[0]!.key] : []),
  );
  const [expandedFields, setExpandedFields] = useState<ReadonlySet<string>>(() => new Set());
  const cancel = useRef<HTMLButtonElement>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline);
  const context = presets.currentContext();
  const scroll = usePageScroll(
    presets,
    `table-preset-detail:${initial.id}`,
    !structureTarget && !updateTarget,
  );
  useEffect(() => {
    setApplying(null);
    setApplyError(null);
  }, [context?.chatIdentity, context?.spaceId]);
  function toggleTable(key: string) {
    setExpandedTables((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }
  function toggleField(tableKey: string, fieldKey: string) {
    const key = `${tableKey}:${fieldKey}`;
    setExpandedFields((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }
  async function save() {
    setBusy(true);
    setError(null);
    try {
      const validated = await presets.validateTablePreset(draft);
      const result = await persistSettingsEdit(
        services,
        () => {
          const latest = services.settings.read();
          let next = renameUserTablePreset(latest.tablePresets, draft.id, {
            name: validated.name,
            description: validated.description,
            now: new Date().toISOString(),
          });
          next = overwriteUserTablePreset(next, draft.id, {
            structure: validated,
            now: new Date().toISOString(),
          });
          services.settings.save({ ...latest, tablePresets: next });
        },
        (value) => {
          const saved = value.tablePresets.userPresets.find((preset) => preset.id === draft.id);
          return (
            saved !== undefined &&
            serializeTablePresetExport({ ...saved, builtIn: false }, "") ===
              serializeTablePresetExport(
                {
                  ...validated,
                  name: validated.name.trim(),
                  description: validated.description.trim(),
                },
                "",
              )
          );
        },
      );
      if (result.saved) {
        const saved = result.settings.tablePresets.userPresets.find(
          (preset) => preset.id === draft.id,
        )!;
        const next = { ...saved, builtIn: false };
        setDraft(next);
        setBaseline(next);
        setNotice(
          result.error
            ? `预设已保存，后续刷新失败：${result.error}`
            : "预设已保存，不影响已有空间。",
        );
      } else {
        setError(result.error ?? "预设未保存");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    setBusy(true);
    setError(null);
    try {
      const result = await copyPresetAsUserPreset({ services, presets, source: draft });
      onCopied(
        result.preset,
        presetSavedMessage(`已创建副本「${result.preset.name}」，可以直接编辑。`, result.warning),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    try {
      const result = await deletePresetFromSettings({ services, presetId: draft.id });
      onSaved(presetSavedMessage("预设已删除，已有空间保持原有内容。", result.warning));
    } finally {
      setBusy(false);
    }
  }
  function exportFile() {
    exportTablePresetFile(draft);
  }
  async function apply(withBackup: boolean) {
    const target = applying;
    if (!target || busy) {
      return;
    }
    setBusy(true);
    setApplyError(null);
    try {
      if (withBackup && !(await presets.backupCurrentSpace(target.context))) {
        setApplyError("备份已取消，未应用预设。");
        return;
      }
      const outcome = await presets.applyTablePreset(target.context, target.preset);
      setApplying(null);
      setNotice(
        outcome.kind === "applied"
          ? `已按「${target.preset.name}」重建「${target.context.title}」。`
          : `空间已重建，同步未完成：${outcome.message}`,
      );
    } catch (cause) {
      setApplyError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  if (updateTarget) {
    return (
      <PresetUpdatePage
        services={services}
        presets={presets}
        controls={controls}
        registerLeaveGuard={registerLeaveGuard}
        target={updateTarget}
        preset={structuredClone(baseline)}
        onBack={() => setUpdateTarget(null)}
      />
    );
  }
  if (structureTarget) {
    return (
      <TablePresetStructureEditor
        key={JSON.stringify(structureTarget)}
        services={services}
        controls={controls}
        onBack={() => setStructureTarget(null)}
        registerLeaveGuard={registerLeaveGuard}
        value={draft}
        dirty={dirty}
        onChange={setDraft}
        onDiscard={() => setDraft(baseline)}
        initialTarget={structureTarget}
        returnAfterComplete={structureTarget.kind !== "manage"}
      />
    );
  }
  return (
    <SettingsEditor
      title={draft.builtIn ? "内置表格预设" : "编辑表格预设"}
      subtitle={draft.builtIn ? "内置预设 · 只读 · 复制后可编辑" : "全局设置"}
      scope={`settings-table-preset:${draft.id}`}
      controls={controls}
      onBack={onBack}
      registerLeaveGuard={registerLeaveGuard}
      dirty={dirty}
      busy={busy}
      onDiscard={() => setDraft(baseline)}
      onSave={() => void save()}
      error={error}
      notice={notice}
      showSaveActions={!draft.builtIn}
      contentProps={{ ref: scroll.ref, onScroll: scroll.onScroll }}
    >
      <PageSection
        title="基本信息"
        action={
          <div className="ste:flex ste:flex-wrap ste:items-center ste:justify-end ste:gap-2">
            <Button
              type="button"
              size="sm"
              variant={draft.builtIn ? "default" : "outline"}
              disabled={busy}
              data-action="copy-table-preset"
              onClick={() => void copy()}
            >
              <Copy />
              {draft.builtIn ? "复制并编辑" : "创建副本"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-action="export-table-preset"
              onClick={exportFile}
            >
              <Download />
              {draft.builtIn ? "导出预设" : "导出草稿"}
            </Button>
          </div>
        }
      >
        {draft.builtIn ? (
          <PresetReadOnlyInfo preset={draft} />
        ) : (
          <div className="ste:flex ste:flex-col ste:gap-4">
            <Field>
              <FieldLabel htmlFor="table-preset-name">预设名称</FieldLabel>
              <Input
                id="table-preset-name"
                required
                maxLength={120}
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="table-preset-description">预设说明</FieldLabel>
              <Textarea
                id="table-preset-description"
                className="ste:max-h-40 ste:overflow-auto"
                value={draft.description}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="table-preset-prompt">跨表填写规则</FieldLabel>
              <Textarea
                id="table-preset-prompt"
                className="ste:max-h-80 ste:overflow-auto"
                value={draft.prompt ?? ""}
                onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
              />
            </Field>
          </div>
        )}
      </PageSection>
      <PresetStructureView
        preset={draft}
        query={query}
        onQueryChange={setQuery}
        expandedTables={expandedTables}
        onToggleTable={toggleTable}
        expandedFields={expandedFields}
        onToggleField={toggleField}
        onEditTable={
          draft.builtIn ? undefined : (tableKey) => setStructureTarget({ kind: "table", tableKey })
        }
        onEditField={
          draft.builtIn
            ? undefined
            : (tableKey, fieldKey) => setStructureTarget({ kind: "field", tableKey, fieldKey })
        }
        onAddField={
          draft.builtIn
            ? undefined
            : (tableKey) => setStructureTarget({ kind: "new-field", tableKey })
        }
        onEditDisplay={
          draft.builtIn
            ? undefined
            : (tableKey) => setStructureTarget({ kind: "display", tableKey })
        }
        onEditVector={
          draft.builtIn ? undefined : (tableKey) => setStructureTarget({ kind: "vector", tableKey })
        }
        onManageStructure={draft.builtIn ? undefined : () => setStructureTarget({ kind: "manage" })}
      />
      <PresetMacroSection macros={draft.macros ?? []} />
      <PageSection
        title="应用到空间"
        action={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={dirty || !context}
            data-action="open-preset-update"
            onClick={() => setUpdateTarget(context!)}
          >
            比较并增量更新当前空间
          </Button>
        }
      >
        <div className="ste:flex ste:flex-col ste:gap-2">
          <Button
            type="button"
            variant="destructive"
            disabled={!context || dirty}
            onClick={() => {
              setApplyError(null);
              setApplying({ context: context!, preset: structuredClone(draft) });
            }}
          >
            应用到当前空间
          </Button>
          {!context ? (
            <p className="ste:text-xs ste:text-muted-foreground">
              打开已绑定记忆空间的对话后，可以比较或应用预设。
            </p>
          ) : null}
          {dirty ? (
            <p className="ste:text-xs ste:text-muted-foreground">
              先保存预设修改，再应用到当前空间。
            </p>
          ) : null}
        </div>
      </PageSection>
      {!draft.builtIn ? (
        <Button type="button" variant="destructive" onClick={() => setDeleting(true)}>
          <Trash2 />
          删除预设
        </Button>
      ) : null}
      <ConfirmAction
        open={deleting}
        onOpenChange={setDeleting}
        title={`删除预设「${draft.name}」？`}
        description="已有空间保持原有内容；删除默认用户预设后，新空间改用系统默认。"
        confirmLabel="删除预设"
        destructive
        onConfirm={remove}
      />
      <AlertDialog
        open={applying !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setApplying(null);
          }
        }}
      >
        <AlertDialogContent initialFocus={cancel}>
          <AlertDialogHeader>
            <AlertDialogTitle>应用表格预设并清空空间？</AlertDialogTitle>
            <AlertDialogDescription>
              将用「{applying?.preset.name}」重建「{applying?.context.title}
              」。当前表格、字段、全部记录、历史、证据与进度将被清除，对话文件镜像也会更新。建议先保存完整备份。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {applyError ? <StatusNotice variant="destructive">{applyError}</StatusNotice> : null}
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancel} disabled={busy}>
              取消
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => void apply(false)}
            >
              直接清空并应用
            </Button>
            <Button type="button" disabled={busy} onClick={() => void apply(true)}>
              {busy ? "正在处理…" : "备份并应用"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsEditor>
  );
}

function PresetReadOnlyInfo({ preset }: { preset: ResolvedTablePreset }) {
  return (
    <div className="ste:flex ste:flex-col ste:gap-3">
      <div>
        <p className="ste:text-xs ste:text-muted-foreground">预设名称</p>
        <p className="ste:text-sm ste:font-medium">{preset.name}</p>
      </div>
      <div>
        <p className="ste:text-xs ste:text-muted-foreground">预设说明</p>
        <p className="ste:whitespace-pre-wrap ste:break-words ste:text-sm">
          {preset.description || "未填写"}
        </p>
      </div>
      <div className="ste:min-w-0">
        <p className="ste:text-xs ste:text-muted-foreground">跨表填写规则</p>
        {preset.prompt ? (
          <details className="ste:mt-1 ste:rounded-xl ste:border ste:border-border ste:px-3 ste:py-2">
            <summary className="ste:cursor-pointer ste:text-xs ste:font-medium ste:text-muted-foreground">
              共 {preset.prompt.length} 字符，点击展开
            </summary>
            <pre className="ste:mt-2 ste:max-h-80 ste:overflow-auto ste:whitespace-pre-wrap ste:break-words ste:text-sm">
              {preset.prompt}
            </pre>
          </details>
        ) : (
          <p className="ste:text-sm ste:text-muted-foreground">未填写</p>
        )}
      </div>
    </div>
  );
}
