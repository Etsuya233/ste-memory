# 边栏交互式填写：自动落库 + prompt 级提交确认

右侧边栏 Agent tab 新增「填写」模式：复用表格填写 Agent 的提案工具集（query_records + mutate + proposal_preview + drop_mutate + submit_proposal），由聊天宿主在 run 结束后自动提交冻结提案（revisionSource 记 "agent"）；「提交前征得用户明确同意」通过交互式 system prompt 指令约束，而非 UI 硬闸门。

选择 prompt 软闸门的原因：聊天本身已是预览与确认的界面——proposal_preview 展示差异、mutate 即时校验、用户在场逐轮确认，ADR 0009「预览与提交同一管线」继续成立；自动落库避免引入 run 暂停/恢复机制与待决状态（ADR 0009 明确不做持久化待审提案）。本地单用户实验接受软闸门的失效风险（模型可能不遵守指令直接提交），UI 硬闸门留作后续加固方向。

工具定义与 Agent 解耦：5 个工具工厂移入 agent 子层 `tools/` 子包（query/ 与 proposal/ 按域分目录），Agent 类只做薄装配；后台填表任务与边栏交互式填写共享同一管线与工具，行为不变。

## 补记（2026-08）：跨请求提案状态经客户端快照回传

交互式填写的「陈述变更 → 用户确认 → 提交」跨两个请求，而 ProposalState 是每 run 内存实例，确认轮会丢失待审操作。补记决策：提案状态以**快照**形式跨请求传递——run 结束（未落库）时 `done` 事件下发 `ProposalSnapshot`（key 级 operations，纯数据），客户端存储并在下一请求经 `ChatBody.proposalSnapshot` 原样回传，服务端 `ProposalState.restore` 重建后继续。

- 状态生成在服务端（单一事实源）、存储在前端、重建在服务端；服务端仍无状态，**不落库**——ADR 0009「不持久化长期待审提案」维持，快照是 state 的传输形态而非第二套草稿。
- 提交管线零改动：restore 后 `submit_proposal` 照旧 compile + validate + preview 全套重跑，快照无特权（篡改由校验兜底）；待审清单由服务端从快照渲染进交互式 prompt，用户审核的内容 = 提交的内容。
- 快照生命周期：提交成功 / 无待审操作时 `done` 不携带（客户端清除）；提交失败时携带待审内容（客户端保留可重试）。

不选方案：服务端持久化待审提案（需修订 ADR 0009 与生命周期管理）；加密/签名信封（本地单用户实验无暴露面顾虑）。

不选方案：UI 硬闸门（run 暂停/恢复 + pending 待决状态，复杂度高）；持久化待审提案（ADR 0009 明确不做）；为交互式填写另写一套变更管线（违反 ADR 0008/0009 的单一提交路径）。
