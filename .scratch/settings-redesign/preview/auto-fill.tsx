import { useState } from "react";
import type { AutoFillSettings } from "../../../src/features/fill-tasks/auto-fill-settings.ts";
import { AUTO_FILL_NUMERIC_FIELDS } from "../../../src/frontend/components/auto-fill-fields.tsx";
import { SwitchField } from "../../../src/frontend/components/form-fields.tsx";
import { PageSection } from "../../../src/frontend/components/page-section.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../../src/frontend/primitives/tabs.tsx";
import { Field, FieldLabel } from "../../../src/frontend/primitives/field.tsx";
import { Input } from "../../../src/frontend/primitives/input.tsx";
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from "../../../src/frontend/primitives/collapsible.tsx";
import { ChevronDown } from "lucide-react";

type NumericKey = (typeof AUTO_FILL_NUMERIC_FIELDS)[number][0];
const fields = {
  interval: ["触发间隔", "层"],
  delayFloors: ["延迟填写", "层"],
  blockSize: ["每批最多", "层"],
  retries: ["每次请求重试", "次"],
  retryDelaySeconds: ["首次重试等待", "秒"],
  keepRecentFloors: ["保留最近", "层"],
} as const;

export function AutoFillPreview({
  draft,
  onChange,
  busy,
}: {
  draft: AutoFillSettings;
  onChange: (draft: AutoFillSettings) => void;
  busy: boolean;
}) {
  const [editing, setEditing] = useState<NumericKey | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [hideOpen, setHideOpen] = useState(false);
  const valid = (key: NumericKey) =>
    Number.isInteger(draft[key]) &&
    draft[key] >= AUTO_FILL_NUMERIC_FIELDS.find(([k]) => k === key)![2];
  const numberRow = (key: NumericKey) => {
    const [label, unit] = fields[key];
    const [, accessible, min] = AUTO_FILL_NUMERIC_FIELDS.find(([k]) => k === key)!;
    const id = "auto-fill-" + key;
    return (
      <Field orientation="horizontal" className="ste:min-h-12 ste:gap-2">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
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
          aria-label={accessible}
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
  const validBatch = valid("blockSize") && valid("retries") && valid("retryDelaySeconds");
  const validHide = valid("keepRecentFloors");
  function triggerHint() {
    if (!valid("interval")) return "触发间隔须为正整数。";
    if (!valid("delayFloors")) return "延迟楼层须为非负整数。";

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
  function disclosure(
    title: string,
    summary: string,
    open: boolean,
    setOpen: (v: boolean) => void,
    isValid: boolean,
    content: React.ReactNode,
  ) {
    return (
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          if (next || isValid) setOpen(next);
          else
            document
              .getElementById("global-auto-fill")
              ?.querySelector<HTMLInputElement>("input:invalid")
              ?.reportValidity();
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
        <CollapsibleContent className="ste:px-4 ste:pb-3">{content}</CollapsibleContent>
      </Collapsible>
    );
  }
  return (
    <div className="ste:@container">
      <div className="ste:grid ste:grid-cols-1 ste:gap-4 ste:@min-[670px]:grid-cols-2 ste:items-start">
        <div className="ste:@min-[670px]:col-span-2">
          <PageSection title="触发模式">
            <Tabs
              value={draft.mode}
              onValueChange={(mode) => {
                if (mode === "off" || mode === "remind" || mode === "auto")
                  onChange({ ...draft, mode });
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
            {disclosure(
              "批次与重试",
              `每批 ${draft.blockSize} 层 · ${draft.retries === 0 ? "不重试" : "重试 " + draft.retries + " 次"}`,
              batchOpen,
              setBatchOpen,
              validBatch,
              <>
                {numberRow("blockSize")}
                {numberRow("retries")}
                {numberRow("retryDelaySeconds")}
              </>,
            )}
            {disclosure(
              "楼层隐藏",
              draft.hideAfterSuccess ? `保留最近 ${draft.keepRecentFloors} 层` : "已关闭",
              hideOpen,
              setHideOpen,
              validHide,
              <>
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
              </>,
            )}
          </div>
        </PageSection>
      </div>
    </div>
  );
}
