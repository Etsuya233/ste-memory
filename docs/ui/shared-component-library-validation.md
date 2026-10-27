# 公共组件库第 1、2 步验收

日期：2026-10-27。实施分支：`codex/shared-ui-plan`。本轮由三位 Sol 6.1 Medium 分别负责构建与样式、组件与包消费、预览与浏览器验证，主代理整合、复核并完成最终验收。范围对应[公共组件库方案](./shared-component-library-plan.md)的前两步；代码位于 `shared-ui/` 独立 workspace，本地包名暂定为 `@ste/ui`，未发布远端依赖。

下文先保留最初 Nova / iOS 26 的验收结果与体积；最新默认基线已按用户要求改为 Luma，追加验证见本文末节。

## 结果

| 验收项               | 结果与证据                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 开发与构建骨架       | pnpm 独立安装；Vite 源码预览；输出静态 ESM、完整声明、预编译 CSS 与本地字体。React / React DOM 为 peers，CSS 声明副作用            |
| 最小组件             | UIRoot、Button、Input、Dialog、Select 及其必要组合接口；Nova / iOS 26 的浅深色雏形可运行时切换                                     |
| 构建可复现与失败处理 | 相同输入两次构建的所有 dist 文件摘要相同；三类非法选择器、layer、三类未处理全局资源被拒绝；失败保持旧 scope 与 CSS 配套            |
| 干净包消费           | 真实 tgz 在系统临时目录安装；使用 STE 当前 React / React DOM 19.2.8，严格声明检查通过，各只有一份运行时；未借用开发 workspace 文件 |
| Tree shaking         | 最小 UIRoot + Button + Input 页只保留这组组件与 scope 模块；Dialog / Select 及其原语代码未进入最终 JS；无运行时外部 imports        |
| 独立浏览器           | Chrome 156.0.8078.48，24 项断言全部通过；两个独立 bundle 各含 React、React DOM、Base UI；双版本正反加载结果一致                    |
| 真实 ST              | SillyTavern 1.18.0、release、`51ad27fb8`，Chrome 156.0.8078.48，13 项断言全部通过                                                  |
| 实时样式开发         | 修改 CSS 后 scope 与实际样式同步更新；非法 layer 显示 Vite 错误，修正后恢复原 scope 和样式                                         |
| 类型与格式           | 公共库、playground 的 TypeScript 检查通过；手写文件执行 Prettier 检查，生成文件与原始上游基线单独保留                              |

独立浏览器与 ST 验证均覆盖：Dialog 内打开 Select、受控选择与禁用选项、主题和公开覆盖值同步到实际浮层样式、输入值与焦点保留、Escape 分层关闭、Tab 焦点约束、双 bundle 重叠模态、滚动锁恢复，以及打开浮层时卸载 root。ST 样例使用官方 `Popup` 原生 dialog，通过同源浏览器路由加载测试产物，没有部署或替换 STE Memory，也没有创建角色、聊天或写入业务设置。fixture 的页面错误和资源失败均为零。

双版本样例使用不同样式输入构建：按钮下边框分别为 2px / 4px，同时包含需要隔离的 `@property`。测试先确认差异存在，再比较正反加载顺序下的 computedStyle；同页两个主题之外，额外检查了实际依赖副本之间的协作。

## 体积记录

以下均为本轮最小控件范围的实际字节数。公共库 ESM 的数值未计其外置依赖；消费者 JS 包含 React、React DOM 和实际用到的 Base UI 代码，不能直接当成公共库的增量成本。

| 产物                               | 原始字节 |          gzip 字节 |
| ---------------------------------- | -------: | -----------------: |
| 公共库 ESM JS 合计，不含 sourcemap |   10,705 | 未按多文件简单相加 |
| 两套风格 CSS                       |   15,932 |              2,907 |
| 本地 Geist Latin 可变字体          |   29,400 |       WOFF2 已压缩 |
| 最小消费者整页 JS，minified        |  224,435 |             71,603 |

CSS 包含两套风格，不随 JS tree shaking 自动按控件裁剪。后续增加组件、完整主题和状态后，应重新测量。

## 复现与证据

在 `shared-ui/` 中顺序运行，避免同时执行多个浏览器和构建：

```sh
pnpm install --frozen-lockfile
pnpm verify:build
pnpm typecheck
pnpm verify:package
pnpm build:fixtures
pnpm verify:browser
pnpm verify:st
pnpm format:check
```

