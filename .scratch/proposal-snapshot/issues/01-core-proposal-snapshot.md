# 01 — core：ProposalSnapshot 类型 + ProposalState.restore + prompt 变体

**Type:** task

**What to build:** 提案快照的领域侧支撑（spec 决策 1/5/6/9）。

- `tools/proposal/proposal-state.ts`：
  - 新增 `ProposalState.restore(operations)`（静态或实例工厂）：重建 operations 数组，计数器按现有最大 mutationId（M\*）与 tempId（tmp:\*）继续递增，`submitted = false`；返回可继续 mutate/drop/submit 的实例。
  - 导出 `summarize`（当前为模块私有），供 prompt 渲染待审清单复用。
- 新增并导出 `ProposalSnapshot` 类型：`{ readonly operations: readonly ProposalStateOperation[] }`（JSON 可序列化，`MemoryFieldValue` 已满足）。
- `prompt-composer.ts`：`composeInteractiveProposalAgentSystemPrompt(digest, pending?)` 增加可选第二参数——存在待审操作时，流程改为「先向用户陈述待审清单（逐条渲染 `M1 update …` 格式，复用 summarize）→ 用户明确同意后直接 submit_proposal；用户放弃时用 drop_mutate 全部丢弃后再结束；用户要求调整则继续 mutate/drop」；无 pending 时行为与现状完全一致（现有测试不回归）。
- `agent/index.ts` 公开导出 `ProposalSnapshot`。

**Status:** resolved

**验收:** core 测试全绿：restore 单测（计数器续接、覆盖/drop 语义、空操作、restore 后 submit 全链路）；prompt 组合器带/不带 pending 各测（带 pending 时包含清单渲染，且不再要求重新 mutate 构建）；`ProposalSnapshot` 可 JSON round-trip。

## Answer

已实现：`ProposalSnapshot` 类型 + `ProposalState.restore`（operations 原样恢复、mutationId/tempId 计数器按最大值续接、未提交态）+ `summarize` 导出；`composeInteractiveProposalAgentSystemPrompt(digest, pending?)` 待审清单渲染与「陈述清单 → 同意直接提交；放弃 drop 全部」流程分支；ProposalAgent 增加 `initialState` 注入点（跨请求恢复的支撑，填表任务不传时行为零变化）；agent/index 与 tools/index 导出 `ProposalSnapshot`。core 130 测试全绿。
