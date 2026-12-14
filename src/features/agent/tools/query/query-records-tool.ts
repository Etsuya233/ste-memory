import { Type, type Static } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  DomainError,
  type MemoryFieldId,
  type MemoryFieldValue,
  type MemoryRecordId,
  type MemoryRevisionId,
} from "../../../memory/index.ts";
import type {
  QueryRecordFieldId,
  QueryRecordsCondition,
  QueryRecordsPage,
} from "../../../memory/index.ts";
import {
  findFieldInDigest,
  findTableInDigest,
  availableFieldKeys,
  availableTableKeys,
  type MemorySpaceTableDigest,
} from "../../digest.ts";
import type { MemorySpaceReader } from "../../../memory/index.ts";

export const QUERY_RECORDS_TOOL_NAME = "query_records";

// ---------------------------------------------------------------------------
// 参数 Schema（TypeBox）：形状错误由 pi 在 execute 前拦截（validateToolArguments）
// ---------------------------------------------------------------------------

const queryRecordOperatorSchema = Type.Enum([
  "equals",
  "not_equals",
  "in",
  "not_in",
  "contains",
  "not_contains",
  "greater_than",
  "greater_than_or_equal",
  "less_than",
  "less_than_or_equal",
]);

// pi 的 anyOf 分支会尝试类型转换；声明联合 type 保留合法 JSON 值的原始类型。
const queryRecordValueSchema = Type.Unsafe<
  string | number | boolean | null | (string | number | boolean | null)[]
>({
  type: ["string", "number", "boolean", "null", "array"],
  items: { type: ["string", "number", "boolean", "null"] },
});

const queryRecordConditionSchema = Type.Object({
  field: Type.String(),
  op: queryRecordOperatorSchema,
  value: queryRecordValueSchema,
});

const queryRecordsParamsSchema = Type.Object({
  table: Type.String(),
  fields: Type.Optional(Type.Array(Type.String())),
  conditions: Type.Optional(Type.Array(queryRecordConditionSchema)),
  paging: Type.Optional(
    Type.Object({
      page: Type.Integer(),
      pageSize: Type.Integer(),
    }),
  ),
  orderBy: Type.Optional(
    Type.Object({
      field: Type.String(),
      direction: Type.Enum(["asc", "desc"]),
    }),
  ),
});

export type QueryRecordsToolParams = Static<typeof queryRecordsParamsSchema>;

// ---------------------------------------------------------------------------
// 仅暴露可见字段的来源楼层，隐藏内部证据 ID。
// values 用字段 key 键控；引用字段 v1 裸 id；revisionId 为乐观并发版本号
// ---------------------------------------------------------------------------

export interface QueryRecordsToolResultRecord {
  readonly id: MemoryRecordId;
  readonly revisionId: MemoryRevisionId;
  readonly display: string;
  readonly evidence?: Readonly<Record<string, readonly number[]>>;
  readonly values: Readonly<Record<string, MemoryFieldValue>>;
}

