# 表格预设开发进度（供主代理跟踪）

需求：`.scratch/table-presets/spec.md`（已审阅）。实现范围见任务书。

## 状态：实现完成，验证全绿

| # | 阶段 | 状态 |
| --- | --- | --- |
| 1 | 领域调整：空间初始化来源、表格显式顺序、废弃系统表身份 | 完成 |
| 2 | 系统自带预设计算（模板 → 预设结构，含显示策略） | 完成 |
| 3 | 预设模型与库操作（另存/重命名/覆盖/删除/默认/复制） | 完成 |
| 4 | 预设实例化（预设结构 → 空间表/字段行，引用与策略按 Key 重映射） | 完成 |
| 5 | 当前结构捕获（空间 → 预设结构） | 完成 |
| 6 | 原子重建端口 + Dexie 实现（结构/记录/任务/进度/来源单事务） | 完成 |
| 7 | 应用预设服务（停止写入 → 备份 → 重建 → 对话级清理与同步） | 完成 |
| 8 | 设置持久化（表预设库 + 默认选择） | 完成 |
| 9 | 运行时接线（默认预设安装器、重建仓库、事务范围、事务内任务守卫） | 完成 |
| 10 | UI：设置 Tab「表格预设」分组 + 表格页统一规则 | 完成 |
| 11 | 测试（新增 6 个测试文件 + 既有测试更新） | 完成 |
| 12 | 领域文档（CONTEXT.md、ADR 0017、docs/table-presets.md、README） | 完成 |
| 13 | 验证：typecheck / lint / format:check / 全量测试 / 本地 build | 完成（1251 测试全绿） |

## 关键设计决策

- 预设结构用「表 Key + 字段 Key」表达引用与显示策略；实例化时生成新 ID 并按 Key 映射（spec 4.2 / 10.2）。
- 系统自带预设由 `SYSTEM_TABLE_TEMPLATES` 在运行时计算（不落库）——插件升级后仅影响之后初始化的空间（spec 4.1）。
- 首次创建与应用预设共用同一条原子重建路径（`TablePresetApplyService` → `SpaceStructureRebuild.rebuild`，单 Dexie 事务）。
- 旧任务隔离：填表任务提交在同一事务内复检任务行（`running` 才写入）；重建事务删除任务行并替换表/字段身份 → 重建后旧任务无法写入；`stopSpaceWrites` 先于备份（spec 6.3 / AC-12）。
- 初始化来源存空间行（随备份/镜像/克隆携带）；Dexie v5 迁移补 `null`，旧备份文件解码时归一化。
- 数据范围：应用预设清表结构/记录/历史/证据/任务/进度 + 当前对话级宏 + 页面内存问答历史；保留空间身份、绑定、全局设置/视图、预设库、其他对话与空间、通用日志。
- 备份补齐删除范围（spec 6.3）：备份单元在结构/记录/历史/证据之外携带填表任务、楼层进度与对话级宏快照（三项可选集合，缺省=不涉及；镜像不带）。

## 验证记录（最终）

- `pnpm typecheck`：通过
- `pnpm lint`：通过
- `pnpm format:check`：通过
- `pnpm test`：112 文件 / 1251 测试全绿
- `pnpm build`：产物写入 `dist/`（index.js / manifest.json / style.css），未触碰真实 SillyTavern 目录（未运行 sync / watch / st:link / deploy）

## 新增测试文件

- `src/features/table-presets/preset-model.test.ts`：设置合并、预设库操作（AC-01/03/04/05/06）
- `src/features/table-presets/preset-instantiation.test.ts`：系统预设实例化、引用/策略映射、捕获往返（AC-02/05/16）
- `src/features/table-presets/table-preset-apply-service.test.ts`：首建来源、应用重建与清理、重初始化、停止写入、中途失败回滚、同步失败回报、对话切换守卫（AC-08/09/13/14/15）
- `src/ui/settings/table-preset-manager-model.test.ts`：预设行/预览/来源标签/应用与确认文案（AC-07/09/10）
- `src/ui/settings/table-preset-manager.test.tsx`：设置分组冒烟（三分区、只读系统预设、无空间置灰、确认框初始不渲染）
- 既有测试补充：`fill-task-service.test.ts`（重建后旧任务无法写入，AC-12）、`backup-codec.test.ts`（来源往返、旧文件归一化、任务/进度校验，AC-17）、`space-transfer.test.ts`（导出单元带任务/进度/宏）、`space-import.test.ts`（导入写回对话级宏）、`memory-backup-repository.test.ts`（任务/进度随单元携带与克隆、v5 迁移）、`chat-space-manager.test.ts`（克隆保留来源，AC-18）、`runtime.test.ts`（默认预设初始化 + 应用预设 + 对话级宏清除，AC-19）

## 残留风险

1. 确认框的交互路径（备份取消/失败保留确认框、重复点击防抖）只有静态渲染测试与纯模型测试覆盖：仓库当前测试为 SSR 渲染（无 jsdom），未引入新的测试环境。
2. Dexie v5 迁移逐行写回旧空间/表格；表行很多的老库首次打开会有一次性迁移开销。
3. 旧备份文件的表格顺序按单元内数组顺序补齐（历史导出按 id 排序），这是旧文件的既有顺序，不重排序。
4. 应用预设期间切换对话时只操作原空间，并跳过新对话的对话级宏清理（按 spec 要求回报，不触碰新对话元数据）。
5. 备份单元新增的可选集合（任务/进度/宏）在文件层面变大；对话文件镜像刻意不带（保持既有恢复语义与体积）。
