# 通过 ste-storage 协调记忆快照保存

在 [0034](./0034-host-managed-memory-save.md) 的基础上，Memory 仅将
`steMemory` 和 `steMemoryMirror` 成对交给 ste-storage API v1。普通提交同步发布，
随后释放 SQLite writer，等待本机中断备份尝试。Storage 负责合并保存和报告备份或宿主错误。
普通提交完成不代表文件已写入。Storage 缺失或不兼容时，已绑定空间仍可读取和导出，
暂停初始化、升级及编辑。启用兼容版本后刷新页面。

替换和强制同步要求 Storage 立即请求宿主保存。Memory 继续按固定文件回读并比较两键，
核验通过后才执行确认和旧空间清理。核验失败保留候选，重试沿用原候选。
Storage 的一般同步不会解除 Memory 的候选门控。普通加载仍只读取宿主聊天文件，
同页待核验替换沿用既有门控。

用户选择恢复时，Storage 先保全当前数据。Memory 校验绑定与镜像并迁移，检查宏，
通过原导入流程克隆空间、预检查数据库、停止写入，在激活前复核聊天和恢复授权。
恢复沿用原导入的空间 ID 与辅助清理语义，不还原聊天正文或已清理的辅助数据。
Storage 负责保存反悔副本，与 [0037](./0037-compressed-memory-history.md) 的本机历史各自独立。
