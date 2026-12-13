import { useContext, useState } from "react";
import { Check, MoreHorizontal, RotateCcw, Plus } from "lucide-react";
import { defaultIdFactory } from "../../../common/id.ts";
import {
  adjustmentLimits,
  builtinNames,
  type ThemeChoice,
  type Theme,
} from "../../../features/settings/appearance.ts";
import { AppearanceContext } from "../../appearance/context.ts";
import {
  currentTheme,
  displayForeground,
  readableText,
  themeVariables,
} from "../../appearance/theme.ts";
import { ConfirmAction } from "../../components/confirmation.tsx";
import { PageContent, PageHeader, PageFooter } from "../../components/page-layout.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { StatusNotice } from "../../components/page-state.tsx";
import { Button } from "../../primitives/button.tsx";
import { Slider } from "../../primitives/slider.tsx";
import { Input } from "../../primitives/input.tsx";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../../primitives/dropdown-menu.tsx";
import type { SettingsSubpageProps } from "./connection-settings-editor.tsx";

const colors = [
  ["accent", "主题色"],
  ["background", "背景色"],
  ["foreground", "前景色"],
] as const;

const actions = {
  create: "保存为主题",
  rename: "重命名",
  update: "更新为当前外观",
  remove: "删除主题",
};
type Edit = { kind: "create" } | { kind: "rename" | "update" | "remove"; choice: ThemeChoice };

function Miniature({ theme }: { theme: Theme }) {
  const foreground = displayForeground(theme);
  return (
    <span
      aria-hidden="true"
      className="stm-sample"
      style={{
        ...themeVariables(theme),
        ["--sample-thumb" as string]: readableText(theme.accent),
        color: foreground,
        backgroundColor: theme.background,
        borderRadius: Math.min(theme.radius, 10),
        borderColor: theme.border ?? foreground + "26",
      }}
    >
      <span
        className="stm-sample-pane"
        style={{
          backgroundColor: "var(--stm-panel)",
          borderRadius: Math.min(theme.radius * 0.6, 9),
        }}
      >
        <span className="stm-sample-line">
          <span />
          <i style={{ backgroundColor: theme.accent }} />
        </span>
        <span
          className="stm-sample-input"
          style={{
            borderRadius: theme.radius * 0.45,
            backgroundColor: theme.field ?? foreground + "17",
          }}
        />
        <span className="stm-sample-actions">
          <i style={{ borderRadius: theme.radius * 0.45 }} />
          <i style={{ borderRadius: theme.radius * 0.45, backgroundColor: theme.accent }} />
        </span>
      </span>
    </span>
  );
}

