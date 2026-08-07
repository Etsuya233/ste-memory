# 提案快照跨请求回传（交互式填写状态保持）

Status: 已确认

## 背景

ADR 0019「边栏交互式填写」的验收路径存在一处断链：填写模式对话中，模型调用 `mutate` 构建提案 → 陈述变更并询问用户 → **run 结束**（未 submit，无提交）→ 用户回复「确认」→ **新请求**。

由于每次聊天请求都是无状态服务端（每请求新建 ProposalAgent，`ProposalState` 是每 run 一个内存实例，见 `proposal-agent.ts`），第二轮请求里：

- 提案状态（M1 等 key 级操作）已随上一 run 销毁，`submit_proposal` 编译出空提案 → 报「提案为空」；
- 客户端只回传 user/assistant 文本历史（`chatHistoryMessages` → `toAgentMessages`），工具调用参数/结果不回传，模型无法精确重建 patch、tempId、expectedRevisionId；
- 结果：用户确认后无法应用任何数据，交互式填写不可用。

根因：提案状态生命周期 = 单次 run，而「确认」发生在下一个 run，中间没有任何跨请求状态传递通道。

## 方案

复用现有「无状态服务端 + 客户端回传」模式：**提案状态由服务端生成（唯一事实源），run 结束时以快照形式下发，前端存储，下一请求随 body 回传，服务端 restore 后继续**。前端只做状态搬运，不参与生成。

## 已确认决策

1. **快照内容 = `ProposalState.operations`（key 级操作数组）**，纯数据、JSON 可序列化（tableKey/recordId/tempId/expectedRevisionId/patch，patch 值为 `MemoryFieldValue`）。不存 `submitted`/`frozenProposal`（提交即终态）；不存编译后 id 级提案（compile 是纯函数，restore 后现编，存 id 级反而在表结构变化时失效）。
2. **下发通道**：`done` 事件扩展携带 `proposal?: { operations: [...] }`——run 结束时存在未提交操作则携带（提交失败时也携带，供重试）；提交成功 / 无待审操作时不携带。客户端在 done 时整体覆盖本地快照：有则存、无则清（无待审操作即清除，无需显式空数组）。
3. **回传通道**：`ChatBody` 加可选 `proposalSnapshot`，结构校验失败 400（与 messages 同风格）。
4. **前端存储**：按（空间 × 模式）存 localStorage（key 与 `ste-memory.llm-config` 同风格），刷新不丢；切空间/切模式各自独立。
5. **重建**：`ProposalState.restore(operations)` 新方法——重建 operations 与计数器（mutationId / tempId 按现有最大值继续递增），`submitted = false`。**提交管线零改动**：`submit_proposal` 照旧 compile + validate + preview 全套重跑 → 客户端篡改快照无特权（校验兜底），多 tab 并发由 `expectedRevisionId` 乐观校验兜底。
6. **模型感知**：`composeInteractiveProposalAgentSystemPrompt` 增加可选第二参数（待审操作清单）；存在快照时流程改为「先向用户陈述待审清单 → 用户同意直接 submit_proposal；用户放弃用 drop_mutate 全部丢弃；用户调整则继续 mutate/drop」。清单渲染复用 `ProposalState` 的 summarize 逻辑（导出复用）→ **用户审核的内容 = 提交的内容**。
7. **快照生命周期**：客户端在每次 run 结束后用 `done.proposal` 整体覆盖本地快照——committed → 覆盖为空（清除）；failed → 保留原快照（可重试）；无 commit 但有待审 → 保留（仍是待审态）；空数组 → 清除。
8. **与 ADR 0009/0019 的关系**：不落库，不是「持久化待审提案」（ADR 0009 非目标维持）；提交仍走 ADR 0009 单一管线，快照是 state 的传输形态而非第二套草稿。**修订 ADR 0019** 补记跨请求状态传递决策。
9. **协议类型命名**：`ProposalSnapshot`（core 定义，api/web 复用）；不新增 SSE 事件类型（复用 done）。

## 非目标

- 服务端持久化待审提案（方案 B：DB/内存按 spaceId 存，需修订 ADR 0009 与生命周期管理，留作"跨设备继续填表"的后续升级）
- UI 硬闸门（run 暂停/恢复，ADR 0019 非目标维持）
- 多设备/多 tab 同步（本地单用户实验，乐观并发校验兜底）

## 结构

```
core/src/memory/application/agent/
├── tools/proposal/proposal-state.ts   # + ProposalState.restore(operations)；导出 summarize
├── prompt-composer.ts                 # + composeInteractiveProposalAgentSystemPrompt(digest, pending?)
└── index.ts                           # + 导出 ProposalSnapshot 类型
apps/api/src/
├── application/ports/chat.ts          # PreparedChat + proposalSnapshot
├── adapters/inbound/http/chat/routes.ts  # parseChatBody 解析 proposalSnapshot（400）
├── application/chat/chat-manager.ts   # restore + done 携带快照
└── application/agent-events.ts        # done 事件 + proposal 字段（terminalAgentRunEvent 签名扩展）
apps/web/src/
├── api/chat.ts                        # ChatEvent.done.proposal + streamChat 参数
├── query-chat-state.ts                # done 分支快照提取（或面板内联处理）
└── components/AgentChatPanel.tsx      # localStorage 存取、发送回传、done 覆盖
```

## 验收路径（手动）

1. 填写模式：用户「把 X 改成 Y」→ 模型 mutate + preview + 陈述询问 → run 结束，done 携带 proposal 快照 → 前端存入 localStorage。
2. 用户回复「确认」→ 请求携带快照 → 服务端 restore → 模型直接 submit_proposal → 自动落库 → done 携带 committed → 前端清除快照 → 点「刷新表格」看到新数据。
3. 中途刷新页面 → 快照仍在 → 继续「确认」流程仍可提交。
4. 用户回复「算了」→ 模型 drop 全部 → done 携带空快照 → 前端清除，无提交。
5. 失败路径：提交失败 done 携带 commit failed → 快照保留，用户重试。
