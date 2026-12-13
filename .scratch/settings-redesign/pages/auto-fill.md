# 自动填表 · 全局设置预览

第二版按用户反馈删去常驻解释和重复标题注释。编辑间隔、延迟时才在标题旁说明计数方式和零值含义。关闭时不显示触发摘要，提醒与自动模式只保留一行动态说明。展开隐藏设置后提示如何恢复已有隐藏楼层。320、390、1366 px 下聚焦延迟输入框均未导致后续控件位移。

原版与新版使用相同的初始设置、内存服务和保存逻辑。宽屏左右对比，窄屏可切换，各自保留预览状态。地址为 http://127.0.0.1:18847/compare.html 。单独打开新版用 /auto.html#after，原版用 /auto.html#before。

全局模式关闭时，个别对话仍能启用自动填表，继承未覆盖的全局字段。因此保留触发间隔和延迟输入，允许展开批次、重试及隐藏设置。延迟按最新 AI 楼层计算，用户和 AI 均计数。仅在自动模式且整次填写成功并保存后执行自动隐藏。更改全局设置不清空已有的对话覆盖。

新版复用 PageSection、Tabs、Field、Input、Collapsible、SwitchField 和 SettingsEditor。精简版已提交 67c00fa。对比页从 5a0f4ff 读取旧表单，右侧使用当前源码。79 项测试、verify-auto-fill、verify-connections、类型检查、源码 ESLint 与生产构建通过。

390 × 844 下，内容区可用高度为 594 px，原版滚动高度 942 px，新版默认折叠时为 594 px。已检查 320 px、390 px 及桌面，验证模式切换、数值说明更新、0 值、非法重试拦截、切换对话保留全局草稿、保存后重进和放弃修改。

从仓库根目录执行以下命令重新生成预览。若 18847 服务还在运行，只执行第一条。

```powershell
node --experimental-strip-types .scratch/settings-redesign/preview/auto-build.mjs
python -m http.server 18847 --bind 127.0.0.1 --directory node_modules/.cache/settings-comparison
```