export interface QueryRecordsToolResult {
  readonly table: string;
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly totalPages: number;
  readonly records: readonly QueryRecordsToolResultRecord[];
  /** 无匹配记录（records 为空）时的诊断提示；非空结果不出现。 */
  readonly tips?: string;
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

export interface QueryRecordsToolDependencies {
  readonly reader: MemorySpaceReader;
  /** run 启动时构建一次的启用表/字段摘要，提示词与工具校验共用。 */
  readonly digest: MemorySpaceTableDigest;
}

export function createQueryRecordsTool(
  deps: QueryRecordsToolDependencies,
): AgentTool<typeof queryRecordsParamsSchema, QueryRecordsToolResult> {
  return {
    name: QUERY_RECORDS_TOOL_NAME,
    label: "查询记忆记录",
    description: QUERY_RECORDS_TOOL_DESCRIPTION,
    parameters: queryRecordsParamsSchema,
    async execute(_toolCallId, params) {
      const result = await executeQueryRecords(deps, params);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  };
}

const QUERY_RECORDS_TOOL_DESCRIPTION = [
  "查询记忆空间中的记录（只读）。参数全部使用表/字段 key：",
  "- 查询纪律：先用 conditions 缩小范围，不要无条件全表查询；fields 只投影用得到的列；",
  "  只需少量记录时 pageSize 取小；先查最相关的 1–2 张表、逐轮增量精化，不要一次并发查询全部表。",
  "- table：表 key，必填。可用表 key 见系统提示中的摘要；填错会报错并附带可用 key 列表。",
  "- fields：仅填写表内字段 key；系统字段 $created_at/$updated_at 仅用于条件和排序，不能投影。省略时返回全部启用字段。",
  '- 查空引用示例：conditions:[{field:"所属总结字段Key",op:"equals",value:null}]；null 无引号，空字符串不能代替空引用。',
  "- conditions：过滤条件列表，多个条件为 AND 语义；需要 OR 或分组时可使用宿主提供的 query_sql，否则分多次查询。",
  "  每项为 { field, op, value }：field 是字段 key 或系统字段（$record_id 支持 equals/not_equals/in/not_in，",
  "  $display_text 支持文本操作符，$created_at/$updated_at 支持有序操作符）；",
  "  op 取值 equals / not_equals / in / not_in / contains / not_contains / greater_than /",
  "  greater_than_or_equal / less_than / less_than_or_equal；",
  '  in/not_in 的 value 为数组（如 ["正常", "受伤"]），一次匹配多个值、无需拆多次 equals，',
  "  适用于单值字段与 $record_id；contains 对文本是大小写不敏感的子串匹配、",
  "  对列表字段（多选/多引用/短文本列表）是成员匹配，not_contains 仅限列表字段，",
  "  列表字段的多值筛选请用 contains/not_contains；",
  "  value 为 string / number / boolean / null 或它们的数组，操作符与字段类型不匹配会被拒绝。",
  "- paging：可选，默认 { page: 1, pageSize: 20 }，pageSize 上限 100。",
  "- orderBy：可选，{ field, direction: asc|desc }，field 为字段 key 或系统字段；多值字段不可排序。",
  "可选 evidence 以字段 key 映射到来源楼层数组。",
  "结果 records 中的 values 以字段 key 键控，引用字段的值为目标记录 id，revisionId 是记录版本号；",
  "display 为读时计算的显示文本：引用字段按当前目标记录的显示文本即时解析（不依赖可能过期的存储值）。",
  "无匹配记录（records 为空）时，响应附带 tips 诊断文本，请先阅读并据此修正查询；",
  "确无匹配时如实回答。",
].join("\n");

// ---------------------------------------------------------------------------
// 执行流：digest 校验（表/字段存在且启用）→ key→id 映射 → 查询端口
// → 服务层类型感知校验（op×类型、选项、排序可排序性）→ id→key 反映射
// ---------------------------------------------------------------------------

async function executeQueryRecords(
  deps: QueryRecordsToolDependencies,
  params: QueryRecordsToolParams,
): Promise<QueryRecordsToolResult> {
  const table = findTableInDigest(deps.digest, params.table);
  if (!table) {
    throw new QueryRecordsToolError(
      `表 key「${params.table}」不存在或未启用。可用表 key：${availableTableKeys(deps.digest)}。`,
    );
  }

  const fieldIds = (params.fields ?? table.fields.map((field) => field.key)).map((key) =>
    resolveProjectionFieldKey(table, key),
  );
  const conditions: readonly QueryRecordsCondition[] = (params.conditions ?? []).map(
    (condition) => ({
      fieldId: resolveQueryFieldKey(table, condition.field, "条件字段"),
      operator: condition.op,
      // schema 允许标量或数组；契约值类型数组为 readonly string[]，元素级校验在服务层完成
      value: condition.value as MemoryFieldValue,
    }),
  );
  const order = params.orderBy
    ? {
        fieldId: resolveQueryFieldKey(table, params.orderBy.field, "排序字段"),
        direction: params.orderBy.direction,
      }
    : undefined;

  const fieldKeyById = new Map(table.fields.map((field) => [field.id, field.key]));
  let page: QueryRecordsPage;
  try {
    page = await deps.reader.queryRecords(deps.digest.memorySpaceId, {
      tableId: table.id,
      fieldIds,
      conditions,
      paging: params.paging ?? DEFAULT_PAGING,
      order,
    });
  } catch (error) {
    throw translateQueryError(error, fieldKeyById);
  }

  // display 为读时计算的显示文本：Memory 查询服务对模板策略表按当前目标记录重渲
  // （存储值仅作兑底），这里直接透传，不再二次解析。
  return {
    table: table.key,
    page: page.page,
    pageSize: page.pageSize,
    total: page.total,
    totalPages: page.totalPages,
    records: page.records.map((record) => {
      const evidence: Record<string, number[]> = {};
      for (const [id, refs] of Object.entries(record.fieldEvidence)) {
        const key = fieldKeyById.get(id as MemoryFieldId);
        if (!key || !Object.hasOwn(record.payload, id)) {
          continue;
        }
        const floors = refs.flatMap((ref) =>
          ref.source_type === "sync_floor" && typeof ref.source_id === "number"
            ? [ref.source_id]
            : [],
        );
        if (floors.length) {
          evidence[key] = floors;
        }
      }
      return {
        ...(Object.keys(evidence).length ? { evidence } : {}),
        id: record.id,
        revisionId: record.revisionId,
        display: record.displayText,
        values: Object.fromEntries(payloadEntriesKeyedByFieldKey(record, fieldKeyById)),
      };
    }),
    // 空结果诊断（非空结果不出现）：引用字段条件值校验宽松（任意非空字符串通过），
    // 拿目标记录显示文本当值会静默查空——tips 让该失败可自愈。
    ...(page.records.length === 0 ? { tips: buildEmptyResultTips(conditions, table) } : {}),
  };
}

/**
 * 空结果诊断文本：通用提示 + 引用字段两步法提示。
 * 只有本次查询条件命中引用字段（digest referenceTableKey 非空）才追加第二步，
 * 措辞为条件式（「若你传入的是显示文本」），不武断归因。
 */
function buildEmptyResultTips(
  conditions: readonly QueryRecordsCondition[],
  table: MemorySpaceTableDigest["tables"][number],
): string {
  const lines = ["未找到满足条件的记录。可放宽条件或分页后重试；若确无匹配请如实回答。"];
  const referenceKeys = [
    ...new Set(
      conditions.flatMap((condition) => {
        if (condition.fieldId.startsWith("$")) {
          return [];
        }
        const field = table.fields.find((candidate) => candidate.id === condition.fieldId);
        return field?.referenceTableKey ? [field.key] : [];
      }),
    ),
  ];
  if (referenceKeys.length > 0) {
    lines.push(
      `条件包含引用字段（${referenceKeys.join("、")}）：引用字段的值是目标表记录的 id；` +
        `若你传入的是目标记录的显示文本，请先在目标表查询该文本对应记录的 id，再用 id 作为条件值。`,
    );
  }
  return lines.join("\n");
}

const DEFAULT_PAGING = { page: 1, pageSize: 20 } as const;

/** 投影字段：只接受用户字段 key（系统字段只能用于 conditions/orderBy）。 */
function resolveProjectionFieldKey(
  table: MemorySpaceTableDigest["tables"][number],
  key: string,
): MemoryFieldId {
  if (key.startsWith("$")) {
    throw new QueryRecordsToolError(
      `系统字段「${key}」不能用于投影 fields，只能用于 conditions/orderBy。`,
    );
  }
  return resolveUserFieldKey(table, key, "投影字段");
}

/** 条件/排序字段：用户字段 key 经 digest 校验并映射为字段 id；系统字段（$ 前缀）原样透传。 */
function resolveQueryFieldKey(
  table: MemorySpaceTableDigest["tables"][number],
  key: string,
  usage: string,
): QueryRecordFieldId {
  if (key.startsWith("$")) {
    return key as QueryRecordFieldId;
  }
  return resolveUserFieldKey(table, key, usage);
}

function resolveUserFieldKey(
  table: MemorySpaceTableDigest["tables"][number],
  key: string,
  usage: string,
): MemoryFieldId {
  const field = findFieldInDigest(table, key);
  if (!field) {
    throw new QueryRecordsToolError(
      `字段 key「${key}」在表「${table.key}」中不存在或未启用（${usage}）。可用字段 key：${availableFieldKeys(table)}。`,
    );
  }
  return field.id;
}

/** payload 以字段 id 键控，映射回字段 key；不在摘要中的 id 丢弃（摘要即模型可见契约）。 */
function payloadEntriesKeyedByFieldKey(
  record: QueryRecordsPage["records"][number],
  fieldKeyById: ReadonlyMap<string, string>,
): readonly (readonly [string, MemoryFieldValue])[] {
  return Object.entries(record.payload).flatMap(([fieldId, value]) => {
    const key = fieldKeyById.get(fieldId);
    return key === undefined ? [] : [[key, value] as const];
  });
}

// ---------------------------------------------------------------------------
// 错误处理：服务层 DomainError 转可读信息回喂，模型可据此自愈
// ---------------------------------------------------------------------------

export class QueryRecordsToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryRecordsToolError";
  }
}

