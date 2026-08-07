# 02 — api：ChatBody.proposalSnapshot 回传 + done 携带快照

**Type:** task

**Blocked by:** 01

**What to build:** 聊天端点支持快照回传与下发（spec 决策 2/3/8/9）。

- `application/ports/chat.ts`：`PreparedChat` 增加 `proposalSnapshot?: ProposalSnapshot`（query 模式忽略）。
- `adapters/inbound/http/chat/routes.ts`：`parseChatBody` 解析可选 `proposalSnapshot`——结构校验（对象 + operations 为数组，逐项校验 op/tableKey/patch 形状），非法 400；`prepareChat` 透传。
- `application/chat/chat-manager.ts`：
  - `#runProposalChat` 从 `prepared.proposalSnapshot` 经 `ProposalState.restore` 重建 state 注入工具装配（无快照时行为与现状一致）；模型输入不变（快照不进消息历史，经 prompt 变体注入，见 01）。
  - run 结束（`#emitTerminal`）时：若存在未提交操作，`done` 事件携带 `proposal: { operations }`；提交成功 / 操作为空时 `proposal` 缺省（客户端按「有则覆盖、无则清除」处理，见 03）。
  - 传入 prompt 组合器前判断快照是否存在，选择带/不带 pending 的调用（组合器签名见 01）。
- `application/agent-events.ts`：`done` 事件增加 `proposal?: ProposalSnapshot`；`terminalAgentRunEvent` 签名扩展透传。
- 修订 `docs/adr/0019-interactive-filling-in-chat.md`：补记「提案状态经客户端快照跨请求回传（生成在服务端、存储在前端、重建在服务端），不落库、提交管线不变；ADR 0009 不持久化待审提案维持」。
- 并发写路径不变：提交仍直通 repository，不挂 `FillTaskWriteGuard`。

**Status:** resolved

**验收:** chat.test.ts 全绿 + 新增：携带快照的确认轮 → restore → submit → done 携带 committed 且无 proposal；无快照对话行为与现状完全一致；非法 proposalSnapshot 400；提交失败时 done 携带 commit failed 且 proposal 保留待审内容；drop 全部后 done 无 proposal。

## Answer

已实现：`PreparedChat.proposalSnapshot` 透传；`parseProposalSnapshot` 形状校验（op/tableKey/mutationId/patch 逐项，非法 400）；chat-manager 快照 restore + prompt pending 变体接线 + done 携带 proposal（未落库有待审时下发、提交失败时保留待审内容、committed/drop 清空时不携带）；`terminalAgentRunEvent` 签名扩展。ADR 0019 补记跨请求快照决策。chat.test.ts 20 全绿（新增快照 5 例：确认轮落库 + system prompt 清单断言、下发通道、提交失败保留、drop 清空、非法形状 400）。
