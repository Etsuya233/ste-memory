import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Pencil, Plus, Search, X } from "lucide-react";
import type { MemoryMacro } from "../../../features/macros/macro-expression.ts";
import type {
  ResolvedTablePreset,
  TablePresetField,
  TablePresetTable,
} from "../../../features/table-presets/preset-model.ts";
import { Badge } from "../../primitives/badge.tsx";
import { Button } from "../../primitives/button.tsx";
import { Input } from "../../primitives/input.tsx";
import { cn } from "../../primitives/utils.ts";
import { PageEmpty } from "../../components/page-state.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { FIELD_TYPE_LABELS } from "../../models/memory/table-list-model.ts";
import {
  presetDisplayStrategySummary,
  presetFieldUsedForDisplay,
} from "../../models/settings/table-preset-editor-model.ts";
import {
  filterPresetTables,
  presetFieldMatchesQuery,
  presetFieldReferenceTable,
  presetFieldVectorGroupNames,
  presetMacroSummary,
} from "../../models/settings/table-preset-view-model.ts";

export interface PresetStructureViewProps {
  preset: ResolvedTablePreset;
  query: string;
  onQueryChange: (query: string) => void;
  expandedTables: ReadonlySet<string>;
  onToggleTable: (tableKey: string) => void;
  expandedFields: ReadonlySet<string>;
  onToggleField: (tableKey: string, fieldKey: string) => void;
  onEditTable?: (tableKey: string) => void;
  onEditField?: (tableKey: string, fieldKey: string) => void;
  onAddField?: (tableKey: string) => void;
  onEditDisplay?: (tableKey: string) => void;
  onEditVector?: (tableKey: string) => void;
  onManageStructure?: () => void;
}

function fieldExpansionKey(tableKey: string, fieldKey: string): string {
  return `${tableKey}:${fieldKey}`;
}

function vectorSummary(table: TablePresetTable): string {
  if (!table.vectorIndex) {
    return "未配置";
  }
  return `${table.vectorIndex.enabled ? "已启用" : "未启用"} · ${
    table.vectorIndex.updateMode === "automatic" ? "自动更新" : "手动更新"
  } · ${table.vectorIndex.groups.length} 组`;
}

/** 预设详情的主体：表、字段、显示策略、向量分组和宏都在当前页展开查看。 */
export function PresetStructureView({
  preset,
  query,
  onQueryChange,
  expandedTables,
  onToggleTable,
  expandedFields,
  onToggleField,
  onEditTable,
  onEditField,
  onAddField,
  onEditDisplay,
  onEditVector,
  onManageStructure,
}: PresetStructureViewProps) {
  const matches = filterPresetTables(preset.tables, query);
  const searching = query.trim() !== "";
  const totalFields = preset.tables.reduce((sum, table) => sum + table.fields.length, 0);
  const matchedFields = matches.reduce((sum, match) => sum + match.fields.length, 0);
  return (
    <PageSection
      title="表格与字段"
      meta={
        <span className="ste:text-xs ste:text-muted-foreground">
          {preset.tables.length} 张表 · {totalFields} 个字段
        </span>
      }
      action={
        onManageStructure ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onManageStructure}
            data-action="manage-preset-structure"
          >
            <Pencil />
            管理表格结构
          </Button>
        ) : (
          <span className="ste:text-xs ste:text-muted-foreground">内置结构只读</span>
        )
      }
      bodyClassName="ste:p-0"
    >
      <div className="ste:border-b ste:border-border ste:px-4 ste:py-2">
        <div className="ste:flex ste:items-center ste:gap-2">
          <Search className="ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
          <Input
            id="preset-structure-search"
            type="search"
            value={query}
            placeholder="搜索表、字段、Key 或提示词"
            aria-label="搜索预设表格和字段"
            className="ste:border-0 ste:bg-transparent ste:px-0"
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
              }
            }}
            onChange={(event) => onQueryChange(event.target.value)}
          />
          {query ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="清空预设结构搜索"
              onClick={() => onQueryChange("")}
            >
              <X />
            </Button>
          ) : null}
        </div>
        {searching ? (
          <p className="ste:mt-1 ste:text-xs ste:text-muted-foreground">
            显示 {matches.length} / {preset.tables.length} 张表
            {matchedFields ? ` · ${matchedFields} 个字段` : ""}
          </p>
        ) : null}
      </div>
      {matches.length ? (
        <div role="list" className="ste:divide-y ste:divide-border">
          {matches.map((match) => (
            <PresetTableRow
              key={match.table.key}
              preset={preset}
              table={match.table}
              fields={match.fields}
              tableMatches={match.tableMatches}
              query={query}
              expandedTables={expandedTables}
              onToggleTable={onToggleTable}
              expandedFields={expandedFields}
              onToggleField={onToggleField}
              onEditTable={onEditTable}
              onEditField={onEditField}
              onAddField={onAddField}
              onEditDisplay={onEditDisplay}
              onEditVector={onEditVector}
            />
          ))}
        </div>
      ) : (
        <PageEmpty
          title={preset.tables.length ? "没有匹配的表格或字段" : "尚未添加表格"}
          description={
            preset.tables.length
              ? "换一个关键词，或清空搜索查看全部结构。"
              : "使用「管理表格结构」添加第一张表。"
          }
        />
      )}
    </PageSection>
  );
}

