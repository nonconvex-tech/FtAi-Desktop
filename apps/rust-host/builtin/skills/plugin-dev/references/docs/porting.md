---
description: 把按插件契约 1.x 编写的插件迁移到契约 2.x（当前为 2.5.0）：迁移步骤、能力声明、改动前后的对照，以及前后端接口的对应关系。
---

# 移植指南

本页写给已经按插件契约 1.x（`@ftai/plugin-sdk@1`）开发过插件的作者。新插件不需要阅读本页，请从[快速开始](./quickstart.md)开始。为 DeepSeek Harness（dsh）开发、没有声明 `ftai.contract` 的插件，请阅读 [DeepSeek Harness 插件的兼容与迁移](./deepseek-harness.md)。

契约 2.x 与 1.x 相比有两项不兼容的变化，本页按当前的契约 2.5.0 编写：

- **插件后端**不再是 dsh 插件，而是运行在 FtAi 插件进程中的 Cordis 插件。写法仍然相近，`apply(ctx)`、服务类、`ctx.on`、`ctx.effect` 和 `inject` 都可以继续使用。主要的改动有三类：同步读取改为异步，可以直接操作的对象改为句柄，内部类型改为 SDK 提供的类型。
- **插件前端**不再使用 Vue，改为 React 18.3.1。Vue 组件需要手工改写，迁移命令不会翻译它们。

没有迁移的插件在 FtAi Desktop 0.14 及以上不会加载。插件包、配置和会话都不会被删除，用户可以卸载插件，也可以在你发布迁移后的版本后升级，恢复使用。侧栏的「插件」页面会根据插件的状态显示不同的提示：

| 插件的状态                                                                     | 「插件」页面的提示                                                                           |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| 没有迁移：只有 `dsh.bundle`、`dsh.client` 和 `ftai.contract`                   | 不是为 FtAi 开发的插件，没有加载                                                             |
| 声明了 `ftai.host`，但 `ftai.contract` 仍是 `^1.0.0`                           | 与当前版本的 FtAi 不兼容，没有加载                                                           |
| 运行了迁移命令，但前端仍是 Vue：`ftai.client.external` 中有 `@ftai/client-vue` | 插件需要当前版本未提供的客户端运行时：@ftai/client-vue，没有加载。请升级插件或联系作者移植。 |

## 迁移之前

