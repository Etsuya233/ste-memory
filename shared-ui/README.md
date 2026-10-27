# 公共 UI：Luma、Nova 与 iOS 26

这是可独立安装和构建的 pnpm workspace，暂定包名为 `@ste/ui`。目前完成范围对应[公共组件库方案](../docs/ui/shared-component-library-plan.md)的第 1、2 步：开发与打包骨架、最小控件，以及宿主接入和隔离验证。完整主题、其余组件和业务设置页迁移在后续步骤进行。

目录先保存在 STE Memory 的工作分支中，后续可以整体拆为独立仓库。它不依赖插件运行时，包名与发布渠道可在正式发布前调整。

当前开发约定（2026-10-27）：以 Luma 为唯一的近期开发与验收主线，覆盖浅色与深色。Nova、iOS 26 保留现有实现，暂不扩展其他预设或 iOS 风格，新组件无需为这些风格补齐外观。后续维护方向是尽量沿用原始 Luma 组件源码，将语义变量映射、样式隔离和必要的 Portal 适配集中处理；Button + Dialog 的独立构建验证已完成，生产组件尚未迁移，当前状态以验收记录和下述验证说明为准。

## 开发

使用 Node.js 24 和项目固定的 pnpm 版本，在本目录执行：

```sh
pnpm install
pnpm dev
```

预览在同一文档中展示独立消费者的 Luma / Nova / iOS 26、浅色 / 深色、输入和嵌套浮层。开发预览用于验证组件与接入约定，iOS 风格仍是最小控件的雏形。

```sh
pnpm typecheck
pnpm build
```

组件源码由 Vite 监听；修改库 CSS 会重新构建配套作用域并刷新预览。CSS 编译失败会显示错误，修正后可继续预览。构建只接受有隔离约定的 CSS：未处理的 layer、字体、全局属性注册及其他全局资源会直接报错。

库输出 ESM、类型声明和预编译 CSS。React / React DOM 为 peer dependencies；消费者自己的打包工具将运行时代码打入插件产物。字体及其他资产随包提供，不请求运行时 CDN。消费者无需用 Tailwind 扫描公共库源码。

## 上游源码保留验证

独立样例直接使用保存的上游 Luma 源码，通过统一变量映射、Tailwind 扫描与构建隔离接入宿主。Dialog 的 Portal 接入集中在一个适配模块中。执行 `pnpm verify:upstream` 完成构建、样式参照和真实 ST 验证；再执行 `pnpm preview:upstream` 可在 8804 端口查看样例。

此验证尚未替换生产组件，详细结果与边界见[验证说明](../docs/ui/upstream-components-proof.md)。新增依赖仅用于 workspace 内的构建和验证。

## 接入

省略 appearance 即使用 Luma；设置 `appearance="nova"` 或 `appearance="ios26"` 可切换到保留的风格。

```tsx
import { UIRoot, Button, Input } from "@ste/ui";
import "@ste/ui/styles.css";

export function SettingsPreview() {
  return (
    <UIRoot tone="light">
      <label htmlFor="connection-name">连接名称</label>
      <Input id="connection-name" defaultValue="默认连接" />
      <Button>保存</Button>
    </UIRoot>
  );
}
```

`appearance` 默认为 `luma`，可取 `luma`、`nova`、`ios26`，`tone` 可取 `light`、`dark`。设置由消费插件持有，库不读写 ST 设置。主题切换更新作用域及变量，保留组件实例、输入和打开状态；几何变化可能调整滚动偏移。

`themeOverrides` 可按色调覆盖字体、基础圆角、页面/表面/主操作的背景与文字颜色，以及焦点色。背景和文字成对配置。相同配置同步应用到浮层，根的布局 className 与 style 仅作用于内容根。自定义配色需要由使用者验证对比度。

浮层沿用 Base UI 的上下文、Portal 和模态管理。默认挂到所属 document.body；在 ST 原生模态窗口内，给 `portalContainer` 传入该窗口内已连接的合法容器。增加 z-index 无法绕过浏览器的 top layer 与 inert 约束。不要嵌套 UIRoot，也不要把浮层挂入另一个 document。

宿主窗口关闭时，先卸载对应 React root，再移除挂载容器。库在配置与渲染时检查容器有效性；它不持续观察宿主是否绕过 React 手工删除了 DOM。

## 验证命令

以下命令在本目录顺序运行，避免同时启动多个构建和浏览器：

```sh
pnpm verify:build
pnpm typecheck
pnpm verify:package
pnpm build:fixtures
pnpm verify:browser
pnpm verify:st
pnpm format:check
```

`verify:build` 检查可复现构建、非法选择器与未处理全局资源，以及失败构建保持旧 JS/CSS 配套。`verify:package` 会生成真实 tarball，在系统临时目录内安装干净消费者并检查类型、tree shaking 和本地字体，可能需要访问包仓库。

`build:fixtures` 生成两个分别包含 React、React DOM 和 Base UI 的独立 bundle，样式输入有刻意设置的尺寸差异。`verify:browser` 检查正反加载顺序和交互；`verify:st` 默认访问 `http://127.0.0.1:8000`，通过浏览器路由在 ST 官方 Popup 内挂载样例，不部署插件、不写业务数据。可用 `ST_URL`、`CHROME`、`STE_UI_OUTPUT` 指定宿主、浏览器和报告目录；默认浏览器路径是 Windows 的 Chrome 安装路径，其他环境需要设置 `CHROME`。

实时样式验证另外运行：先启动 `pnpm dev`，再执行 `pnpm verify:hmr`。预览地址变化时通过 `STE_UI_DEV_URL` 指定。该脚本会临时修改并最终还原基础样式，运行时不要同时编辑该文件。

## 发布与验证边界

本轮仅进行本地打包和干净消费者安装验收，不发布 npm，不替换现有插件页面。两个独立插件仍各自携带打包后的 React 和组件依赖，公共库统一其维护来源。

JS 支持由消费者 tree shaking；CSS 同时包含三个风格，不随 JS 自动裁剪。样式使用构建作用域，并隔离内部变量、动画与字体等全局名称。修改样式后须同时更新配套 JS 和 CSS。

浏览器环境以 Tailwind v4 的 Chrome 111、Safari 16.4、Firefox 128 为下限参考；每次验收记录实际环境。桌面 Chromium 实测不能替代 iOS Safari 真机验收。实测结果与限制见[第 1、2 步验收记录](../docs/ui/shared-component-library-validation.md)。
