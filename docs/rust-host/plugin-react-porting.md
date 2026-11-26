# 插件 React 界面开发指南

插件的界面一半使用 React 18.3.1 编写。`@ftai/plugin-sdk` 与 `@ftai/plugin-host-api` 2.x 已发布至 npm `latest`（`next` 停在旧版），安装时写明主版本 `@2`。

## 正式入口

| 需求 | 入口与规则 |
|---|---|
| 宿主插件、工具、remote | `@ftai/plugin-sdk/host`、`/remote`；两半只共用 JSON 类型 |
| React 组件与窄操作 | `/app` 具名导出，实现在应用行 `@ftai/client-app` |
| 功能插槽与私有文案 | `/features`、`ctx.ftaiFeatures` |
| React / ReactDOM | 18.3.1，由 `@ftai/client-react` 提供五个共享模块，插件不得打包第二份 |
| 构建预设 | `tsconfig.host.json`、`tsconfig.client.json`、`defineClientConfig`（`@ftai/plugin-sdk/vite`） |
| 一方插件身份、账号等 | 内部 SDK `@ftai/plugin-sdk-internal/app`，不发布，不可作为第三方依赖 |

不要引用应用源码或复制内部声明。完整成员与 props 以 [公开 SDK](../../packages/plugin-sdk/src/app.ts)、[插槽类型](../../packages/plugin-sdk/src/features.ts) 与 [插件契约表](plugin-contract.md#应用的组件与接口) 为准。

## 新建与构建

从 [正式模板](../../packages/plugin-sdk/template/DEVELOPMENT.md) 起步：

```bash
npx --package=@ftai/plugin-sdk@2 ftai-create-plugin ./hello-plugin --name @acme/hello-plugin
cd hello-plugin
pnpm install
pnpm build
```

模板构建按顺序运行宿主 `tsc`、`ftai-plugin-remote`、客户端 `tsc` 与 Vite。界面产物为单文件启动壳 factory `lib/client.js`；remote 调用描述由 `ftai-plugin-remote` 生成，无需手写或调用已废除的 `$mount`。

```tsx
import { Button, useMessages } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'

export function Greeting({ messages }: { messages: MessageScope }) {
  const { t } = useMessages(messages)
  return <Button>{t('greeting.label')}</Button>
}
```

- `ftai.client.external` 声明引用到的 `@ftai/client-app` 与 `@ftai/client-react`（应用仅提供这两行，引用其他行将被门禁以 `plugin_client_unavailable` 拒绝）。
- 客户端打包进 `lib/client.js` 的第三方依赖写入 `devDependencies`，由 Vite 预设记录在 `lib/client.packages.json` 供许可清单使用。

## 关键开发约定

1. **状态与文案隔离**：状态在每次 `apply(ctx)` 内创建，通过 `ctx.ftaiFeatures.createMessageScope` 注册中英文私有消息作用域，使用作用域导出的 `t` / `n` / `d`，与核心和其他插件隔离。
2. **窄操作 Hook**：导航与通知使用 `useFeatureActions`、`useShellNotice`，侧栏标签使用 `useSidePanel`，快捷键使用 `useAppShortcut`；设置页必须组合 `SettingsPage`、`SettingsGroup`、`SettingsRow` 并遵循 [UI-STYLE-GUIDE.md](../specs/UI-STYLE-GUIDE.md)。
3. **Remote 调用与代际安全**：通过 `ctx.inject(['remote.<命名空间>'], …)` 等待后端就绪后调用；组件卸载不会自动撤销已发命令，异步返回须按激活代际丢弃过期结果。
4. **生命周期清理**：所有注册、样式与订阅挂在 `ctx` 上，组件内监听器与计时器由 React `useEffect` cleanup 释放。应用或 SDK 换代时加载器会联合热替换依赖它的插件；宿主侧改动需重启开发版。

## 验收要点

- 开发与生产构建均为单 factory；共享五模块无第二份 React，`lib/client.packages.json` 无多余运行时；
- 通过真实插件入口验证安装、升级、停用、启用与卸载：设置页、Markdown 卡片与文案即时出现/撤销，中英文切换无需重启；
- 在 pending remote / 偏好读写期间撤销并重新启用同 id 插件，旧代际回调不污染新状态；
- 宿主冷启动与安装统一校验 `ftai.client.external` 仅包含 `@ftai/client-react` / `@ftai/client-app`，不满足时返回结构化 `plugin_client_unavailable` 且不删包、配置与会话。