契约 2.1.0 起补齐了 1.x 的大部分接口，包括 `ctx.shell`、`ctx.web`、`ctx.commands`、`ctx.skills`、`ctx.credentials`、`ctx.storageDomain`、`ctx.approval` 和 `tools/post-execute`。目前仍然没有的主要是脚本运行时（`ctx.workflowEngine`）和由插件替换内置提供方的接口，见[尚未提供的能力](./reference/host-services.md#尚未提供的能力)。请先对照[后端接口对照](#后端接口对照)，确认插件用到的能力都有对应的写法。依赖了「宿主尚未提供」的服务时，插件在这些能力提供之前无法完整迁移。

主要的变化如下：

| 项目            | 契约 1.x                                                       | 契约 2.x                                                        |
| --------------- | -------------------------------------------------------------- | --------------------------------------------------------------- |
| 后端运行环境    | 后台服务中的 dsh 插件                                          | 插件进程中的 Cordis 插件，所有插件共用一个进程                  |
| 后端依赖        | `@deepseek-ai/cordis`、`@deepseek-ai/dsh-*`，写入 peer 和 dev  | `cordis`、`@ftai/plugin-sdk`，只写入 `devDependencies`          |
| 后端声明        | `dsh.bundle` 和 `cordis.patch.yml`                             | `ftai.host`，同一个包中的其他插件写进 `ftai.plugins`            |
| 前端声明        | `dsh.client`（`platform`、`external`、`inject`）               | `ftai.client`（`entry`、`external`）                            |
| 契约版本        | `"contract": "^1.0.0"`                                         | `"contract": "^2.5.0"`                                          |
| 能力声明        | 无                                                             | `ftai.capabilities`，契约 2.3.0 起                              |
| 读取宿主状态    | 同步                                                           | 异步，需要 `await`                                              |
| 前端框架        | Vue 3 单文件组件，用 `vue-tsc` 检查                            | React 18.3.1 TSX，用 `tsc -p tsconfig.client.json` 检查         |
| 前端共享模块    | `@ftai/client-vue`、`@ftai/client-app`                         | `@ftai/client-react`、`@ftai/client-app`                        |
| Remote 产物     | `ftai-plugin-typert`，`lib/typert.*`，`./typert` 和 `./remote` | `ftai-plugin-remote`，`lib/remote.*`，`./remote`                |
| Remote 命名空间 | 前端调用 `ctx.remote.$mount(remote)`                           | 应用自动提供，前端不需要注册                                    |
| 状态管理        | 打包一份 Pinia                                                 | 每次 `apply` 创建独立的状态，组件用 `useSyncExternalStore` 订阅 |
| 样式            | `<style scoped>`                                               | CSS 文件，类名带插件 id 前缀                                    |
| 图标            | `@tabler/icons-vue`                                            | `@tabler/icons-react`                                           |

## 迁移步骤

### 1. 升级 SDK

```bash
pnpm add -D @ftai/plugin-sdk@2
```

请保留 `@2`，确保升级到契约 2.x 的 SDK。如果项目显式配置了 `minimumReleaseAge`，还要把 SDK 和它的依赖写进 `minimumReleaseAgeExclude`。

### 2. 运行迁移命令

在插件包的目录中运行：

```bash
npx ftai-migrate-plugin
```

这个命令只做可以确定的改写，多次运行的结果相同。

**插件后端：**

- 把 `@deepseek-ai/cordis` 换成 `cordis`。
- 把同名的导出移到 `@ftai/plugin-sdk/host`，`declare module` 的目标也随之更换。
- 删除只为带上类型扩充的 `import type {} from '@deepseek-ai/dsh-…'`。
- 给变为异步的读取加上 `await`，并把所在的函数改为 `async`，例如 `stateOf()`、`appendPluginRecord()`、`ctx.agents.list()`，以及 Agent 句柄上的 `followup()`、`status` 和 `inbox`。
- 去掉 `SessionId(id)` 这类品牌类型的包装，直接使用字符串。
- 给 `ctx.systemPrompt.section()` 和 `context()` 补上 1.x 的默认值（`interpolate: true`，运行环境段还有 `required: false`），因为 2.x 不写时的行为与 1.x 相反。

**插件前端：**

- 把旧的类型引用换成 `cordis` 和 `@ftai/plugin-sdk/remote`。
- 删除 `ctx.effect(() => ctx.remote.$mount(remote))` 和只为它引入的 `./remote`。
- 删除前端对 `@deepseek-ai/dsh-typert-protocol` 错误码表的扩充。

**package.json：**

- 把后端入口写进 `ftai.host`，把 `dsh.client` 换成 `ftai.client`，把 `ftai.contract` 换成当前 SDK 的范围。
- 还没有 `ftai.capabilities` 时，按源码列出用到的能力写进去，见第 4 步。
- 删除 `dsh.bundle`、`./typert` 和 `./client` 导出、`cordis.patch.yml`，以及 peer 和 dev 中的 `@deepseek-ai/*`。
- 把 `./remote` 指向 `lib/remote.*`，把构建脚本中的 `ftai-plugin-typert` 换成 `ftai-plugin-remote`。

命令无法确定的地方不会被改写，而是在所在行的上方插入一条 `// TODO(ftai-sdk-2): …` 注释，写明情况和改法。它只改写 `src/` 下的 TypeScript 源码；手写 JavaScript 的插件只改写 `package.json`，并列出仍然引用旧包的文件，需要按[后端接口对照](#后端接口对照)手工修改。

> [!WARNING]
> **命令成功不代表前端已经迁移**
>
> 发现 Vue 组件时，命令会提示你手工迁移，并保留 `external` 中的 `@ftai/client-vue`，这样未完成迁移的包不会被误加载。

### 3. 处理 TODO 注释

搜索 `TODO(ftai-sdk-2)`，按每一条的说明修改，改完后删除注释。常见的有以下几类：

- **没能自动加 `await` 的地方。** 迁移命令只在能确定的位置加 `await`，在构造函数、数组方法的回调等位置只插入 TODO。请把读取挪到外层的 `async` 函数中。函数改为 `async` 后，同一文件中没有等待结果的调用处也会插入 TODO，其他文件中的调用处需要你自己检查。
- **对象改为句柄。** 事件中的 Agent、会话和工具调用都是句柄，常用字段和 `agent.ctx` 保持不变。读取会话日志改用会话句柄的 `readHeader()`、`readEvents()` 等方法，它们都是异步的。
- **配置。** 插件的配置来自它自己的配置文档（`ctx.settings`），加载时按导出的 `Config` 校验后作为 `apply` 的第二个参数。文档不存在时按 `{}` 校验，没有默认值的必填字段会让插件加载失败。schemastery 仍然可以使用。
- **`session/event` 的监听器。** 宿主不等待这些监听器。加上 `await` 之后，同一个会话的处理可能交错进行，依赖同步执行的「读取、核对、写入」要自己排队。
- **宿主尚未提供。** 这些能力还不可用。依赖相应服务的插件会在加载时失败，提示中写明服务名。

处理完毕后，再做两项清理：

- 去掉不再使用的依赖。`ftai-plugin-remote` 的产物不再需要 `zod`，如果插件自己也不用它，请运行 `pnpm remove zod`。
- 修改 README 和注释中关于 `ftai-plugin-typert`、`cordis.patch.yml` 和 `peerDependencies` 的说明。可以运行 `npx ftai-create-plugin <目录> --name <包名>` 生成一份新模板用来对照。

### 4. 核对能力声明

`ftai.contract` 为 `^2.3.0` 及以上的插件要在 `ftai.capabilities` 中声明用到的敏感能力，否则相应的注册和调用会报 `plugin/capability-not-declared`。迁移命令写入的清单是按源码推测的草稿，请对照[十二项能力](./capabilities.md#十二项能力)逐项核对：删掉没有用到的项，补上从依赖包或动态写法中用到、命令没有认出的项。

1.x 插件常见的对应关系如下：

| 1.x 中的用法                                          | 要声明的能力                                   |
| ----------------------------------------------------- | ---------------------------------------------- |
| 监听 `tools/pre-execute`、使用 `ctx.tools.guard`      | `tools.intercept`                              |
| 监听 `approval/request`                               | `approval.observe`                             |
| 在 `approval/request` 中答复 `allowed-once`           | `approval.observe` 和 `approval.answer`        |
| 监听 `system-prompt/assemble`                         | `prompt.rewrite`                               |
| 监听 `llm/stream`                                     | `llm.rewrite`                                  |
| `ctx.approval.setPolicy`、`ctx.permissionPresets.set` | `permissions.set`                              |
| 切到 `danger-full-access`                             | `permissions.set` 和 `permissions.full-access` |
| `ctx.webServer.register` 等网页路由                   | `web.routes`                                   |
| `ctx.sessionPersistence`、`ctx.sessionQuery`          | `sessions.history`                             |
| `ctx.agentPresets.register`                           | `presets.register`                             |

代答审批和切到完全访问除了声明，还要用户按插件授权。1.x 中直接生效的代答，在用户授权之前会变成审批卡片上的建议，请确认插件在这种情况下仍然能正常工作。

### 5. 改写插件前端

把单文件组件改写成 TSX。业务逻辑和尺寸可以保留，纯算法可以原样复用。写法的对应关系见 [Vue 到 React 的写法对照](#vue-到-react-的写法对照)和[应用 API 的变化](#应用-api-的变化)。

- 通过 `ctx.ftaiFeatures` 注册功能和私有文案，`inject` 写成 `['ftaiFeatures', 'remote']`。组件中用 `useMessages(scope)` 取得文案。
- 从 `@ftai/plugin-sdk/app` 具名引用应用的组件，不要引用应用的源码，也不要创建 React 根节点。
- 状态在每次 `apply` 中创建，组件订阅不可变的快照，旧调用的结果不能覆盖新状态。
- 用 `ctx.inject(['remote.<命名空间>'], …)` 等待命名空间就绪，不要再调用 `$mount`。

SDK 模板生成的 `src/client/` 目录是很好的参考，详细的写法见[插件前端](./ui.md)。

### 6. 更新前端的配置

修改 `package.json`：

```diff
   "ftai": {
     "client": {
       "entry": "./lib/client.js",
-      "external": ["@ftai/client-vue", "@ftai/client-app"]
+      "external": ["@ftai/client-app", "@ftai/client-react"]
     }
   },
   "scripts": {
-    "build": "tsc -p tsconfig.json && ftai-plugin-remote && vue-tsc -p tsconfig.client.json && vite build"
+    "build": "tsc -p tsconfig.json && ftai-plugin-remote && tsc -p tsconfig.client.json && vite build"
   },
   "devDependencies": {
-    "vue": "^3.5.13",
-    "vue-tsc": "^3.3.5",
-    "pinia": "…",
-    "@tabler/icons-vue": "…",
+    "react": "18.3.1",
+    "react-dom": "18.3.1",
+    "@types/react": "18.3.31",
+    "@types/react-dom": "18.3.7",
+    "@tabler/icons-react": "3.46.0",
   }
```

把 `tsconfig.client.json` 的 `include` 改为 `["src/client"]`，`vite.config.ts` 不需要修改。样式文件的类型声明可以从模板的 `src/client/env.d.ts` 复制。

包中还要带上 `locale/en.json` 和 `locale/zh-CN.json`，并把 `locale` 写进 `files`。「插件」页面从这里读取名称和说明，不再读取 `package.json` 的 `description`。插件详情页还会显示包根目录的 `README.md`。

### 7. 构建

```bash
pnpm build
```

现在 `output`（`schema` 和 `render`）是工具定义的必填字段，缺少时编译会报错。迁移过程中还可能遇到以下错误，其他错误见[故障排查](./troubleshooting.md#构建失败)：

| 错误信息                                                                               | 原因和处理方法                                                                            |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 引用了 vue：Vue 界面已不受支持，请按移植指南改写为 React 并使用 @ftai/plugin-sdk/app   | 前端仍在引用 `vue`、`@vue/*` 或 `.vue` 文件，写进 `external` 也无法绕过。请改写为 React。 |
| Vue 模板已退役，请按移植指南改写为 React；生成新插件时使用默认模板或 --framework react | 运行 `ftai-create-plugin` 时指定了 `--framework vue`，请去掉这个参数。                    |
| 的 package.json 没有 ftai.client（插件前端的声明）                                     | `package.json` 中还是 `dsh.client`，请运行迁移命令，或者手工改为 `ftai.client`。          |

### 8. 更新单元测试

后端的单元测试继续用 `cordis` 的 `Context` 启动插件。宿主服务的替身写成继承 `Service` 的类，再通过 `ctx.plugin()` 安装，示例见[单元测试](./host.md#单元测试)。

前端的单元测试需要为 `@ftai/plugin-sdk/app` 提供替身。

### 9. 试用并发布

先按[快速开始](./quickstart.md#在本机安装试用)的方法在本机试用，把安装、使用、升级、停用、启用和卸载都走一遍，并确认设置页、卡片和文案能够随之出现和消失，切换中英文也不需要重启。确认无误后发布到 npm：

```bash
pnpm publish --access public
```

## 改动前后的对照

下面是 1.x 模板生成的插件迁移后的主要差异。

**插件后端的入口：**

```diff
-import type { Context } from '@deepseek-ai/cordis'
-import { defineTool } from '@deepseek-ai/dsh-tools'
-import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
+import type { Context } from 'cordis'
+import { defineTool, Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'
 import type { Greeting } from './types.ts'

-declare module '@deepseek-ai/cordis' {
+declare module 'cordis' {
   interface Context {
     greeter: Greeter
   }
```

**`package.json`**（只列出有变化的字段），`cordis.patch.yml` 也要删除：

```diff
   "exports": {
-    "./typert": { "types": "./lib/typert.host.d.ts", "default": "./lib/typert.host.js" },
-    "./remote": { "types": "./lib/typert.remote-client.d.ts", "default": "./lib/typert.remote-client.js" },
+    "./remote": { "types": "./lib/remote.d.ts", "default": "./lib/remote.js" },
-    "./client": "./lib/client.js",
-    "./cordis.patch.yml": "./cordis.patch.yml",
   },
-  "files": ["lib", "lib/typert.host.js", "lib/typert.host.d.ts", "lib/typert.remote-client.js", "lib/typert.remote-client.d.ts", "cordis.patch.yml"],
+  "files": ["lib", "locale"],
-  "dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "client": { "platform": "web", "external": ["@ftai/client-vue"], "inject": ["@ftai/client-app"] } },
-  "ftai": { "contract": "^1.0.0" },
+  "ftai": { "contract": "^2.5.0", "host": "./lib/index.js", "capabilities": [], "client": { "entry": "./lib/client.js", "external": ["@ftai/client-app", "@ftai/client-react"] } },
-    "build": "tsc -p tsconfig.json && ftai-plugin-typert && vue-tsc -p tsconfig.client.json && vite build"
+    "build": "tsc -p tsconfig.json && ftai-plugin-remote && tsc -p tsconfig.client.json && vite build"
-  "dependencies": { "zod": "^4.4.3" },
-  "peerDependencies": { "@deepseek-ai/cordis": "…", "@deepseek-ai/dsh-tools": "…", "@deepseek-ai/dsh-typert-protocol": "…" },
   "devDependencies": {
-    "@deepseek-ai/dsh-tools": "0.2.1-alpha.2",
-    "@ftai/plugin-sdk": "^1.0.0",
+    "@ftai/plugin-sdk": "^2.5.0",
+    "cordis": "4.0.0-rc.12",
   }
```

**Remote 错误码**现在只需要登记一次，写在前后端共用的 `src/types.ts` 中：

```diff
-declare module '@deepseek-ai/dsh-typert-protocol' {
-  interface RemoteErrorDetailsMap {
-    'weather/unavailable': { status: number }
-  }
+export interface WeatherErrorDetails {
+  'weather/unavailable': { status: number }
+}
+declare module '@ftai/plugin-sdk/host' {
+  interface RemoteErrorDetailsMap extends WeatherErrorDetails {}
 }
```

**插件前端的类型引用：**

| 契约 1.x                                                                           | 契约 2.x                                                          |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `import type { Context } from '@deepseek-ai/cordis'`                               | `import type { Context } from 'cordis'`                           |
| `import type {} from '@deepseek-ai/dsh-api-gateway/client'`（`ctx.remote` 的类型） | `import type {} from '@ftai/plugin-sdk/remote'`                   |
| `@deepseek-ai/dsh-typert-protocol` 的 `RemoteResult`、`TypertRemoteNamespaceMap`   | `@ftai/plugin-sdk/remote` 的 `RemoteResult`、`RemoteNamespaceMap` |
| 前端扩充 `@deepseek-ai/dsh-typert-protocol` 的 `RemoteErrorDetailsMap`             | 删除，前端沿用后端在 `@ftai/plugin-sdk/host` 登记的错误码         |
| `import remote from '<包名>/remote'` 和 `ctx.remote.$mount(remote)`                | `import type {} from '<包名>/remote'`，不需要注册                 |

## Vue 到 React 的写法对照

| Vue 写法                                          | React 写法                                                                                                                                                        |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.vue` 单文件组件                                 | `.tsx` 组件，通常由 `apply` 中的工厂函数创建，通过闭包取得状态和文案                                                                                              |
| `ref`、`computed`                                 | `useState`；插件状态用 `useSyncExternalStore` 订阅                                                                                                                |
| `onMounted`、`onUnmounted`                        | `useEffect` 和它的清理函数                                                                                                                                        |
| `v-model`、`:model-value` + `@update:model-value` | 受控属性：`Switch` 用 `checked` 和 `onCheckedChange`，`Input` 用 `value` 和 `onChange`，`Dialog` 用 `open` 和 `onOpenChange`，单选组用 `value` 和 `onValueChange` |
| `emit`                                            | 显式声明的 `onXxx` 属性                                                                                                                                           |
| 默认插槽                                          | `children`                                                                                                                                                        |
| 具名插槽（如 `#action`）                          | `ReactNode` 类型的属性（如 `action`）                                                                                                                             |
| `class`                                           | `className`                                                                                                                                                       |
| `as-child`                                        | `asChild`                                                                                                                                                         |
| 模板中调用 `t()`                                  | `const { t } = useMessages(messages)`                                                                                                                             |
| Pinia store                                       | 每次 `apply` 创建的状态，提供 `subscribe` 和 `getSnapshot`                                                                                                        |
| `<style scoped>`                                  | CSS 文件，在 `src/client/index.ts` 中引入，类名带插件 id 前缀                                                                                                     |
| `@tabler/icons-vue`                               | `@tabler/icons-react`                                                                                                                                             |

文案的语法没有变化，`@`、`{`、`}`、`|` 作为普通字符时仍要转义。

## 应用 API 的变化

`@ftai/plugin-sdk/app` 不再返回响应式引用。组件内的操作改成了 hook，只能在组件中调用。完整的 props 见[应用组件与 API](./reference/app-api.md)。

| 契约 1.x                                                   | 契约 2.x                                              |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| `useWorkspace().hostSessionId.value`                       | `useWorkspace().hostSessionId`，返回只读快照          |
| `openFeatureTab(id)`、`updateFeatureTab(id, tabId, fn)`    | `useSidePanel()` 返回的同名方法                       |
| `openInApp(url)`                                           | `useOpenInApp()` 返回的函数；`openExternal(url)` 不变 |
| `isAppShortcut(combo)`                                     | `useAppShortcut()` 返回的函数；`keyCombo(event)` 不变 |
| `useShellNotice()`                                         | 不变，`showNotice` 新增第三个参数 `{ page }`          |
| `useNotice()` 和 `NoticeToast`                             | `useShellNotice()`，页面或弹窗中传入 `{ page: true }` |
| `ConfirmDialog`                                            | 用 `Dialog` 系列组件组合                              |
| `ScrollArea` 的 `viewportClass`，以及 `ScrollBar`          | `viewportClassName`、`scrollbars`                     |
| `SettingsRow` 的 `#action` 插槽                            | `action` 属性，补充内容用 `content` 或 `children`     |
| `PageHeading` 的 `#titleSuffix`、`#actions` 插槽和 `level` | `titleSuffix`、`actions` 属性，没有 `level`           |
| `DropdownMenuRadioGroup` 的 `modelValue`                   | `value`、`onValueChange`                              |
| `StockChart` 的 `v-model:candle-range` 等                  | `candleRange` 加 `onCandleRangeChange` 等             |
| `InternalUserMark`                                         | 不再公开                                              |

新增的导出有：`useFeatureActions`（打开页面、设置页和会话，发送通知）、`useChat`（定位会话、发送消息）、`useWindowFocus`、`useMessages`、`Popover` 系列、`ContextMenuSub` 系列、`ContextMenuCheckboxItem` 和 `DropdownMenuSeparator`。契约 2.1.0 起还新增了功能页和对话摘要的组件，例如 `FeaturePage`、`FeatureIntro` 和 `ChatSummarySection`。

挂载点也有一些变化：组件类型改为 React 的 `ComponentType`，`view.rail` 变为可选，`view.toolbar` 可以是函数，新增了 `view.history`、`composer`、`slashCommands` 和 `chatOverlay`，`ctx.ftaiFeatures` 新增了 `invalidate()`。`run`、`label` 等函数不在组件中调用，不能使用 hook，插件状态影响它们的结果时要调用 `invalidate()`。详见[挂载点](./reference/slots.md)。

## 后端接口对照

下面列出契约 1.x 的服务、扩展点和常用导出在 2.x 中的对应写法，按契约 2.5.0 编写。表格的「状态」列使用与 TODO 注释相同的文字，含义如下：

- **同名同形**：只需要更换 import，迁移命令会自动处理。
- **形状有变**：要按表中的说明修改，迁移命令会在这些地方插入 TODO。同步读取改为异步、品牌类型的包装由迁移命令直接改好。
- **不再提供**：要按表中的说明替换。
- **宿主尚未提供**：这项能力还不可用，依赖它的插件会在加载时失败。

这里只列出常用的接口。完整的对照表随 SDK 一起维护，每一项的说明也是迁移命令插入的 TODO 注释的内容。

### 服务

| 契约 1.x                                                                       | 状态         | 契约 2.x                                           | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.tools`                                                                    | 形状有变     | `ctx.tools`                                        | `register(defineTool({…}))` 不变，也可以直接传根上为 `type: 'object'` 的 JSON Schema；`get()`、`schemas()`、`executionMode()` 返回 Promise，`get()` 只给 schema；工具定义的差别见下文 `ToolDefinition` 一行                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ctx.tools.guard`                                                              | 形状有变     | `ctx.tools.guard`                                  | 排在全部 `tools/pre-execute` 和审批之后、工具执行之前，只能拒绝，可以是异步的。失败时按没有表态处理，要按拒绝处理时写 `{ failClosed: true }`。需要声明 `tools.intercept`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ctx.tools.restrict`                                                           | 形状有变     | `agent.ctx.tools.restrict`                         | 只能按 Agent 限制：在 `agent/created` 中调用，随 Agent 结束注销                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ctx.llm`                                                                      | 形状有变     | `ctx.llm`                                          | 方法同名，同步读取改为 Promise；路由的 key 和请求头不经过任何接口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ctx.llm.registerAdapter`                                                      | 形状有变     | `ctx.llm.registerRoute`、`ctx.llm.registerAdapter` | 由宿主处理协议时用 `registerRoute(route, credentials)`，每次请求通过回调取得地址和凭据。插件自己发请求时用 `registerAdapter(routes, { stream })`，第一个参数是路由清单，`listModels` 等改为写进清单                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ctx.llm.stream`                                                               | 形状有变     | `ctx.llm.stream`                                   | 没有 `toolHistory`；不会重试，失败信息在最后的 `finish` 块中                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ctx.llm.listModels`                                                           | 同名同形     | `ctx.llm.listModels`                               | 不列出隐藏的模型                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ctx.agents`                                                                   | 形状有变     | `ctx.agents`                                       | `create`、`resume`、`list`、`roots`、`isOwnedBy` 返回 Promise；`get(id)` 仍是同步的，只认本进程见过的 Agent；`create()` 的 `meta` 只接收 `cwd` 和 `agentPreset`（后者契约 2.4.0 起）；`setFactory`、`register`、`enter`、`announce` 不提供                                                                                                                                                                                                                                                                                                                                                                       |
| `agent.followup()`、`steer()`、`inject()`、`send()`、`cancel()`                | 形状有变     | Agent 句柄的同名方法                               | 返回 Promise，需要 `await`；子 Agent 的会话一律拒绝                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `agent.session.requestHeader()`                                                | 形状有变     | 会话句柄的 `requestHeader()`                       | 返回 Promise；只需要这一步的模型时读 `exec.model`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ctx.systemPrompt`                                                             | 形状有变     | `ctx.systemPrompt`                                 | 写法照旧。函数形式的取值在每一步组装前取好，可以返回 Promise，失败或超时时这一轮以错误结束；`{{变量}}` 只在写了 `interpolate: true` 的段落中替换；重名时注册被拒绝                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ctx.systemPrompt.context()`                                                   | 形状有变     | `ctx.systemPrompt.context()`                       | 不写 `required` 时不可收起，写 `required: false` 才是可选的；迁移命令会补上                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ctx.systemPrompt.variable()`、`getSectionOrder()`                             | 同名同形     | `ctx.systemPrompt`                                 | 变量的取值可以返回 Promise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ctx.commands`                                                                 | 形状有变     | `ctx.commands`                                     | 宿主的命令表，出现在输入框的斜杠菜单中；命令不接收附件；同一层中重名是错误                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ctx.skills`                                                                   | 形状有变     | `ctx.skills`                                       | 读取的是模型看到的同一份 Skill；只能全局注册，插件之间重名是错误；`registerProvider` 尚未提供                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ctx.sessions`                                                                 | 形状有变     | `ctx.sessions`                                     | 方法都返回 Promise；插件记录用异步的 `appendPluginRecord()`；读日志用会话句柄的 `readHeader()`、`readEvents()`、`readSurface()`、`readSeq()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session.append()`                                                             | 形状有变     | 会话句柄的 `append()`                              | 返回 Promise；只接受插件记录的类型（`plugin:…`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ctx.sessionProjections`                                                       | 形状有变     | `ctx.sessionProjections`                           | `register()` 不变；`stateOf()` 返回 Promise，需要 `await`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ctx.sessionPersistence`                                                       | 形状有变     | `ctx.sessionPersistence`                           | 契约 2.4.0 起，只有读取的部分，需要声明 `sessions.history`。`list()`、`stat()` 给出会话头、`revision` 和 `sizeBytes`，没有 `formatStatus`、`eventCount` 和会话文件的路径 `location`，判断会话是否变化用 `revision`；`open(id, 'read')` 得到只读句柄，用 `read(offset, length)` 读取日志。`open(id, 'write')` 和句柄的 `append()`、`flush()` 以 `session/read-only` 失败，没有 `create()`、`flush()`：写入会话用 `appendPluginRecord()`                                                                                                                                                                           |
| `ctx.sessionQuery`                                                             | 形状有变     | `ctx.sessionQuery`                                 | 契约 2.4.0 起，只有 `listSessions()`、`readSession()`、`readTitle()`、`observeSession()`，需要声明 `sessions.history`。`readSession()` 给出日志原文，没有结束的最后一轮不补收尾事件；`observeSession()` 只支持 `projectionMode: 'none'`，没有 `projections`，投影用 `ctx.sessionProjections`。检索、过滤、血缘追踪、`listEvents()`、`readEvent()`、`readSurface()` 不提供：需要事件时读出整个会话，模型此刻看到的内容用会话句柄的 `readSurface()`                                                                                                                                                                |
| `ctx.sessionProjectionCache`                                                   | 形状有变     | `ctx.sessionProjectionCache`                       | 契约 2.4.0 起，与 `ctx.sessionPersistence` 一起提供。`cachedSnapshot(header, keys)`、`coldSnapshot(header, inheritedEventCount, events)` 同 1.x，计算使用已注册的 `ctx.sessionProjections`；缓存存在调用方插件自己的缓存目录，不是宿主的表，没有 `write()`、`hydratePrepared()`、`requireTable()`；`cachedPredecessorTitle()` 总是返回 `undefined`                                                                                                                                                                                                                                                               |
| `ctx.fs`                                                                       | 形状有变     | `ctx.fs`                                           | 写入用 `writeBytes()`、`writeText()`，编辑用 `editText()`；没有 `sandboxMode`；`readText()`、`listDir()` 等有上限                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ctx.shell`                                                                    | 形状有变     | `ctx.shell`                                        | `resolve()`、`execute()` 返回 Promise。带 `execution` 时按这次工具调用定下的模式，否则按默认模式，都断网；不接收调用方的沙箱策略；最长 10 分钟；不弹审批                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ctx.subprocess`                                                               | 形状有变     | `ctx.subprocess`                                   | `spawn()` 的形状同 1.x；环境中去掉 `FTAI_*`；不经过沙箱和审批；没有 `spawnTerminal()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ctx.web`                                                                      | 形状有变     | `ctx.web`                                          | 只有 `search()` 和 `fetch()`，失败时抛出 `WebError`；不能注册搜索和抓取的提供方                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ctx.webServer`、`ctx.connection`                                              | 同名同形     | `ctx.webServer`、`ctx.connection`                  | 只监听本机回环，转发前核对 Host 和 Origin，见[版本兼容性](./reference/compatibility.md#_2-2-0)；需要声明 `web.routes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ctx.jobs`                                                                     | 形状有变     | `ctx.jobs`                                         | 方法都返回 Promise；工作在插件进程中运行，每个插件同时最多 10 个；没有 `attachController()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ctx.approval`                                                                 | 形状有变     | `ctx.approval`                                     | 四个成员都有，都返回 Promise；`setPolicy()` 需要声明 `permissions.set`。拦截工具调用时，优先在 `tools/pre-execute` 中返回 `{ kind: 'ask' }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ctx.permissionPresets`                                                        | 形状有变     | `ctx.permissionPresets`                            | 方法都返回 Promise；`set()` 需要声明 `permissions.set`，切到完全访问还要声明 `permissions.full-access` 并经用户授权；没有 `registerAuto`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ctx.userQuestions`                                                            | 形状有变     | `ctx.userQuestions`                                | `ask()` 接收 `sessionId`，不接收 Agent；`askTimed()` 尚未提供                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ctx.storageDomain`、`ctx.storage`                                             | 形状有变     | `ctx.storageDomain`、`ctx.storage`                 | 用法同 1.x，按插件隔离；1.x 留下的文件不迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ctx.credentials`                                                              | 形状有变     | `ctx.credentials`                                  | 方法同 1.x，按插件隔离；读取别处保管的凭据要声明 `credentials.shared`，并经用户在界面上允许；1.x 留下的记录不迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ctx.settings`                                                                 | 形状有变     | `ctx.settings`                                     | 插件自己的配置文档，在插件的数据目录中；加载时按 `Config` 校验后作为 `apply` 的第二个参数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ctx.compaction`、`ctx.subagents`、`ctx.goals`、`ctx.schedule`                 | 形状有变     | 同名服务                                           | 方法都返回 Promise，接收 Agent 的参数改为会话 id；子 Agent 与委派工具走同一条路径，提供方固定                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ctx.sandbox`、`ctx.sandboxPolicy`                                             | 形状有变     | 同名服务                                           | `sandboxPolicy` 只读；`sandbox.confine()` 不接受完全访问；没有可用的运行器时抛出 `SandboxUnavailableError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ctx.workflowEngine`                                                           | 宿主尚未提供 |                                                    | 脚本运行时，单独规划                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ctx.agentPresets`                                                             | 形状有变     | `ctx.agentPresets`                                 | 契约 2.4.0 起，注册预设需要声明 `presets.register`。预设的定义改用 `persona`、`tools`（写法同 `agent.ctx.tools.restrict`）和只对这个预设的会话生效的 `plugins`，不接受 `{ name: '@deepseek-ai/dsh-persona', config }` 这类插件行；`defaultId`、`composedPreset()`、`presetForSession()`、`composeFrom()` 返回 Promise。开始过一轮的会话锁定，`recompose()` 同 `select()`。内置预设只有 `ftai`。不提供 `serviceFor()`、`inspectCompositions()`、`readDocument()`、`acquireScope()`、`compositionInventory()`；默认预设只能由用户在设置中修改。详见 [Agent 预设](./reference/host-services.md#agent-预设) |
| `ctx.agentLoop`                                                                | 不再提供     |                                                    | 不能替换 Agent 的驱动。需要自己编写回路时，组合 `ctx.agents.create()`、`ctx.llm.stream()` 和 `ctx.tools.execute()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ctx.typert`                                                                   | 形状有变     | `TypertRemoteService`                              | 不再注入。服务类继承 SDK 的 `TypertRemoteService` 即可提供命名空间；构建时把 `ftai-plugin-typert` 换成 `ftai-plugin-remote`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ctx.attachments`                                                              | 形状有变     | `ctx.attachments`                                  | `imageHostPath()`、`fileHostPath()` 返回 Promise，其余同名同形                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ctx.logger`、`ctx.effect`、`ctx.on`、`ctx.inject`、`ctx.get`、`ctx.waterfall` | 同名同形     |                                                    | Cordis 自带；宿主的扩展点只能监听，不能由插件发起                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### 扩展点

| 契约 1.x                 | 状态     | 契约 2.x                 | 说明                                                                                                                                                                                                                                          |
| ------------------------ | -------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/pre-execute`      | 形状有变 | `tools/pre-execute`      | `exec` 是工具调用的句柄，四种 `kind` 不变，`ask` 可以带 `displayReason`。`allow` 代答工具本身要求的审批时，需要声明 `approval.answer` 并经用户授权。失败时按没有表态处理，要按拒绝处理时写 `{ failClosed: true }`。需要声明 `tools.intercept` |
| `tools/execute`          | 形状有变 | `tools/execute`          | 写法照旧，`next()` 可以再调用一次重试，不能修改参数；不设超时                                                                                                                                                                                 |
| `tools/post-execute`     | 形状有变 | `tools/post-execute`     | 写法照旧；替换 `value` 只对插件注册的工具有效；失败时结果照下游的，`failClosed` 时换成固定的失败文本                                                                                                                                          |
| `agent/created`          | 形状有变 | `agent/created`          | 参数是 `{ agent, source, signal }`，`agent` 是句柄，按 Agent 的注册写在 `agent.ctx` 上                                                                                                                                                        |
| `agent/assistant-stream` | 形状有变 | `agent/assistant-stream` | 参数是 `{ agent, frame }`，`frame` 有 `start`、`chunk`、`end` 三种                                                                                                                                                                            |
| `agent/pre-step`         | 形状有变 | `agent/pre-step`         | 结论没有 `startsRequestSeries`；不能绕过归档等核心判定                                                                                                                                                                                        |
| `agent/turn-stopping`    | 同名同形 | `agent/turn-stopping`    | 每个监听器最多等待 30 秒，失败只记录日志                                                                                                                                                                                                      |
| `session/event`          | 形状有变 | `session/event`          | 参数是 `(session, event)`，即会话句柄和事件；宿主不等待监听器                                                                                                                                                                                 |
| `llm/stream`             | 形状有变 | `llm/stream`             | 写法照旧，写进会话的是改写后的结果；`next()` 每次调用都发起一次下游请求；自动审批、标题和压缩不经过它。需要声明 `llm.rewrite`                                                                                                                 |
| `system-prompt/assemble` | 形状有变 | `system-prompt/assemble` | 载荷是 JSON；可以改写身份段，回复语言规则和沙箱、审批的说明改不掉。需要声明 `prompt.rewrite`                                                                                                                                                  |
| `approval/request`       | 形状有变 | `approval/request`       | 载荷中的 `agent` 换成 `sessionId`；`next()` 给出拒绝或取消之后不能改成 `allowed-once`。需要声明 `approval.observe`，答复 `allowed-once` 还要声明 `approval.answer` 并经用户授权                                                               |

### 包的导出

下表列出旧包的常用导出。状态为「同名同形」或「形状有变」的导出移到了 `@ftai/plugin-sdk/host`（`Context` 移到了 `cordis`），迁移命令会自动改写 import；状态为「不再提供」的导出需要手工替换。

| 契约 1.x                                                                             | 状态     | 说明                                                                                                                                                                         |
| ------------------------------------------------------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepseek-ai/cordis` 的 `Context`                                                   | 同名同形 | 从 `cordis` 引入，模块扩充的目标也改为 `cordis`                                                                                                                              |
| `@deepseek-ai/dsh-tools` 的 `defineTool`                                             | 同名同形 | `output.render` 只返回文本块和图片块                                                                                                                                         |
| `@deepseek-ai/dsh-tools` 的 `ToolDefinition`                                         | 形状有变 | 不再有 `projectContent`、`presentationMeta`；`deferLoading` 照旧，全局工具不写时也按需加载，用 `ctx.tools.describe` 写索引表里的用途；`isConcurrencySafe`、`finalizeContent`、`presentCall`、`presentResult` 跨进程调用，都可以是异步的               |
| `@deepseek-ai/dsh-tools` 的 `ToolExecution`                                          | 形状有变 | 工具调用的句柄：`token`、`callId`、`name`、`arguments`、`agent`、`model`、`signal`                                                                                           |
| `@deepseek-ai/dsh-session` 的 `appendPluginRecord`                                   | 形状有变 | 返回 Promise（值是记录的 seq），需要 `await`；完成时本进程的投影已经能读到这条记录                                                                                           |
| `@deepseek-ai/dsh-session` 的 `pluginRecordOf`、`PluginRecordMap`、`SessionEvent`    | 同名同形 | 模块扩充的目标改为 `@ftai/plugin-sdk/host`                                                                                                                                   |
| `@deepseek-ai/dsh-session` 的 `SessionId`                                            | 形状有变 | 会话 id 就是字符串，迁移命令去掉 `SessionId(...)` 包装                                                                                                                       |
| `@deepseek-ai/dsh-session-projection` 的 `SessionProjectionStateMap`                 | 同名同形 | 模块扩充的目标改为 `@ftai/plugin-sdk/host`                                                                                                                                   |
| `@deepseek-ai/dsh-typert-protocol` 的 `TypertRemoteService`、`Remote`、`RemoteError` | 同名同形 | 服务类要从 `ftai.host` 指向的入口导出；错误码登记在 `@ftai/plugin-sdk/host` 的 `RemoteErrorDetailsMap`                                                                       |
| `@deepseek-ai/dsh-typert-protocol` 的 `RemoteScope`                                  | 不再提供 | 与会话相关的方法直接接收 `sessionId` 字符串                                                                                                                                  |
| `@deepseek-ai/dsh-llm` 的 `BlockAssembler`                                           | 形状有变 | 拼接方式不变；`message()` 给出可以放回 `messages` 的回复，没有 `id`                                                                                                          |
| `@deepseek-ai/dsh-llm` 的 `ContentBlock`                                             | 形状有变 | 只有文本、推理、图片、文件和工具调用块                                                                                                                                       |
| `@deepseek-ai/dsh-llm` 的 `GenerateOptions`                                          | 形状有变 | 没有 `toolHistory`；`messages` 没有 developer 消息                                                                                                                           |
| `@deepseek-ai/dsh-llm` 的 `StreamChunk`                                              | 形状有变 | 与会话格式 v4 的 `StreamChunk` 相同                                                                                                                                          |
| `@deepseek-ai/dsh-llm` 的 `createUserMessage`、`isAgentLoopRequest`                  | 同名同形 | `createUserMessage()` 用来创建发给 Agent 的消息                                                                                                                              |
| `@deepseek-ai/dsh-fs` 的 `FsError`、`FsTarget`                                       | 同名同形 | 错误码不变；`targetKey` 是普通字符串                                                                                                                                         |
| `@deepseek-ai/dsh-attachment` 的 `ImageAttachmentRef`                                | 同名同形 | `attachmentId` 是普通字符串                                                                                                                                                  |
| `@deepseek-ai/dsh-sandbox` 的 `SandboxMode`、`SandboxUnavailableError` 等            | 同名同形 | `SandboxUnavailableError` 由宿主抛出，构造参数是说明文字                                                                                                                     |
| `@deepseek-ai/dsh-sandbox` 的提权相关导出                                            | 不再提供 | 插件不再自己处理沙箱：写入用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱检查，越界时抛出 `FS_SANDBOX_DENIED`；工具需要为写入申请提权时写 `sandboxEscalation: true` |
| `@deepseek-ai/dsh-home-paths` 的 `dshHomePath` 等                                    | 不再提供 | 宿主的数据目录不交给插件。插件自己的文件放进 `ctx.localInstall.dataDir` 或 `cacheDir`（契约 2.2.0 起），小块数据用 `ctx.storageDomain`，配置用 `ctx.settings`                |
| `@deepseek-ai/schemastery`                                                           | 同名同形 | import 不用改，插件自己没有安装时使用插件进程自带的一份；也可以改用 zod 这类支持 Standard Schema 的库                                                                        |