function PresetTableRow({
  preset,
  table,
  fields,
  tableMatches,
  query,
  expandedTables,
  onToggleTable,
  expandedFields,
  onToggleField,
  onEditTable,
  onEditField,
  onAddField,
  onEditDisplay,
  onEditVector,
}: {
  preset: ResolvedTablePreset;
  table: TablePresetTable;
  fields: readonly TablePresetField[];
  tableMatches: boolean;
  query: string;
  expandedTables: ReadonlySet<string>;
  onToggleTable: (tableKey: string) => void;
  expandedFields: ReadonlySet<string>;
  onToggleField: (tableKey: string, fieldKey: string) => void;
  onEditTable?: (tableKey: string) => void;
  onEditField?: (tableKey: string, fieldKey: string) => void;
  onAddField?: (tableKey: string) => void;
  onEditDisplay?: (tableKey: string) => void;
  onEditVector?: (tableKey: string) => void;
}) {
  const searching = query.trim() !== "";
  const open = searching || expandedTables.has(table.key);
  return (
    <div role="listitem" data-table-key={table.key}>
      <div className="ste:flex ste:items-stretch">
        <button
          type="button"
          className="ste:flex ste:min-w-0 ste:flex-1 ste:appearance-none ste:items-start ste:gap-3 ste:border-0 ste:bg-transparent ste:px-4 ste:py-3 ste:text-left ste:text-foreground ste:outline-none ste:hover:bg-muted/50 ste:focus-visible:bg-muted/50 ste:focus-visible:ring-3 ste:focus-visible:ring-ring/30 ste:focus-visible:ring-inset"
          aria-expanded={open}
          data-action="toggle-preset-table"
          data-table-key={table.key}
          onClick={() => onToggleTable(table.key)}
        >
          <span className="ste:min-w-0 ste:flex-1">
            <span className="ste:flex ste:flex-wrap ste:items-center ste:gap-1.5">
              <span className="ste:text-sm ste:font-medium ste:break-all">{table.name}</span>
              <span className="ste:font-mono ste:text-xs ste:text-muted-foreground ste:break-all">
                {table.key}
              </span>
              {!table.enabled && <Badge variant="outline">停用</Badge>}
            </span>
            <span className="ste:mt-0.5 ste:block ste:text-xs ste:text-muted-foreground ste:break-words">
              {table.fields.length} 个字段
              {table.vectorIndex?.groups.length
                ? " · " + table.vectorIndex.groups.length + " 个向量分组"
                : ""}
              {searching && !tableMatches ? " · 匹配 " + fields.length + " 个字段" : ""}
              {table.description ? " · " + table.description : ""}
            </span>
          </span>
          {open ? (
            <ChevronDown className="ste:mt-0.5 ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
          ) : (
            <ChevronRight className="ste:mt-0.5 ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
          )}
        </button>
        {onEditTable ? (
          <div className="ste:flex ste:shrink-0 ste:items-start ste:pr-2 ste:pt-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`编辑表格 ${table.name}`}
              data-action="edit-preset-table"
              data-table-key={table.key}
              onClick={() => onEditTable(table.key)}
            >
              <Pencil />
            </Button>
          </div>
        ) : null}
      </div>
      {open ? (
        <PresetTableContent
          preset={preset}
          table={table}
          fields={fields}
          query={query}
          expandedFields={expandedFields}
          onToggleField={onToggleField}
          onEditField={onEditField}
          onAddField={onAddField}
          onEditDisplay={onEditDisplay}
          onEditVector={onEditVector}
        />
      ) : null}
    </div>
  );
}

