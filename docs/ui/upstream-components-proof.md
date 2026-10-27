# 保留上游 Luma 源码的构建验证

日期：2026-10-27。当前 Luma 基线已先提交为 `d98902e`；本轮继续完成 Button + Dialog 的独立验证，并使用原始 Input 检查表单和焦点。生产组件尚未迁移，Nova 和 iOS 风格没有扩展。

## 验证结论

小范围方案可行。Button、Input、Dialog 直接引用 `shared-ui/packages/ui/upstream/base-luma/` 中保存的原始源码，构建前后字节一致，没有逐组件替换工具类或变量名。它们的样式通过统一变量桥接、Tailwind 源码扫描和 CSS 构建处理生成。

浮层适配集中在约 30 行的 `dialog-adapter.tsx` 中：构建时将原始 Dialog 对 Base UI Dialog 模块的导入定向到该模块，保留全部原语，只为 Portal 接入 UIRoot 的作用域、主题和宿主容器。原始组件文件没有改写；实际 Portal 容器由 UIRoot 统一配置。

验证入口在 `shared-ui/fixtures/upstream-preservation/`，独立产物位于被 Git 忽略的 `shared-ui/.upstream-proof/`。它与现有生产组件包分开，不能将本次结果理解为全库迁移已经完成。

## 构建过程

| 步骤         | 做法                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------- |
| 保留源码     | 直接打包已保存的上游 TSX，正常处理依赖和内部 Button 导入，不复制一份手工改写的组件                                |
| 扫描工具类   | 使用 Tailwind 官方 Scanner 从本次组件与展示源码提取候选类，不维护逐项工具类清单；本次得到 246 个候选              |
| 映射主题     | 保留 `bg-primary`、`var(--secondary)` 等上游引用，在根上统一提供 `--primary: var(--ste-primary)` 等语义映射       |
| 编译默认设计 | 使用原始 Luma 的 `@theme`、Tailwind、shadcn 状态变体和动画定义；仅统一接入本地字体与根主题                        |
| 处理 CSS     | 先用标准 nesting 插件展开嵌套规则，再限定作用域，最后用 cascade-layers 插件保留层叠语义并输出无 layer 样式        |
| 隔离全局名称 | 对注册的 `@property`、Tailwind 内部变量、动画与字体名称及其 CSS 引用成对命名空间化；保留 Base UI 的运行时定位变量 |
| 挂载浮层     | 统一 Portal 适配器同步主题与容器，保留 Base UI 的焦点、模态与键盘管理                                             |

原始默认值中已由桥接接管的语义变量会从默认声明中移除，避免它们再次盖过映射。Preflight 仅作用于组件根和后代；`html`、`body`、`:root` 等规则在隔离输出中指向组件根，不向宿主全局注入 reset。

关键验证发现：直接处理 layer 会让部分嵌套 `@supports` 中的半透明颜色失效。先展开标准 CSS nesting，再处理 layer 后，输入背景、危险按钮和焦点环恢复为与原生层叠参照一致的结果。当前流程采用现成 PostCSS 插件处理这些语义，未自行实现 CSS nesting 或 layer 编译器。

## 验收范围

Chrome 156.0.8078.48、SillyTavern 1.18.0 / release / `51ad27fb8` 中完成 15 组检查，全部通过：

- 构建使用原始组件模块，构建前后源码指纹不变；每个独立 bundle 内只有一份 React。
- 干净参照保留浏览器原生 nesting 与 layer；隔离版本的默认、悬停、聚焦、禁用、小尺寸、浅深色和 Dialog 样式与其 computedStyle 一致。
- 两个不同样式输入的独立 bundle 分别保持 2px / 4px 边框，CSS 正反加载顺序不改变结果，根外宿主控件样式保留。
- `h-[53px]`、`rounded-[13px]` 等任意值类自动生成，无需修改构建中的类清单。
- 主题颜色映射生效，内容与 Portal 的字体、圆角、表面颜色同步；切换深浅色保留输入、打开状态和 DOM 实例。
- 常规动画使用隔离后的 keyframe 并正常结束，减少动态效果偏好下保持稳定的样式对照。
- 真实 ST 官方 Popup 中的原始 Dialog 正常打开，Tab、Escape、焦点恢复、双 bundle 模态交接与卸载清理通过；验证组件没有脚本或资源加载错误，无关宿主诊断单独记录。

参照使用同一组件源码、主题桥接和层级接入，只保留原生 CSS 层叠来对照隔离转换。它用于检查构建处理是否改变视觉，尚未覆盖 shadcn 全部组件、状态或官方示例的像素级一致性。

本次原始报告与截图：`%TEMP%/ste-ui-acceptance-1793095710844/`，主要报告为 `upstream-proof.json`。隔离 CSS 为 60,805 字节、gzip 6,822 字节，包含这组组件的扫描结果、局部 Preflight、主题和动画资源；尚未做包体积优化。

## 使用命令

在 `shared-ui/` 中顺序执行：

```sh
pnpm install --frozen-lockfile
pnpm verify:upstream
pnpm preview:upstream
```

验证命令会先做类型检查，再构建并运行独立浏览器与真实 ST 验收。需要本机 ST 服务；通过 `ST_URL`、`CHROME`、`STE_UI_OUTPUT` 配置宿主、浏览器和报告目录，沿用现有浏览器验证的约定。预览默认在 `http://127.0.0.1:8804/`，`?reference` 打开未隔离参照，`?reverse` 反转双版本 CSS 加载顺序。

本轮新增依赖均在 workspace 的 devDependencies 中，供独立验证和构建使用，未加入生产组件包的运行时依赖。既有生产组件包仍完成类型检查和真实 tarball 的干净消费者安装验收。

## 后续边界

下一步可以依据这个结果设计生产构建迁移，减少手写组件 CSS。迁移前仍需明确消费者独立 Tailwind 与库内工具类的混用约定，尤其是 ring、shadow、transform 使用内部变量的组合；本次任意值类在同一构建内编译，未证明任意外部 Tailwind 版本可以直接混用。

部分未来组件可能通过 JS 写入 CSS 变量，或引入新的 Portal 类型。这些运行时引用必须与命名空间规则配套验证，不能只改 CSS 中的名称。新增组件仍须遵守 Tailwind 对静态可检测类名的要求。

当前只验证 Luma 主线。其他浏览器最低版本、iOS Safari 真机、更多组件/浮层类型、完整包体积，以及正式发布流程继续留在后续阶段；本轮不扩展 Nova 或 iOS 外观。

参考：[Tailwind 源码检测](https://tailwindcss.com/docs/detecting-classes-in-source-files)、[PostCSS Nesting](https://github.com/csstools/postcss-plugins/tree/main/plugins/postcss-nesting)、[PostCSS Cascade Layers](https://github.com/csstools/postcss-plugins/tree/main/plugins/postcss-cascade-layers)。
