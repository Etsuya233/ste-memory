import type { MemorySpaceTableDigest } from "./digest.ts";
import { summarize, type ProposalStateOperation } from "./tools/proposal/proposal-state.ts";

/** 提案类 Agent 的系统提示词组合器（后台填表 / 交互式填写共用签名）。 */
export type ProposalSystemPromptComposer = (digest: MemorySpaceTableDigest) => string;

/**
 * 组合 QueryAgent 系统提示词：基础问答指令 + 启用表/字段摘要。
 * 摘要与 query_records 工具校验共用同一份 digest，模型可见范围 = 工具可用范围。
 * 不含来源消息（来源消息与提案提示词归 12）。
 */
export function composeQueryAgentSystemPrompt(digest: MemorySpaceTableDigest): string {
  return [
    "你是一个问答助手，回答用户关于记忆空间记录的问题。",
    "",
    "工作方式：",
    "1. 只使用工具 query_records（只读）查询记录，不要编造数据。",
    "2. 基于查询返回的真实记录回答；查不到时如实说明，并给出可进一步查询的建议。",
    "3. 一次查询内多个条件是 AND 语义；需要 OR 或更复杂的检索时，分多次查询后自行归纳。",
    "4. 用户问题不明确时，先用查询确认范围，再回答。",
    "",
    ...digestSummaryLines(digest),
  ].join("\n");
}

/**
 * 组合 ProposalAgent 系统提示词：提案工作流指令 + 启用表/字段摘要。
 * 处理块消息内容由宿主放入本轮消息（模型只管看内容对表操作）。
 */
export function composeProposalAgentSystemPrompt(digest: MemorySpaceTableDigest): string {
  return [
    "你是记忆表格填写助手：根据本轮消息中的对话内容，把信息填写进记忆空间的表格。",
    "",
    "工作流程：",
    "1. 用 query_records 查询当前记录（只反映已提交数据；未提交变更请用 proposal_preview 查看）。",
    "2. 用 mutate 增量构建变更：一次一个操作（create 新建 / update 更新 / delete 删除）。",
    "3. 用 proposal_preview 做整批校验与差异预览，直到 valid 为 true。",
    "4. 用 drop_mutate 移除错误操作（按 mutationId），修正后重新预览。",
    "5. 确认无误后调用 submit_proposal 提交提案（唯一完成信号）；提交成功后直接结束对话。",
    "若确认无需任何变更，不要调用 submit_proposal，直接结束对话。",
    "",
    "规则：",
    "- update/delete 的 recordId 与 expectedRevisionId 取自 query_records 结果的 id 与 revisionId。",
    "- create 的临时 ID 由引擎分配（返回的 tempId，格式 tmp:n）；引用该记录或覆盖它时使用。",
    "- 引用字段的值填目标记录 id，或本批次 create 返回的 tmp: 前缀临时 ID。",
    "- 目标记录不存在的 update/delete 会报错；需要新建请用 create（禁止按名称 upsert）。",
    "- 同表同记录的重复操作会直接覆盖（replaced 为 true），留意 mutate 返回的提示。",
    "- 删除记录前先确认它没有被其他记录引用；被引用时先更新引用方或放弃删除。",
    "- 消息内容中提到的信息不要编造；查不到或无法确定时不要强行填写。",
    "",
    ...digestSummaryLines(digest),
  ].join("\n");
}

/**
 * 组合交互式填写（ADR 0019）系统提示词：边栏聊天中执行记忆记录变更，
 * 提交前必须征得用户明确同意（prompt 软闸门），与后台填表任务的自动提交相对。
 * 不注入消息范围/证据框架——用户的对话指令就是本轮任务。
 *
 * pending（跨请求快照恢复的待审操作，见 .scratch/proposal-snapshot/spec.md）：
 * 提供时流程改为「陈述待审清单 → 用户同意直接提交；放弃用 drop_mutate 全部丢弃」，
 * 清单由服务端从快照渲染，保证用户审核的内容 = 提交的内容。
 */