function PresetTableContent({
  preset,
  table,
  fields,
  query,
  expandedFields,
  onToggleField,
  onEditField,
  onAddField,
  onEditDisplay,
  onEditVector,
}: {
  preset: ResolvedTablePreset;
  table: TablePresetTable;
  fields: readonly TablePresetField[];
  query: string;
  expandedFields: ReadonlySet<string>;
  onToggleField: (tableKey: string, fieldKey: string) => void;
  onEditField?: (tableKey: string, fieldKey: string) => void;
  onAddField?: (tableKey: string) => void;
  onEditDisplay?: (tableKey: string) => void;
  onEditVector?: (tableKey: string) => void;
}) {
  const groups = table.vectorIndex?.groups ?? [];
  return (
    <div className="ste:flex ste:flex-col ste:gap-3 ste:border-t ste:border-border ste:bg-muted/20 ste:px-4 ste:py-3">
      <p className="ste:text-xs ste:text-muted-foreground ste:break-all">
        {presetDisplayStrategySummary(table)}
      </p>
      {table.prompt ? (
        <PromptBlock label="表格填写规则" text={table.prompt} />
      ) : (
        <p className="ste:text-xs ste:text-muted-foreground">表格填写规则未填写。</p>
      )}
      <div className="ste:flex ste:flex-wrap ste:items-center ste:justify-between ste:gap-2">
        <h3 className="ste:text-sm ste:font-medium">字段</h3>
        {onAddField ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-action="add-preset-field"
            onClick={() => onAddField(table.key)}
          >
            <Plus />
            新增字段
          </Button>
        ) : null}
      </div>
      {fields.length ? (
        <div
          role="list"
          className="ste:divide-y ste:divide-border ste:overflow-hidden ste:rounded-xl ste:border ste:border-border ste:bg-background"
        >
          {fields.map((field) => (
            <PresetFieldRow
              key={field.key}
              preset={preset}
              table={table}
              field={field}
              query={query}
              expandedFields={expandedFields}
              onToggleField={onToggleField}
              onEditField={onEditField}
            />
          ))}
        </div>
      ) : (
        <p className="ste:text-xs ste:text-muted-foreground">
          {query.trim() ? "没有匹配的字段。" : "尚无字段。"}
        </p>
      )}
      <div className="ste:grid ste:gap-2 ste:sm:grid-cols-2">
        <PresetConfigRow
          label="显示策略"
          summary={presetDisplayStrategySummary(table)}
          onEdit={onEditDisplay ? () => onEditDisplay(table.key) : undefined}
        />
        <PresetConfigRow
          label="向量索引"
          summary={vectorSummary(table)}
          onEdit={onEditVector ? () => onEditVector(table.key) : undefined}
        />
      </div>
      {groups.length ? (
        <div className="ste:flex ste:flex-col ste:gap-2">
          {groups.map((group) => (
            <div
              key={group.key}
              className="ste:rounded-xl ste:border ste:border-border ste:bg-background ste:p-3"
            >
              <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-1.5">
                <span className="ste:text-sm ste:font-medium">{group.name}</span>
                <span className="ste:font-mono ste:text-xs ste:text-muted-foreground">
                  {group.key}
                </span>
              </div>
              <p className="ste:mt-1 ste:text-xs ste:break-words ste:text-muted-foreground">
                参与字段：
                {group.fieldKeys.length
                  ? group.fieldKeys
                      .map((key) => {
                        const field = table.fields.find((candidate) => candidate.key === key);
                        return `${field?.name ?? key}${field && !field.enabled ? "（停用）" : ""}`;
                      })
                      .join("、")
                  : "未选择"}
              </p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PresetFieldRow({
  preset,
  table,
  field,
  query,
  expandedFields,
  onToggleField,
  onEditField,
}: {
  preset: ResolvedTablePreset;
  table: TablePresetTable;
  field: TablePresetField;
  query: string;
  expandedFields: ReadonlySet<string>;
  onToggleField: (tableKey: string, fieldKey: string) => void;
  onEditField?: (tableKey: string, fieldKey: string) => void;
}) {
  const open =
    (query.trim() !== "" && presetFieldMatchesQuery(field, query)) ||
    expandedFields.has(fieldExpansionKey(table.key, field.key));
  const reference = presetFieldReferenceTable(preset.tables, field);
  const groups = presetFieldVectorGroupNames(table, field.key);
  return (
    <div role="listitem">
      <div className="ste:flex ste:items-stretch">
        <button
          type="button"
          className="ste:flex ste:min-w-0 ste:flex-1 ste:appearance-none ste:items-start ste:gap-2 ste:border-0 ste:bg-transparent ste:px-3 ste:py-2.5 ste:text-left ste:text-foreground ste:outline-none ste:hover:bg-muted/50 ste:focus-visible:bg-muted/50 ste:focus-visible:ring-3 ste:focus-visible:ring-ring/30 ste:focus-visible:ring-inset"
          aria-expanded={open}
          data-action="toggle-preset-field"
          data-table-key={table.key}
          data-field-key={field.key}
          onClick={() => onToggleField(table.key, field.key)}
        >
          <span className="ste:min-w-0 ste:flex-1">
            <span className="ste:flex ste:flex-wrap ste:items-center ste:gap-1.5">
              <span className="ste:text-sm ste:font-medium">
                {field.name}
                {field.required ? <span className="ste:text-destructive"> *</span> : null}
              </span>
              <span className="ste:font-mono ste:text-xs ste:text-muted-foreground">
                {field.key}
              </span>
              <Badge variant="outline">{FIELD_TYPE_LABELS[field.type]}</Badge>
              {!field.enabled ? <Badge variant="secondary">停用</Badge> : null}
              {presetFieldUsedForDisplay(table, field.key) ? (
                <Badge variant="secondary">用于显示</Badge>
              ) : null}
            </span>
            {!open && field.prompt ? (
              <span className="ste:mt-0.5 ste:block ste:line-clamp-1 ste:text-xs ste:text-muted-foreground">
                {field.prompt}
              </span>
            ) : null}
          </span>
          {open ? (
            <ChevronDown className="ste:mt-0.5 ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
          ) : (
            <ChevronRight className="ste:mt-0.5 ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
          )}
        </button>
        {onEditField ? (
          <div className="ste:flex ste:shrink-0 ste:items-start ste:pr-1.5 ste:pt-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`编辑字段 ${field.name}`}
              data-action="edit-preset-field"
              data-table-key={table.key}
              data-field-key={field.key}
              onClick={() => onEditField(table.key, field.key)}
            >
              <Pencil />
            </Button>
          </div>
        ) : null}
      </div>
      {open ? (
        <div className="ste:px-3 ste:pb-3">
          {field.prompt ? (
            <PromptBlock label="填写 Prompt" text={field.prompt} />
          ) : (
            <p className="ste:rounded-xl ste:bg-muted/50 ste:p-3 ste:text-xs ste:text-muted-foreground">
              填写 Prompt 未填写。
            </p>
          )}
          <dl className="ste:mt-2 ste:grid ste:gap-x-4 ste:gap-y-1.5 ste:text-xs ste:sm:grid-cols-2">
            <Detail label="类型" value={FIELD_TYPE_LABELS[field.type]} />
            <Detail label="必填" value={field.required ? "是" : "否"} />
            <Detail label="状态" value={field.enabled ? "启用" : "停用"} />
            <Detail
              label="引用目标"
              value={reference ? `${reference.name} · ${reference.key}` : "无"}
            />
            <Detail
              label="字符上限"
              value={field.maxChars === null ? "不限" : String(field.maxChars)}
            />
            <Detail label="格式校验" value={field.valuePattern || "未设置"} />
            <Detail label="参与向量" value={groups.length ? groups.join("、") : "无"} />
            {field.valuePatternMessage ? (
              <Detail label="格式错误说明" value={field.valuePatternMessage} />
            ) : null}
          </dl>
          {field.options.length ? (
            <div className="ste:mt-2">
              <p className="ste:text-xs ste:text-muted-foreground">固定选项</p>
              <div className="ste:mt-1 ste:flex ste:flex-wrap ste:gap-1">
                {field.options.map((option) => (
                  <Badge key={option} variant="outline" className="ste:whitespace-normal">
                    {option}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PromptBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="ste:rounded-xl ste:bg-muted/50 ste:p-3">
      <p className="ste:text-xs ste:font-medium ste:text-muted-foreground">{label}</p>
      <p className="ste:mt-1 ste:whitespace-pre-wrap ste:break-words ste:text-sm">{text}</p>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="ste:min-w-0">
      <dt className="ste:text-muted-foreground">{label}</dt>
      <dd className="ste:break-words">{value}</dd>
    </div>
  );
}

function PresetConfigRow({
  label,
  summary,
  onEdit,
}: {
  label: string;
  summary: string;
  onEdit?: () => void;
}) {
  return (
    <div className="ste:flex ste:items-center ste:justify-between ste:gap-2 ste:rounded-xl ste:border ste:border-border ste:bg-background ste:px-3 ste:py-2">
      <div className="ste:min-w-0">
        <p className="ste:text-xs ste:text-muted-foreground">{label}</p>
        <p className="ste:break-words ste:text-sm">{summary}</p>
      </div>
      {onEdit ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`编辑${label}`}
          onClick={onEdit}
        >
          <Pencil />
        </Button>
      ) : null}
    </div>
  );
}

/** 预设宏只读展示：名称、启用状态、表达式摘要和完整 JSON。 */
export function PresetMacroSection({ macros }: { macros: readonly MemoryMacro[] }) {
  return (
    <PageSection
      title="预设宏"
      meta={
        <span className="ste:text-xs ste:text-muted-foreground">
          {macros.length ? macros.length + " 个 · 只读" : "无"}
        </span>
      }
      bodyClassName="ste:p-0"
    >
      {macros.length ? (
        <div role="list" className="ste:divide-y ste:divide-border">
          {macros.map((macro) => (
            <PresetMacroRow key={macro.id} macro={macro} />
          ))}
        </div>
      ) : null}
    </PageSection>
  );
}

function PresetMacroRow({ macro }: { macro: MemoryMacro }) {
  const [open, setOpen] = useState(false);
  const summary = presetMacroSummary(macro);
  return (
    <div role="listitem">
      <button
        type="button"
        className="ste:flex ste:w-full ste:appearance-none ste:items-start ste:gap-2 ste:border-0 ste:bg-transparent ste:px-4 ste:py-3 ste:text-left ste:text-foreground ste:outline-none ste:hover:bg-muted/50 ste:focus-visible:bg-muted/50 ste:focus-visible:ring-3 ste:focus-visible:ring-ring/30 ste:focus-visible:ring-inset"
        aria-expanded={open}
        data-action="toggle-preset-macro"
        onClick={() => setOpen(!open)}
      >
        <span className="ste:min-w-0 ste:flex-1">
          <span className="ste:flex ste:flex-wrap ste:items-center ste:gap-1.5">
            <span className="ste:text-sm ste:font-medium ste:break-all">{macro.name}</span>
            <Badge variant={macro.enabled ? "secondary" : "outline"}>
              {macro.enabled ? "启用" : "停用"}
            </Badge>
            <Badge variant="outline">{summary.kindLabel}</Badge>
          </span>
          <span className="ste:mt-0.5 ste:block ste:text-xs ste:text-muted-foreground">
            {summary.target} · {summary.output}
          </span>
        </span>
        {open ? (
          <ChevronDown className="ste:mt-0.5 ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
        ) : (
          <ChevronRight className="ste:mt-0.5 ste:size-4 ste:shrink-0 ste:text-muted-foreground" />
        )}
      </button>
      {open ? (
        <pre
          className={cn(
            "ste:mx-4 ste:mb-3 ste:max-h-64 ste:overflow-auto ste:rounded-xl ste:bg-muted",
            "ste:p-3 ste:text-xs ste:whitespace-pre-wrap ste:break-words",
          )}
        >
          {JSON.stringify(macro.expression, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}
