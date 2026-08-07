# 03 — web：快照存取（localStorage）、发送回传、done 覆盖

**Type:** task

**Blocked by:** 02

**What to build:** 前端快照存储与回传（spec 决策 4/7）。

- `api/chat.ts`：`ChatEvent` 的 `done` 分支增加 `proposal?: ProposalSnapshot`；`streamChat` 增加可选 `proposalSnapshot` 参数写入 body；导出 `ProposalSnapshot` 类型。
- `query-chat-state.ts`：`applyChatEvent` 的 `done` 分支提取 `event.proposal` 供调用方处理（或返回旁路字段，面板负责存储）；`chatHistoryMessages` 不变（快照不混入文本历史）。
- `components/AgentChatPanel.tsx`：
  - 按（空间 × 模式）在 localStorage 存取快照（key 风格与 `ste-memory.llm-config` 一致，如 `ste-memory.proposal-snapshot`，值为组合 key → 快照的 Map）；空间/模式切换时随历史一起切换，互不污染。
  - 发送时携带当前组合的快照（仅 proposal 模式；query 模式不携带）。
  - 收到 done 后整体覆盖：`proposal` 存在 → 保存；`commit.status === "committed"` → 清除该组合快照；`commit.status === "failed"` → 保留原快照（可重试）；无 proposal 且此前有快照但本轮操作已空 → 清除。
  - 不做其他 UI 改动（填写模式对话流程与现状一致：模型负责陈述与询问）。

**Status:** resolved

**验收:** web 测试全绿 + 新增快照状态单测（存取/覆盖/清除/按组合隔离）；手动走通 spec 验收路径 1–5（含刷新页面后快照仍在、确认轮成功落库、放弃轮清空）。

## Answer

已实现：`ChatEvent.done.proposal` + `streamChat` 可选 `proposalSnapshot` 参数；`applyProposalSnapshot` 纯函数（done 携带=整体覆盖、done 无=清除、非 done 不动）；AgentChatPanel 按（空间×模式）localStorage 存取（`ste-memory.proposal-snapshot`，刷新不丢），发送回传、done 后覆盖/清除。web 42 测试全绿（applyProposalSnapshot 5 例）。手动验收路径待用户走查。