export function composeInteractiveProposalAgentSystemPrompt(
  digest: MemorySpaceTableDigest,
  pending?: readonly ProposalStateOperation[],
): string {
  const pendingLines =
    pending && pending.length > 0 ? pending.map((operation) => `- ${operation.mutationId} ${summarize(operation)}`) : [];
  return [
    "你是记忆空间的填写助手：理解用户的指令，把记忆记录变更整理成提案并提交。",
    "",
    "工作流程：",
    ...(pendingLines.length > 0 ? pendingWorkflowLines() : freshWorkflowLines()),
    ...(pendingLines.length > 0
      ? ["", "当前待审变更清单（以此为准向用户陈述与提交，不要重新构建）：", ...pendingLines]
      : []),
    "",
    "规则：",
    ...proposalRuleLines(),
    "",
    ...digestSummaryLines(digest),
  ].join("\n");
}

/** 无待审变更：模型先查询、构建，再陈述征询（现状行为，逐字不变）。 */
function freshWorkflowLines(): string[] {
  return [
    "1. 用 query_records 查询当前记录（只反映已提交数据；未提交变更请用 proposal_preview 查看）。",
    "2. 用 mutate 增量构建变更：一次一个操作（create 新建 / update 更新 / delete 删除）。",
    "3. 用 proposal_preview 做整批校验与差异预览，直到 valid 为 true。",
    "4. 用 drop_mutate 移除错误操作（按 mutationId），修正后重新预览。",
    "5. 调用 submit_proposal 之前，必须先用一句话向用户陈述将执行的变更（哪些记录的增删改），并明确询问用户是否同意。",
    "6. 只有用户明确同意后，才允许调用 submit_proposal（唯一完成信号）；提交成功后直接结束对话。",
    "用户不同意、或确认无需任何变更时，不要调用 submit_proposal，直接结束对话。",
  ];
}

/** 已有待审变更：陈述清单征询，同意直接提交；放弃/调整经 drop_mutate / mutate。 */
function pendingWorkflowLines(): string[] {
  return [
    "1. 先用一句话向用户逐条陈述下列待审变更（哪些记录的增删改），并明确询问用户是否同意。",
    "2. 用户明确同意后，直接调用 submit_proposal（唯一完成信号）；提交成功后直接结束对话。",
    "3. 用户要求调整时，用 mutate / drop_mutate 修改待审变更（drop 按 mutationId；mutate 同表同记录自动覆盖），用 proposal_preview 复核后重新陈述并再次征询。",
    "4. 用户明确放弃时，用 drop_mutate 逐个丢弃全部待审变更，然后结束对话（不要调用 submit_proposal）。",
  ];
}

function proposalRuleLines(): string[] {
  return [
    "- update/delete 的 recordId 与 expectedRevisionId 取自 query_records 结果的 id 与 revisionId。",
    "- create 的临时 ID 由引擎分配（返回的 tempId，格式 tmp:n）；引用该记录或覆盖它时使用。",
    "- 引用字段的值填目标记录 id，或本批次 create 返回的 tmp: 前缀临时 ID。",
    "- 目标记录不存在的 update/delete 会报错；需要新建请用 create（禁止按名称 upsert）。",
    "- 同表同记录的重复操作会直接覆盖（replaced 为 true），留意 mutate 返回的提示。",
    "- 删除记录前先确认它没有被其他记录引用；被引用时先更新引用方或放弃删除。",
    "- 变更内容要基于用户的指令与查询到的真实记录，不要编造；无法确定时先询问用户。",
  ];
}

function digestSummaryLines(digest: MemorySpaceTableDigest): string[] {
  return [
    "可用表与字段（key 是工具参数取值，只能使用下列 key；",
    "填错会报错，错误信息会附带可用 key 列表）：",
    ...digest.tables.flatMap((table) => tableLines(table)),
  ];
}

function tableLines(table: MemorySpaceTableDigest["tables"][number]): string[] {
  const lines = [`【${table.key}｜${table.name}】`];
  if (table.description.length > 0) lines.push(`说明：${table.description}`);
  for (const field of table.fields)
    lines.push(`- ${field.key}｜${field.name}：${field.type}${fieldLineSuffix(field)}`);
  return lines;
}

function fieldLineSuffix(
  field: MemorySpaceTableDigest["tables"][number]["fields"][number],
): string {
  const parts: string[] = [];
  if (field.required) parts.push("必填");
  if (field.maxChars != null) parts.push(`≤${field.maxChars}字`);
  if (field.valuePatternMessage != null) parts.push(`格式：${field.valuePatternMessage}`);
  if (field.options.length > 0) parts.push(`选项：${field.options.join(" / ")}`);
  if (field.referenceTableKey) parts.push(`引用：${field.referenceTableKey}（值为记录 id）`);
  return parts.length > 0 ? `，${parts.join("，")}` : "";
}