const QUERY_REJECTION_REASON_TEXT: Readonly<Record<string, string>> = {
  shape_invalid: "参数形状无效",
  table_not_found: "表不存在",
  paging_invalid: "分页无效（page 从 1 起，pageSize 为 1–100）",
  projection_field_not_found: "投影字段不存在",
  condition_field_not_found: "条件字段不存在",
  condition_invalid: "操作符或值与字段类型不匹配",
  order_field_not_found: "排序字段不存在",
  order_field_not_sortable: "多值字段不可排序",
  order_invalid: "排序方向无效",
};

function translateQueryError(error: unknown, fieldKeyById: ReadonlyMap<string, string>): never {
  if (error instanceof DomainError && error.type === "memory_record_query_invalid") {
    const param = error.param as
      { readonly reason?: string; readonly fieldId?: string } | undefined;
    const reason = param?.reason;
    const reasonText = reason ? (QUERY_REJECTION_REASON_TEXT[reason] ?? reason) : "参数被拒绝";
    const fieldId = param?.fieldId;
    const fieldText = fieldId ? `，字段：${fieldKeyById.get(fieldId) ?? fieldId}` : "";
    throw new QueryRecordsToolError(`查询被拒绝：${reasonText}${fieldText}。请修正参数后重试。`);
  }
  throw error;
}