实时更新验证需要先运行 `pnpm dev`，再运行 `pnpm verify:hmr`；非默认端口通过 `STE_UI_DEV_URL` 指定。本轮预览使用 `http://127.0.0.1:8803/`。浏览器路径及宿主地址可用 `CHROME`、`ST_URL` 指定。内存紧张时按顺序执行，构建进程可设置 `NODE_OPTIONS=--max-old-space-size=1024`，只保留一个测试浏览器。

本轮本机原始证据保存在系统临时目录，生成物不提交 Git；其他机器可用上述脚本重新生成：

- 浏览器 JSON 与截图：`%TEMP%/ste-ui-acceptance-1793085461587/`。
- ST JSON、官方 Popup 和 Dialog → Select 截图：`%TEMP%/ste-ui-acceptance-1793085476781/`。
- 最终包消费报告：`shared-ui/artifacts/package-verification.json`；tarball 与干净消费者位于该报告记录的临时目录。
- 最终构建 scope：`ste-612697e0d8b5`；完整 dist 摘要：`5c81296e2d33520b453b808413c591cf9d0ba5b7059f49390446c2cb9668379b`。

## 验证边界与后续工作

ST 会在启动期间更新主题自定义属性，且可能已有其他 Popup。宿主测试等待 app-init 完成，比较 body/html 的普通内联样式以验证滚动锁，并检查本次创建的 Popup 被移除；独立浏览器仍严格比较完整内联样式。Base UI 的焦点 guard 在下一动画帧重定向焦点，Tab 断言通过最多 1 秒的条件等待检查稳定结果，不使用固定延时。

Nova 原始生成文件、配置、版本、许可与本地适配差异保存在 `shared-ui/packages/ui/upstream/base-nova/`。本轮保留了中性色令牌与主要默认尺寸，尚未认证完整像素一致性；复合状态与全部几何细节在第 3 步继续对照。iOS 26 当前只覆盖最小控件，其他组件、完整材质、响应式与对比度验收也属于第 3 步。

尚未实测 iOS Safari 真机、Firefox、浏览器最低版本和其他 ST 版本/主题/插件组合；当前结果不能推广为这些环境已通过。第 4 步再迁移一个真实业务设置页，验证跨仓库日常联调与手机体验。正式独立仓库、包名与发布渠道仍需后续确定。

## Luma 默认基线追加验证（2026-10-27）

按用户最新要求，`UIRoot` 默认 `appearance="luma"`，Nova 和 iOS 26 作为可选风格。新增组件和页面后续以 Luma 为开发基线，iOS 26 的主题调整继续暂缓。未指定 appearance 的现有调用会采用新默认值；需要保留原外观的调用可以显式设置 `appearance="nova"`。库不读写或迁移插件外观设置。

通过 shadcn 4.22.1 CLI 取得 `base-luma` 原始组件与配置，保存在 `shared-ui/packages/ui/upstream/base-luma/`。Luma 样式单独定义，使用本地 Inter Latin 5.3.0、36px 默认控件、较大圆角和更舒展的浮层间距；原有 Nova、iOS 26 及基础 CSS 文件未改动。新增字体与既有 Geist 均参与构建摘要并按 scope 改名。

在相同 Chrome / ST 环境下，独立浏览器 26 项、真实 ST 14 项断言全部通过；额外验证未传 appearance 时的 Luma 默认值、三种风格各自的尺寸/字体，以及 Luma Dialog → Select 在浅深色切换时保持打开状态。类型检查、可复现构建、非法样式拒绝和干净消费者包安装均通过；React 19.2.8 消费者仍只有一份 React / React DOM，未使用的 Dialog / Select JS 仍被裁剪。

当前三风格 CSS 为 20,872 字节，gzip 3,347 字节；Inter WOFF2 为 48,256 字节，Geist WOFF2 为 29,400 字节。最小消费者 minified JS 仍为 224,435 字节，包含 React / React DOM，不能视为公共库的增量成本。

追加原始报告位于 `%TEMP%/ste-ui-acceptance-1793088474591/browser.json` 和 `%TEMP%/ste-ui-acceptance-1793088508495/st.json`，同目录保留截图。构建 scope 为 `ste-62c252cdc53f`，dist 摘要为 `054db9a31297f30d16126bea6a9e889da2b98c059349713d1bc676af59077d49`。完整控件覆盖与像素级对照仍在后续第 3 步推进；平台验证边界沿用上文。

## 上游源码保留验证

Luma 基线提交后，已在独立入口完成 Button + Dialog 的原始源码、变量桥接、自动扫描和构建隔离验证，生产组件尚未迁移。原始源码指纹、原生 CSS 层叠对照、双 bundle 与真实 ST 结果见[专项记录](./upstream-components-proof.md)。
