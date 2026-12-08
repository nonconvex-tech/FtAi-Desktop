# @ftai/plugin-sdk

**FtAi-开源金融终端**（FtAi Desktop）插件 SDK：提供插件模板与生成命令、插槽与应用接口的类型、编译选项、前端构建预设和 remote 产物生成。SDK 的版本号就是插件契约的版本号。它只在开发和构建时使用，请写进插件的 `devDependencies`。

插件前端用 React，需要 FtAi Desktop 0.14 及以上。

## 快速开始

```bash
npx --package=@ftai/plugin-sdk@2 ftai-create-plugin acme-hello --name @acme/hello
cd acme-hello
pnpm install
pnpm build
```

生成的项目同时包含插件后端和插件前端，带工具、remote、Markdown 卡片、设置页和本机偏好的示例。构建后发布到 npm，即可在 FtAi 的「设置」→「集成」→「插件」中按包名安装。

手动安装时请写明版本：`pnpm add -D @ftai/plugin-sdk@2`。

## 入口

| 入口 | 用途 |
|---|---|
| `@ftai/plugin-sdk/host` | 插件后端的接口，包括建会话、发消息、取消的 agent 句柄（2.1 起） |
| `@ftai/plugin-sdk/remote` | remote 结果、命名空间及类型扩充 |
| `@ftai/plugin-sdk/app` | 应用提供的 React 组件与窄操作，全部具名导出 |
| `@ftai/plugin-sdk/features` | 插槽类型、私有消息作用域、`ctx.ftaiFeatures` |
| `@ftai/plugin-sdk/tokens` | 公开设计 token |
| `@ftai/plugin-sdk/vite` | 前端构建预设 `defineClientConfig` |
| `tsconfig.host.json` / `tsconfig.client.json` | 后端与前端的编译选项 |

## 命令

| 命令 | 用途 |
|---|---|
| `ftai-create-plugin <目录> --name <包名> [--id <插件 id>] [--sdk <版本范围>]` | 生成同时带后端和前端的插件 |
| `ftai-plugin-remote` | 在后端 `tsc` 之后生成 remote 调用描述 |
| `ftai-migrate-plugin [包目录]` | 把旧写法迁到 2.x：后端与 remote 直接改写，同步读取自动加 `await`，其余插入 TODO；Vue 前端要手工改成 React |

## 前端约定

```tsx
import { Button, useMessages } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'

export function Example({ messages }: { messages: MessageScope }) {
  const { t } = useMessages(messages)
  return <Button>{t('action.label')}</Button>
}
```

应用组件从 `/app` 具名引用，单测需要时自备替身；功能通过 `ctx.ftaiFeatures` 注册。`package.json` 的 `ftai.client.external` 要声明 `@ftai/client-app` 和 `@ftai/client-react`。React 和 ReactDOM 固定为 18.3.1，由应用共享，不要自行打包或另建 root；`cordis` 同样由应用共享。引用 Vue 会在构建时报错。

注册、文案订阅和持久资源挂在 `ctx.effect` 上，组件资源用 effect 清理。插件停用、卸载或热替换时，应用会撤下插槽，插件自己释放资源。

## 文档

完整的开发文档见 <https://ftai.chat/desktop/docs/plugins/>，从旧版插件迁移见其中的「移植指南」。