export function AppearancePage({ controls, onBack }: SettingsSubpageProps) {
  const controller = useContext(AppearanceContext);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [name, setName] = useState("");
  if (!controller) {
    return null;
  }
  const { state, choices, theme, apply } = controller;
  const { saved, active, changes } = state;
  const custom = Object.keys(changes).length > 0;
  const suggestedText = displayForeground(theme);
  function changeColor(key: (typeof colors)[number][0], value: string) {
    const next = { ...changes, [key]: value };
    // Editing text in a temporary light/dark preview keeps its visible background.
    if (key === "foreground" && theme.background !== currentTheme(state, choices).background) {
      next.background = theme.background;
    }
    apply({ ...state, changes: next }, key !== "accent");
  }
  function openEditor(next: Edit) {
    setName(next.kind === "rename" ? next.choice.name : "");
    setEdit(next);
  }
  function choose(id: string) {
    apply({ ...state, active: id, changes: {} }, true);
  }
  function confirm() {
    if (!edit) {
      return;
    }
    const value = name.trim();
    if (edit.kind === "create" || edit.kind === "rename") {
      if (!value) {
        throw new Error("请输入主题名称");
      }
      const current = edit.kind === "rename" ? edit.choice.id : null;
      if (choices.some((c) => c.id !== current && c.name === value)) {
        throw new Error("主题名称已存在");
      }
    }
    let next = { ...state };
    if (edit.kind === "create") {
      const id = defaultIdFactory("theme");
      next = { active: id, changes: {}, saved: [...saved, { id, name: value, theme }] };
    } else {
      const id = edit.choice.id;
      if (edit.kind === "remove") {
        next.saved = saved.filter((c) => c.id !== id);
        if (active === id) {
          next.active = "default";
          next.changes = {};
        }
      } else {
        next.saved = saved.map((c) =>
          c.id !== id ? c : edit.kind === "rename" ? { ...c, name: value } : { ...c, theme },
        );
        if (edit.kind === "update") {
          next.active = id;
          next.changes = {};
        }
      }
    }
    if (
      !apply(next, edit.kind !== "rename" && (edit.kind !== "remove" || edit.choice.id === active))
    ) {
      throw new Error("未能保存外观，请重试");
    }
  }
  function grid(items: ThemeChoice[], personal = false) {
    return (
      <div className="ste:grid ste:grid-cols-2 ste:gap-3 ste:@min-[480px]:grid-cols-3">
        {items.map((c) => {
          const selected = active === c.id;
          return (
            <div key={c.id} className="ste:relative ste:min-w-0">
              <button
                type="button"
                data-theme-choice={c.id}
                className="stm-theme-option"
                aria-label={c.name}
                aria-pressed={selected}
                onClick={() => choose(c.id)}
              >
                <Miniature theme={selected ? theme : c.theme} />
                <span
                  className="ste:flex ste:min-h-6 ste:items-center ste:gap-1.5 ste:text-sm"
                  style={{ paddingRight: personal ? 26 : 0 }}
                >
                  {selected && <Check className="ste:size-4 ste:shrink-0" aria-hidden />}
                  <span className="ste:truncate">{c.name}</span>
                </span>
              </button>
              {personal && (
                <div className="ste:absolute ste:right-1 ste:bottom-1">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={<Button variant="ghost" size="icon-sm" />}
                      aria-label={c.name + " 的操作"}
                    >
                      <MoreHorizontal />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {(["update", "rename", "remove"] as const).map((kind) => (
                        <DropdownMenuItem
                          key={kind}
                          variant={kind === "remove" ? "destructive" : "default"}
                          onClick={() => openEditor({ kind, choice: c })}
                        >
                          {actions[kind]}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }
  const naming = edit?.kind === "create" || edit?.kind === "rename";
  return (
    <div className="ste:flex ste:h-full ste:min-h-0 ste:flex-col">
      <PageHeader title="外观" subtitle={controller.name} {...controls} onBack={onBack} />
      <PageContent className="ste:@container">
        <div className="ste:mx-auto ste:flex ste:max-w-3xl ste:flex-col ste:gap-4">
          {controller.error && (
            <StatusNotice variant="destructive">{controller.error}</StatusNotice>
          )}
          <PageSection title="内置主题">
            {grid(choices.slice(0, Object.keys(builtinNames).length))}
            {active === "st" && !controller.hostAvailable && (
              <p role="status" className="ste:mt-2 ste:text-xs ste:text-muted-foreground">
                未读取到 ST 配色，暂用默认主题。
              </p>
            )}
          </PageSection>
          {!!saved.length && <PageSection title="我的主题">{grid(saved, true)}</PageSection>}
          <PageSection
            title="外观调整"
            action={
              custom ? (
                <Button variant="ghost" size="sm" onClick={() => choose(active)}>
                  还原调整
                </Button>
              ) : null
            }
            bodyClassName="ste:py-1 ste:px-4"
          >
            {colors.map(([key, label]) => (
              <label
                key={key}
                className="ste:flex ste:min-h-11 ste:items-center ste:justify-between ste:gap-3 ste:text-sm ste:font-medium"
              >
                {label}
                <span className="ste:flex ste:items-center ste:gap-2 ste:text-xs ste:font-normal ste:text-muted-foreground">
                  <span aria-hidden="true">{theme[key].toUpperCase()}</span>
                  <input
                    aria-label={label}
                    className="stm-color"
                    type="color"
                    value={theme[key]}
                    onChange={(event) => changeColor(key, event.currentTarget.value)}
                  />
                </span>
              </label>
            ))}
            {suggestedText !== theme.foreground && (
              <div
                role="status"
                className="ste:flex ste:items-center ste:justify-between ste:gap-2 ste:text-xs"
              >
                对比度低，暂用{suggestedText === "#ffffff" ? "白色" : "黑色"}文字
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => changeColor("foreground", suggestedText)}
                >
                  自动调整
                </Button>
              </div>
            )}
            {(["radius", "opacity", "blur"] as const).map((key) => {
              const [min, max] = adjustmentLimits[key];
              const label = { radius: "圆角", opacity: "不透明度", blur: "背景模糊" }[key];
              const value = theme[key] + (key === "opacity" ? "%" : " px");
              return (
                <div
                  key={key}
                  className="ste:grid ste:min-h-11 ste:grid-cols-[4.25rem_1fr_3rem] ste:items-center ste:gap-3 ste:text-sm ste:font-medium"
                >
                  <span>{label}</span>
                  <Slider
                    aria-label={label}
                    aria-valuetext={value}
                    min={min}
                    max={max}
                    value={theme[key]}
                    onValueChange={(next) =>
                      apply({ ...state, changes: { ...changes, [key]: next } })
                    }
                  />
                  <span
                    aria-hidden
                    className="ste:text-right ste:text-xs ste:font-normal ste:text-muted-foreground ste:tabular-nums"
                  >
                    {value}
                  </span>
                </div>
              );
            })}
          </PageSection>
        </div>
      </PageContent>
      <PageFooter>
        <Button variant="ghost" size="sm" onClick={() => choose("default")}>
          <RotateCcw />
          恢复默认
        </Button>
        <Button onClick={() => openEditor({ kind: "create" })}>
          <Plus />
          保存为主题
        </Button>
      </PageFooter>
      <ConfirmAction
        open={!!edit}
        onOpenChange={(v) => {
          if (!v) {
            setEdit(null);
          }
        }}
        title={edit ? actions[edit.kind] : ""}
        destructive={edit?.kind === "remove"}
        confirmLabel={edit?.kind === "remove" ? "删除" : edit?.kind === "update" ? "更新" : "保存"}
        description={
          naming ? (
            <Input
              aria-label="主题名称"
              placeholder="主题名称"
              maxLength={40}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          ) : edit?.kind === "remove" ? (
            "删除「" +
            edit.choice.name +
            "」？" +
            (active === edit.choice.id ? "将切换到默认主题。" : "")
          ) : edit?.kind === "update" ? (
            "用当前配色和参数覆盖「" + edit.choice.name + "」？"
          ) : null
        }
        onConfirm={confirm}
      />
    </div>
  );
}
