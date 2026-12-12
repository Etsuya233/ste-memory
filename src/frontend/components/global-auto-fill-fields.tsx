import { useRef, useState, type ReactNode } from "react";
import type { AutoFillSettings } from "../../features/fill-tasks/auto-fill-settings.ts";
import { numericFields, type NumericKey } from "./auto-fill-numeric-fields.ts";
import { SwitchField } from "./form-fields.tsx";
import { PageSection } from "./page-section.tsx";
import { Tabs, TabsList, TabsTrigger } from "../primitives/tabs.tsx";
import { Field, FieldLabel } from "../primitives/field.tsx";
import { Input } from "../primitives/input.tsx";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "../primitives/collapsible.tsx";
import { ChevronDown } from "lucide-react";

function AutoFillOptions({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        // Keep a field that fails native validation visible and focusable.
        if (!next) {
          const invalid = panel.current?.querySelector<HTMLInputElement>("input:invalid");
          if (invalid) {
            invalid.reportValidity();
            return;
          }
        }
        setOpen(next);
      }}
    >
      <CollapsibleTrigger
        type="button"
        className="ste:flex ste:w-full ste:min-h-12 ste:items-center ste:gap-2 ste:px-4 ste:py-2 ste:text-left ste:text-sm ste:font-medium ste:hover:bg-muted/60 ste:focus-visible:ring-2 ste:focus-visible:ring-inset ste:focus-visible:ring-ring"
      >
        <span className="ste:shrink-0">{title}</span>
        {!open && (
          <span className="ste:ml-auto ste:text-right ste:text-xs ste:font-normal ste:text-muted-foreground">
            {summary}
          </span>
        )}
        <ChevronDown
          className={
            "ste:size-4 ste:shrink-0 ste:text-muted-foreground " +
            (open ? "ste:ml-auto ste:rotate-180" : "")
          }
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent ref={panel} className="ste:px-4 ste:pb-3">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function GlobalAutoFillFields({
  idPrefix,
  draft,
  onChange,
  busy,
}: {
  draft: AutoFillSettings;
  onChange: (draft: AutoFillSettings) => void;
  busy?: boolean;
  idPrefix: string;
}) {
  const [editing, setEditing] = useState<NumericKey | null>(null);
  const valid = (key: NumericKey) =>
    Number.isInteger(draft[key]) && draft[key] >= numericFields[key].min;
  const numberRow = (key: NumericKey) => {
    const { short, unit, label, min } = numericFields[key];
    const id = idPrefix + "-" + key;
    return (
      <Field orientation="horizontal" className="ste:min-h-12 ste:gap-2">
        <FieldLabel htmlFor={id}>{short}</FieldLabel>
        <Input
          id={id}
          type="number"
          required
          min={min}
          step={1}
          disabled={busy}
          className="ste:w-24 ste:text-right ste:tabular-nums"
          onFocus={() => setEditing(key)}
          onBlur={() => setEditing(null)}
          aria-describedby={
            key === "interval" || key === "delayFloors"
              ? editing === key
                ? "trigger-help trigger-hint"
                : "trigger-hint"
              : undefined
          }
          aria-label={label}
          aria-invalid={!valid(key)}
          value={Number.isNaN(draft[key]) ? "" : draft[key]}
          onChange={(event) => onChange({ ...draft, [key]: event.target.valueAsNumber })}
        />
        <span className="ste:text-sm ste:text-muted-foreground" aria-hidden="true">
          {unit}
        </span>
      </Field>
    );
  };
  function triggerHint() {
    if (!valid("interval")) {
      return "触发间隔须为正整数。";
    }
    if (!valid("delayFloors")) {
      return "延迟楼层须为非负整数。";
    }

    if (draft.mode !== "off") {
      const delay =
        draft.delayFloors === 0 ? "计入最新的 AI 回复" : `暂留最新 ${draft.delayFloors} 层`;

      const action = draft.mode === "remind" ? "提醒" : "自动填表";
      return delay + `，待填满 ${draft.interval} 层时${action}。`;
    }
    return null;
  }
  const hint = triggerHint();
  const help =
    editing === "interval"
      ? "用户和 AI 消息各算一层"
      : editing === "delayFloors"
        ? "0 层包含最新的 AI 回复"
        : null;
  return (
    <div className="ste:@container">
      <div className="ste:grid ste:grid-cols-1 ste:gap-4 ste:@min-[670px]:grid-cols-2 ste:items-start">
        <div className="ste:@min-[670px]:col-span-2">
          <PageSection title="触发模式">
            <Tabs
              value={draft.mode}
              onValueChange={(mode) => {
                if (mode === "off" || mode === "remind" || mode === "auto") {
                  onChange({ ...draft, mode });
                }
              }}
            >
              <TabsList className="ste:w-full" aria-label="触发模式">
                <TabsTrigger disabled={busy} value="off">
                  关闭
                </TabsTrigger>
                <TabsTrigger disabled={busy} value="remind">
                  仅提醒
                </TabsTrigger>
                <TabsTrigger disabled={busy} value="auto">
                  自动填表
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </PageSection>
        </div>
        <PageSection
          title="触发条件"
          bodyClassName="ste:py-1.5"
          meta={
            help && (
              <span id="trigger-help" className="ste:text-xs ste:text-muted-foreground">
                {help}
              </span>
            )
          }
        >
          {numberRow("interval")}
          {numberRow("delayFloors")}
          <p
            id="trigger-hint"
            aria-live="polite"
            className="ste:text-xs ste:text-muted-foreground ste:leading-5 ste:empty:hidden ste:py-1"
          >
            {hint}
          </p>
        </PageSection>
        <PageSection title="自动填表选项" bodyClassName="ste:p-0">
          <div className="ste:divide-y ste:divide-border">
            <AutoFillOptions
              title="批次与重试"
              summary={`每批 ${draft.blockSize} 层 · ${draft.retries === 0 ? "不重试" : "重试 " + draft.retries + " 次"}`}
            >
              {numberRow("blockSize")}
              {numberRow("retries")}
              {numberRow("retryDelaySeconds")}
            </AutoFillOptions>
            <AutoFillOptions
              title="楼层隐藏"
              summary={draft.hideAfterSuccess ? `保留最近 ${draft.keepRecentFloors} 层` : "已关闭"}
            >
              <div className="ste:py-2">
                <SwitchField
                  label="保存成功后自动隐藏"
                  checked={draft.hideAfterSuccess}
                  disabled={busy}
                  onCheckedChange={(hideAfterSuccess) => onChange({ ...draft, hideAfterSuccess })}
                />
              </div>
              {numberRow("keepRecentFloors")}
              <p className="ste:mt-1 ste:text-xs ste:leading-5 ste:text-muted-foreground">
                关闭后，已隐藏的楼层仍需用 /unhide 恢复。
              </p>
            </AutoFillOptions>
          </div>
        </PageSection>
      </div>
    </div>
  );
}
