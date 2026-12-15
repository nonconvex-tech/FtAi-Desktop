---
description: DeepSeek Harness（dsh）插件能否在 FtAi Desktop 中使用、两者的差异、如何评估和迁移，以及如何同时支持两个平台。
---

# DeepSeek Harness 插件的兼容与迁移

本页写给为 DeepSeek Harness（dsh）开发过插件、希望在 FtAi Desktop 中提供同样功能的作者。

FtAi 的插件接口有意沿用 DeepSeek Harness 的写法。两者都基于 Cordis，服务、方法和扩展点的名称大多相同，前端也都使用 React，所以大部分代码可以保留，主要修改 import、`package.json` 的声明和前端的注册方式。只有后端的简单插件，通常[运行几条命令](#迁移只有后端的插件)就能完成迁移。

目前 FtAi 还不能直接安装 DeepSeek Harness 的包，插件要迁移后以新的包发布。

本页对应插件契约 2.5.0 和 DeepSeek Harness 0.2.x。DeepSeek Harness 目前处于开发者预览阶段，接口可能变化，它自身的写法请以[官方文档](https://deepseek-harness.github.io/deepseek-harness/)为准。

> [!TIP]
> **按 FtAi 契约 1.x 开发的插件**
>
> 这类插件同样使用 `dsh.bundle` 和 `dsh.client`，但还声明了 `ftai.contract`。它们的迁移路径更直接，请阅读[移植指南](./porting.md)。

## 兼容情况

下表列出各类插件能否在各版本的 FtAi Desktop 上使用：

| 插件                                                  | 0.12 | 0.13       | 0.14 及以上 |
| ----------------------------------------------------- | ---- | ---------- | ----------- |
| DeepSeek Harness 插件（没有 `ftai` 字段）             | 不能 | 不能       | 不能        |
| FtAi 契约 1.x 插件（`dsh.bundle` 加 `ftai.contract`） | 可以 | 不能       | 不能        |
| FtAi 契约 2.x 插件，前端是 Vue                        | 不能 | 可以       | 不能        |
| FtAi 契约 2.x 插件，前端是 React                      | 不能 | 仅后端可用 | 可以        |
| FtAi 契约 2.x 插件，只有后端                          | 不能 | 可以       | 可以        |

0.13 只实现契约 2.0.0。契约 2.x 的插件能否安装到某个版本的 FtAi，还取决于它声明的 `ftai.contract`，见[版本兼容性](./reference/compatibility.md)。

反过来，FtAi 插件也不能在 DeepSeek Harness 中运行。`dsh plugin add` 可以把这样的包安装到 profile 中，但它没有 `dsh.bundle`，所以只会打印一条警告，不会激活任何内容。

你可以根据 `package.json` 判断插件属于哪一种：

| `package.json` 的内容                                 | 安装到 FtAi 时的提示                 | 接下来读什么                         |
| ----------------------------------------------------- | ------------------------------------ | ------------------------------------ |
| 只有 `dsh.bundle`、`dsh.client`，没有 `ftai`          | 不是为 FtAi 开发的插件，已拒绝安装   | 本页                                 |
| 有 `dsh.bundle`，`ftai.contract` 是 1.x               | 不是为 FtAi 开发的插件，已拒绝安装   | [移植指南](./porting.md)    |
| 有 `ftai.host`，`ftai.contract` 是 1.x                | 与当前版本的 FtAi 不兼容，已拒绝安装 | [移植指南](./porting.md)    |
| `ftai.client.external` 中有 `@ftai/client-vue`        | 插件需要当前版本未提供的客户端运行时 | [移植指南](./porting.md)    |
| `ftai.contract` 是 2.x，`external` 只有应用提供的模块 | 可以安装                             | [快速开始](./quickstart.md) |

如果你只是插件的使用者，遇到第一种情况时无法自行解决，需要等作者发布适用于 FtAi 的插件。FtAi 只从自己的插件目录加载插件，不会读取 DeepSeek Harness 的 profile。

## 两者的主要差异

| 项目         | DeepSeek Harness                                                       | FtAi Desktop                                                                             |
| ------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 架构         | 一切皆插件，Agent 的各个部件都可以由 profile 组合和替换                | 宿主管理 Agent 和会话，插件通过开放的服务和扩展点进行扩展                                |
| 后端运行位置 | 与 Agent 在同一个进程中，可以直接操作对象                              | 在独立的插件进程中，读取宿主状态是异步的，事件中的对象是句柄                             |
| 框架         | `@deepseek-ai/cordis`，随 `peerDependencies` 共享                      | 上游 `cordis` 4.0.0-rc.12，由 FtAi 提供，只写在 `devDependencies` 中                     |
| 宿主接口     | 分散在 `@deepseek-ai/dsh-*` 各个包中                                   | 集中在 `@ftai/plugin-sdk/host`                                                           |
| 包的声明     | `dsh.bundle`、`dsh.client`、`engines.dsh`                              | `ftai.contract`、`ftai.host`、`ftai.client`                                              |
| 组合方式     | `cordis.patch.yml` 可以插入多个插件行，也可以覆盖其他包的行            | 同一个包中的多个插件写进 `ftai.plugins`，不能修改其他插件                                |
| 配置         | 导出 `Config`，用户在 `cordis.patch.yml` 中填写                        | 导出 `Config`，值来自插件自己的配置文档（`ctx.settings`），设置页由插件前端提供          |
| 安装来源     | npm、GitHub、压缩包和本地目录                                          | 只有 npm 源，依赖不能带安装脚本                                                          |
| 工具参数     | `defineTool` 在 `execute` 之前校验                                     | 宿主不校验，由 `execute` 自己检查                                                        |
| 插件的 HTTP  | 可以通过 `webServer` 服务添加路由                                      | 同样使用 `ctx.webServer`，只接受本机回环和用户添加的可信 Host；前端调用后端优先用 Remote |
| 敏感接口     | 直接使用                                                               | 契约 2.3.0 起要在 `ftai.capabilities` 中声明，代答审批和切到完全访问还要用户授权         |
| 前端         | React，把组件注册到 `ctx.slots` 的命名位置，组件来自 `dsh-client-ui-*` | React 18.3.1，通过 `ctx.ftaiFeatures.register()` 注册，组件来自 `@ftai/plugin-sdk/app`   |

差异最大的是第一行。在 DeepSeek Harness 中，上下文压缩、子 Agent、沙箱这些部件本身都是插件，你可以替换它们。在 FtAi 中，这些部件属于宿主，插件可以通过 `ctx.compaction`、`ctx.subagents`、`ctx.sandbox` 等服务使用它们，也可以通过扩展点介入 Agent 循环，但不能替换它们。因此，替换核心部件的插件无法迁移，使用和扩展这些部件的插件大多可以迁移。

## 评估能否迁移

开始迁移之前，请先确认插件依赖了哪些能力。在插件目录中运行下面两条命令，再读一遍 `cordis.patch.yml`：

```bash
grep -rhoE "@deepseek-ai/[a-z0-9-]+" src package.json cordis.patch.yml | sort | uniq -c | sort -rn
```

```bash
grep -rnE "inject|\bctx\.[A-Za-z]+(\.[A-Za-z]+)?|\bagent\.[a-z]+\(" src
```

然后对照下面三类情况，确认每一项属于哪一类。

**可以直接对应。** 名称不变，写法有小幅调整，主要是读取宿主状态改为异步，详见[后端接口对照](./porting.md#后端接口对照)。

| DeepSeek Harness                                                                   | 在 FtAi 中的注意事项                                                                                 |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `ctx.tools.register()`、`ctx.tools.guard()`                                        | 工具定义的差别见[调整工具定义](#调整工具定义)；`guard()` 需要声明 `tools.intercept`                  |
| `ctx.systemPrompt` 的 `section()`、`context()`、`variable()`                       | `{{变量}}` 只在写了 `interpolate: true` 的段落中替换，迁移命令会补上                                 |
| `tools/pre-execute`、`tools/execute`、`tools/post-execute`                         | `exec` 是工具调用的句柄；监听器失败时按没有表态处理                                                  |
| `agent/created`、`agent/pre-step`、`agent/turn-stopping`、`session/event` 等扩展点 | 事件中的 Agent 和会话是句柄                                                                          |
| `system-prompt/assemble`、`llm/stream`、`approval/request`                         | 需要声明 `prompt.rewrite`、`llm.rewrite`、`approval.observe`，代答审批还要用户授权                   |
| `ctx.agents`、`agent.followup()`、`agent.steer()`、`agent.inject()`                | 返回 Promise，需要 `await`                                                                           |
| `ctx.sessions`、`appendPluginRecord()`、`ctx.sessionProjections`                   | 读写都要 `await`                                                                                     |
| `ctx.sessionQuery`、`ctx.sessionPersistence`、`ctx.sessionProjectionCache`         | 只有读取的部分，需要声明 `sessions.history`；`sessionQuery` 不提供检索、过滤和 `listEvents()` 等方法 |
| `ctx.fs`、`ctx.attachments`                                                        | 写文件用 `ctx.fs.writeBytes()`、`writeText()`                                                        |
| `ctx.llm`                                                                          | `registerAdapter()` 的第一个参数是路由清单；`stream()` 不会自动重试                                  |
| `ctx.shell`、`ctx.subprocess`、`ctx.web`、`ctx.webServer`                          | `ctx.shell` 始终断网；`ctx.webServer` 需要声明 `web.routes`                                          |
| `ctx.commands`、`ctx.skills`、`ctx.jobs`、`ctx.userQuestions`                      | 命令不接收附件；Skill 只能全局注册                                                                   |
| `ctx.compaction`、`ctx.subagents`、`ctx.goals`、`ctx.schedule`                     | 接收 Agent 的参数改为会话 id                                                                         |
| `ctx.approval`、`ctx.permissionPresets`                                            | 切换需要声明 `permissions.set`，切到完全访问还要声明 `permissions.full-access` 并经用户授权          |
| `ctx.credentials`、`ctx.storageDomain`、`ctx.settings`                             | 按插件隔离；读取别处保管的凭据要声明 `credentials.shared`                                            |
| `TypertRemoteService`、`@Remote`、`RemoteError`                                    | 方法的参数由前端按 JSON 传入，与会话相关的方法直接接收 `sessionId` 字符串                            |

**需要换一种做法。**

| DeepSeek Harness                  | 在 FtAi 中的做法                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cordis.patch.yml` 中的多个插件行 | 写进 `package.json` 的 `ftai.plugins`，见[合并插件行](#合并插件行)                                                                                                                                                                                                                                                                                                                        |
| `Config` 和行上的 `config`        | 入口的配置来自插件自己的配置文档，其他行的配置写在 `ftai.plugins` 中，见[处理配置](#处理配置)                                                                                                                                                                                                                                                                                             |
| `ctx.tools.restrict()`            | 只能按 Agent 限制：在 `agent/created` 中调用 `agent.ctx.tools.restrict()`                                                                                                                                                                                                                                                                                                                 |
| `ctx.agentPresets` 注册的预设     | 定义改用 `persona`、`tools` 和 `plugins`，不接受插件行：`@deepseek-ai/dsh-persona` 的 prefix 写进 `persona`，官方工具的行换成 `tools.allow` 中的 FtAi 工具名，自带的 `.mjs` 行 import 进来放进 `plugins`。内置预设只有 `ftai`，认 `standard`、`ptc` 等内置预设名的代码要改成认 `ftai`。注册需要声明 `presets.register`，见 [Agent 预设](./reference/host-services.md#agent-预设) |
| `$DSH_HOME` 下的文件              | 插件自己的文件放进 `ctx.localInstall.dataDir` 或 `cacheDir`，见[常见问题](#常见问题)                                                                                                                                                                                                                                                                                                      |
| `tool.call.toolview` 工具卡片     | 工具结果带上代码块，再用 [`markdownBlocks`](./ui.md#把工具结果显示成卡片) 显示成卡片                                                                                                                                                                                                                                                                                             |
| 前端的 `ctx.sessions` 等服务      | 前端只注入 `ftaiFeatures` 和 `remote`，需要的数据由后端的 Remote 方法提供                                                                                                                                                                                                                                                                                                                 |

**目前无法迁移。** 如果插件的核心功能属于这一类，建议暂时不要迁移。

- **替换 Agent 的驱动或部件：** `ctx.agents.setFactory()`、`ctx.agentLoop`，以及注册提供方的 `ctx.subagents.registerProvider()`、`ctx.skills.registerProvider()`、`ctx.web.registerSearchProvider()` 和 `ctx.web.registerFetchProvider()`。
- **脚本运行时：** `ctx.workflowEngine`、`ctx.tools.presentAs`、Code mode 和 `run_code`。
- **覆盖其他插件：** 在 `cordis.patch.yml` 中修改其他包的行（配置、停用），或者替换内置工具。
- **提供独立的终端界面或协议驱动。** 外部应用可以用 `ftai app --profile` 启动只加载指定插件的进程，这与 DeepSeek Harness 的 profile 不同。
- **依赖没有对应挂载点的界面位置：** 例如右键菜单（`contextMenu.*`）和对话节点（`conversation.chat.node`）。
- **依赖宿主尚未开放的服务：** 例如 `ctx.profileContext` 和 `ctx.planMode`。依赖它们的插件会在加载时失败，并提示服务名。

后端依赖的服务既不在上面三类中，也不在[服务清单](./reference/host-services.md#服务清单)中时，也请按目前无法迁移处理。

## 迁移只有后端的插件

如果插件只有后端，只用到上面「可以直接对应」的接口，`cordis.patch.yml` 也只有一个插件行，迁移通常只需要几条命令。在插件的目录中运行：

```bash
pnpm add -D @ftai/plugin-sdk@2
```

```bash
npx ftai-migrate-plugin
```

```bash
pnpm install
```

```bash
pnpm build
```

迁移命令会改写 import，给变为异步的读取加上 `await`，写入 `ftai.contract`、`ftai.host` 和按源码推测的 `ftai.capabilities`，从依赖中去掉 `@deepseek-ai/*`，并删除 `cordis.patch.yml`。`cordis.patch.yml` 中有插件行或配置时，命令会提示你手工改写。只用到 `ctx.tools` 的插件，源码通常只有 import 发生变化，也不会产生 TODO。如果有 TODO 或编译错误，请按说明修改。

发布之前，还有几件事要手工完成：

- **构建方式。** 如果构建脚本使用 tsdown 或 esbuild 这样的打包工具，请改用 `tsc -p tsconfig.json`，因为 `cordis` 和 SDK 不能打包进产物。`tsconfig.json` 可以继承 `@ftai/plugin-sdk/tsconfig.host.json`。
- **工具参数。** 宿主不校验工具参数，请在 `execute` 中自行检查。
- **包名。** 修改包名，并删除 `engines.dsh`，原因见[包名和版本](#包名和版本)。
- **插件的说明。** 添加 `locale/zh-CN.json` 和 `locale/en.json`，并把 `locale` 写进 `files`，格式见[插件的说明文字](./reference/manifest.md#插件的说明文字)。
- **能力声明。** 核对迁移命令写入的 `ftai.capabilities`，删掉没有用到的项，补上它没有认出的项，见[能力声明与授权](./capabilities.md)。

然后按[快速开始](./quickstart.md#在本机安装试用)的方法在本机试用，确认无误后发布到 npm。

## 迁移步骤

有前端、有多个插件行或者需要配置的插件，建议按下面的步骤迁移。这里用一个天气插件演示整个过程：它提供一个查询天气的工具，接口地址可以配置，输入框旁边还有一个按钮。

> [!WARNING]
> **这类插件不能只运行迁移命令**
>
> `ftai-migrate-plugin` 是为契约 1.x 的插件设计的，用在这类插件上时，它报告的 TODO 数量不能反映剩余工作量：
>
> - 它只处理对照表中列出的接口。只有前端的插件可能显示「0 处 TODO」，而前端其实完全没有迁移。
> - 它只改写 `src/` 中的 `.ts` 文件，不处理 `.tsx`。没有 `src/` 的 JavaScript 插件只改写 `package.json`，并列出仍然引用旧包的文件。
> - 为 DeepSeek Harness 自身界面编写的前端在 FtAi 中无法加载。命令会提示需要重写，并且不写入 `ftai.client`，重写完成后要自己加上。
> - 它会删除 `cordis.patch.yml`。其中有插件行或配置时会给出提示，但不会替你改写。
> - 它不修改 `tsdown`、`esbuild` 等构建脚本，也不删除 `engines.dsh`。
>
> 因此，我们建议生成一个新项目，把代码复制过去，只用这个命令改写 import。

### 1. 生成新项目

```bash
npx --package=@ftai/plugin-sdk@2 ftai-create-plugin acme-weather --name @acme/weather --id acme-weather
```

```bash
cd acme-weather
```

```bash
pnpm install
```

新项目已经写好了 `ftai` 字段、构建脚本、TypeScript 配置和 Vite 配置，这些都不需要从旧项目复制。请使用新的包名，原因见[包名和版本](#包名和版本)。

### 2. 迁入代码

把模板的示例代码换成旧插件的源码：后端的入口放在 `src/index.ts`，前端的入口放在 `src/client/index.ts`。前端入口不能是 `.tsx`，JSX 要放在入口引用的其他文件中。模板中的 `src/types.ts`、`src/client/env.d.ts` 和 `src/client/i18n/` 要保留，它们分别用来放前后端共用的类型、声明样式文件的类型和存放文案。

后端运行时用到的第三方库，要用 `pnpm add` 写进 `dependencies`。FtAi 的后端只用 `tsc` 编译，不打包，所以原来由 tsdown 或 esbuild 打进产物的库也要写进去。只被前端使用的库写在 `devDependencies` 中。

然后运行迁移命令：

```bash
npx ftai-migrate-plugin
```

在新项目中运行这个命令是安全的：对 `package.json`，它只调整 `devDependencies` 的排列顺序。对源码，它把 `@deepseek-ai/cordis` 换成 `cordis`，把 SDK 中有的接口移到 `@ftai/plugin-sdk/host`，并在对照表列出的用法上方插入 `TODO(ftai-sdk-2)` 注释。

接下来用类型检查找出其余的问题：

```bash
pnpm exec tsc -p tsconfig.json --noEmit
```

```bash
pnpm exec tsc -p tsconfig.client.json --noEmit
```

留在代码中的 `@deepseek-ai/*` 引用、FtAi 没有的事件和 `ctx` 成员都会报错，这些报错和 TODO 注释合起来就是你的待办清单。新项目的编译选项比较严格，开启了 `noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`，并要求相对路径的引用带后缀，这些报错同样要处理。

使用 Remote 服务时，前端引用的 `<包名>/remote` 由构建生成。后端通过类型检查后，要先运行下面两条命令，再检查前端，否则前端会报错找不到这个模块：

```bash
pnpm exec tsc -p tsconfig.json
```

```bash
pnpm exec ftai-plugin-remote
```

> [!WARNING]
> **有些问题在编译时发现不了**
>
> `inject` 和 `ctx.inject()` 中的服务名只是字符串。写了 FtAi 不认识的服务名时，编译不会报错，插件或回调会一直等待，也没有任何提示；`ctx.get()` 则直接返回 `undefined`。对照表中标明不再提供或尚未提供的服务（例如 `planMode`、`agentLoop`）是例外：写在入口的 `inject` 中时，插件会在加载时失败，「插件」页面会显示原因。请对照[服务清单](./reference/host-services.md#服务清单)逐个检查后端用到的服务。

### 3. 合并插件行 {#合并插件行}

FtAi 不读取 `cordis.patch.yml`，每个包的后端入口是 `ftai.host`。如果旧插件有多个插件行，例如：

```yaml
- insert:
    - id: acme-weather
      name: '@acme/dsh-weather'
    - id: acme-weather-alerts
      name: '@acme/dsh-weather/alerts'
```

请把第一行作为 `ftai.host`，其余各行写进 `package.json` 的 `ftai.plugins`（契约 2.1.0 起）。`entry` 是包内的相对路径，行上的 `config` 照写：

```json
{
  "ftai": {
    "contract": "^2.5.0",
    "host": "./lib/index.js",
    "plugins": [{ "entry": "./lib/alerts.js" }]
  }
}
```

这些入口一起加载、一起停用，任何一行加载失败，整个插件都加载失败。FtAi 的开关以插件为单位，用户无法单独停用其中的某一部分。`ftai.plugins` 只能加载本包的模块，修改其他包的行（配置、停用）不再支持。也可以在入口中用 `ctx.plugin()` 加载其余部分，效果相同。

### 4. 处理配置 {#处理配置}

`cordis.patch.yml` 中的 `config` 不再有效。入口导出的 `Config` 照常可用，它的值来自插件自己的配置文档：FtAi 在插件加载时读取这份文档，按 `Config` 校验后作为 `apply` 的第二个参数传入（类的写法是构造函数的第二个参数）。文档还不存在时按空对象校验，取 schema 中的默认值，没有默认值的必填字段会让插件加载失败。

插件通过 `ctx.settings` 读写这份文档，写入时同样按 `Config` 校验。默认情况下，配置改变后 FtAi 会用新的配置重新加载插件。用户需要修改的值，由前端的[设置页](./ui.md#增加设置页)调用 Remote 方法写入；用户不需要修改的值，直接写成常量。

`@deepseek-ai/schemastery` 照常可以使用，插件自己没有安装时，插件进程会提供一份。如果想去掉所有 `@deepseek-ai/*` 依赖，可以改用 zod 这类支持 Standard Schema 的库，并把它写进 `dependencies`。下面是后端迁移前后的对比：

::: code-group

```ts [DeepSeek Harness]
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'

export const name = 'acme-weather'
export const inject = ['tools']

export interface Config {
  endpoint: string
}

export const Config: Schema<Config> = Schema.object({
  endpoint: Schema.string().default('https://api.example.com/forecast'),
})

export function apply(ctx: Context, config: Config) {
  ctx.tools.register(defineTool({
    name: 'acme_weather_forecast',
    description: 'Look up the weather forecast for a city.',
    parameters: {
      city: { type: 'string', required: true, description: 'City name' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const url = `${config.endpoint}?city=${encodeURIComponent(args.city)}`
      const response = await fetch(url, { signal: exec.signal })
      return await response.text()
    },
  }))
}
```

```ts [FtAi]
import type { Context } from 'cordis'
import { defineTool, Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'
import { z } from 'zod'

declare module 'cordis' {
  interface Context {
    acmeWeather: AcmeWeather
  }
}

const Config = z.object({
  endpoint: z.string().default('https://api.example.com/forecast'),
})

type Config = z.infer<typeof Config>

export class AcmeWeather extends TypertRemoteService {
  static inject = ['tools', 'settings']
  static Config = Config

  constructor(ctx: Context, config: Config) {
    super(ctx, 'acmeWeather')
    ctx.tools.register(defineTool({
      name: 'acme_weather_forecast',
      description: 'Look up the weather forecast for a city.',
      parameters: {
        city: { type: 'string', required: true, description: 'City name' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: async (args, exec) => {
        // 宿主不校验工具参数，这里要自己检查
        if (typeof args.city !== 'string' || args.city === '')
          throw new Error('city must be a non-empty string')
        const url = `${config.endpoint}?city=${encodeURIComponent(args.city)}`
        const response = await fetch(url, { signal: exec.signal })
        return await response.text()
      },
    }))
  }

  /** 由前端的设置页调用。写入配置文档后，FtAi 用新的配置重新加载插件。 */
  @Remote
  async setEndpoint(endpoint: string): Promise<void> {
    await this.ctx.settings.update('@acme/weather', { endpoint })
  }
}

export default AcmeWeather
```

:::

要提供 Remote 服务，入口必须导出一个继承 `TypertRemoteService` 的类。不提供 Remote 服务的插件可以继续使用 `name`、`inject` 和 `apply` 的写法，但要按[不使用 Remote 服务](./reference/manifest.md#不使用-remote-服务)删除 `./remote` 导出和构建脚本中的 `ftai-plugin-remote`，否则 `pnpm build` 会报错。只有后端或只有前端的插件，请阅读同一页的[只有后端](./reference/manifest.md#只有后端)和[只有前端](./reference/manifest.md#只有前端)。

### 5. 调整工具定义 {#调整工具定义}

工具的 `name`、`description`、`parameters`、`output` 和 `execute` 写法不变。迁移时请注意以下几点：

- **校验参数。** 宿主不校验工具参数，模型给出的值会原样传给 `execute`，因此上面的示例增加了一段检查。
- **去掉不支持的字段。** `presentationMeta` 和 `projectContent` 不再可用。`deferLoading` 照旧可用，但全局工具不写时也按需加载，用 `ctx.tools.describe` 说明它们在工具索引表里的用途。`isConcurrencySafe`、`finalizeContent`、`presentCall` 和 `presentResult` 可以保留，它们改为跨进程调用，可以是异步的，宿主等待它们的时间有上限。`output.render` 只能返回文本块和图片块。
- **原始 JSON Schema。** 直接向 `ctx.tools.register()` 传 JSON Schema 的工具可以保留，`parameters` 的根上要写 `type: 'object'`。
- **确认工具名不会冲突。** 工具名在所有插件之间必须唯一，重名时注册被拒绝，在启动时注册的会让整个插件加载失败，所以请带上插件 id 前缀。

### 6. 改写前端 {#改写前端}

DeepSeek Harness 的前端已经是 React，组件内部的逻辑通常可以保留，需要改的是组件与应用之间的接口。FtAi 固定使用 React 18.3.1，`use` 或把 `ref` 当作普通 prop 这类 React 19 的写法需要调整。

| DeepSeek Harness                            | FtAi Desktop                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `dsh.client` 的 `inject`                    | 入口写 `inject = ['ftaiFeatures']`，`ftai.client.external` 列出 `@ftai/client-app` 等模块          |
| `ctx.slots.register()`                      | `ctx.ftaiFeatures.register()` 的各个字段，见[挂载点](./reference/slots.md)                |
| `main` 和 `sidebar.panellist`               | `view`：`view.component` 是页面内容，`view.rail` 是导航栏入口                                      |
| `sidebar.right.pane.tab`                    | `sidePanelTab`                                                                                     |
| `conversation.input.right`                  | `composer.toolbar`                                                                                 |
| `tool.call.toolview`                        | 没有对应的挂载点，改用 `markdownBlocks`                                                            |
| `conversation.chat.node`                    | 没有对应的挂载点                                                                                   |
| `contextMenu.*`                             | 没有对应的挂载点                                                                                   |
| `ctx.locale.register(ns, { zh, en })`       | `ctx.ftaiFeatures.createMessageScope({ 'zh-CN': …, 'en-US': … })`，组件中用 `useMessages()`        |
| `@deepseek-ai/dsh-client-ui-*` 中的组件     | `@ftai/plugin-sdk/app` 中的组件，见[应用组件与 API](./reference/app-api.md)               |
| `require('react')`                          | 正常 `import`，由 `@ftai/client-react` 提供                                                        |
| `ctx.sessions`、`ctx.workspaces` 等前端服务 | 前端只注入 `ftaiFeatures` 和 `remote`。部分状态可以通过 `useWorkspace()`、`useChat()` 等 hook 取得 |
| 请求插件自己的 HTTP 路由                    | `ctx.remote.<命名空间>`                                                                            |

下面是注册一个输入框按钮的对比：

::: code-group

```ts [DeepSeek Harness]
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { WeatherButton } from './WeatherButton.tsx'

export const inject = ['slots']

export function apply(ctx: Context): void {
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'acme-weather',
    order: 100,
  }, WeatherButton))
}
```

```ts [FtAi]
import type {} from '@ftai/plugin-sdk/features'
import type { Context } from 'cordis'
import enUS from './i18n/en-US.ts'
import zhCN from './i18n/zh-CN.ts'
import { createWeatherButton } from './WeatherButton.tsx'

export const name = '@acme/weather'
export const inject = ['ftaiFeatures']

export function apply(ctx: Context): void {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': zhCN, 'en-US': enUS })
  ctx.ftaiFeatures.register({
    id: 'acme-weather',
    name: () => messages.t('name'),
    description: () => messages.t('description'),
    composer: { toolbar: createWeatherButton(messages) },
  })
}
```

:::

组件不持有 `ctx`，所以由工厂函数接收文案作用域：

```tsx
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { Button, useMessages } from '@ftai/plugin-sdk/app'

export function createWeatherButton(messages: MessageScope) {
  return function WeatherButton() {
    const { t } = useMessages(messages)
    return <Button variant="ghost" size="sm">{t('weather')}</Button>
  }
}
```

`name`、`description` 和 `weather` 这三条文案要写进 `src/client/i18n/` 的两个语言文件。

用户在设置页修改地址时，前端调用后端的 `setEndpoint`。配置保存在后端的配置文档中，前端不需要在启动时再传一次。调用 Remote 方法时，要在 `ctx.inject(['remote.acmeWeather'], …)` 的回调中把调用方法交给状态对象，组件再通过状态对象发起调用，模板生成的 `src/client/remote.ts` 演示了这种写法，详见[在前端调用](./remote.md#在前端调用)。

样式和资源也有几点不同：

- 样式写在 CSS 文件中，类名带插件 id 前缀。颜色和圆角只使用 [FtAi 的设计 token](./ui.md#样式)，DeepSeek Harness 的 CSS 变量在 FtAi 中不存在。
- 前端的产物必须是单个 `lib/client.js`，FtAi 也没有提供插件资源的路由。图片要内联进产物，也不能使用需要单独文件的 Web Worker。

### 7. 修改插件的说明

模板已经带有 `locale/zh-CN.json` 和 `locale/en.json`，其中是示例文案。请把旧插件 `locale/zh.json`、`locale/en.json` 中的 `meta.title` 和 `meta.description` 填进去，并修改 `package.json` 的 `description` 和 `README.md`。FtAi 读取 `meta.title`、`meta.description`，以及契约 2.2.0 起的 `meta.data`，不读取 `meta.detail`，也不读取 `./icon` 导出。插件详情页的长篇说明来自包根目录的 `README.md`。

### 8. 构建、试用和发布

```bash
pnpm build
```

构建通过后，确认代码中已经没有旧的引用。下面的命令应该没有任何输出：

```bash
grep -rn "@deepseek-ai/" src package.json
```

然后按[快速开始](./quickstart.md#在本机安装试用)的方法在本机试用，确认无误后发布到 npm：

```bash
pnpm publish --access public
```

刚发布的版本要填写「包名@版本」才能立即安装，原因见[版本冷却](./publish.md#版本冷却)。

用户只能按包名从 npm 源安装。如果你原来让用户通过 `dsh plugin add github:…` 或压缩包安装，或者依赖 `prepare` 脚本构建，这些方式在 FtAi 中都不可用。依赖也不能带安装脚本，详见[发布与安装](./publish.md#安装时的检查)。

## 包名和版本

请为适用于 FtAi 的插件使用新的包名，不要把它作为原有包的新版本发布。否则，DeepSeek Harness 的用户更新依赖时会安装到只能在 FtAi 中运行的版本，插件也就无法使用了。

新包的版本号可以从头开始。`ftai.contract` 由模板写好，含义见[版本兼容性](./reference/compatibility.md#声明版本要求)。

## 同时支持两个平台

如果要继续维护 DeepSeek Harness 版本，建议把业务逻辑放进一个不引用任何宿主接口的核心包，再为每个平台写一个很薄的插件包：

```text
packages/
├── weather-core/   # 业务逻辑，不引用 cordis 和任何宿主接口
├── dsh-weather/    # DeepSeek Harness 插件，包名 @acme/dsh-weather
└── weather/        # FtAi 插件，包名 @acme/weather
```

核心包发布到 npm 后，写进 FtAi 插件的 `dependencies`。它同样要通过[安装时的检查](./publish.md#安装时的检查)，也适用[版本冷却](./publish.md#版本冷却)的规则。只被前端使用且打包进产物的包写在 `devDependencies` 中即可。

> [!WARNING]
> **不建议把两套声明放进同一个包**
>
> FtAi 不读取 `dsh` 字段，DeepSeek Harness 也不读取 `ftai` 字段，所以安装检查并不禁止这种写法。但 pnpm 默认会一并安装 `peerDependencies`，`@deepseek-ai/*` 的包会全部进入 FtAi 的插件目录，两个平台的入口和构建产物也要分开维护。我们没有验证过这种写法，也不提供支持。

## 让 AI 编程助手完成迁移

迁移的大部分工作是机械的，适合交给 AI 编程助手。关键是先让它做评估，由你决定哪些功能可以放弃：

```text
把这个 DeepSeek Harness 插件迁移成 FtAi Desktop 插件。开始前请阅读
https://ftai.chat/desktop/docs/plugins/deepseek-harness.md 和 https://ftai.chat/desktop/llms-full.txt。

先不要修改代码。请列出插件用到的全部 @deepseek-ai/* 包、服务、事件和 cordis.patch.yml 中的行，
按文档分成「可以直接对应」「需要换一种做法」「目前无法迁移」三类，并说明哪些功能会丢失。等我确认后，再按文档的步骤迁移。

完成标准：pnpm build 通过；src 和 package.json 中没有 @deepseek-ai/；后端的 inject 和 ctx.inject() 中的服务都在服务清单中；
npm pack --dry-run 的结果符合发布前检查的要求。
```

更多用法见[使用 AI 编程助手开发](./agents.md)。

## 常见问题

**能不能把 `@deepseek-ai/*` 包写进 `dependencies` 继续使用？**

依赖宿主的包不能这样用。运行时只有 `cordis` 和 `@ftai/plugin-sdk/host` 会解析到 FtAi 自带的那一份，`@deepseek-ai/cordis` 是另一份框架，在它上面注册的服务和插件与 FtAi 无关，`@deepseek-ai/dsh-*` 提供的服务在 FtAi 中也不存在。`@deepseek-ai/schemastery` 是例外，插件进程自带一份，可以照常引入。其余工具库建议换成普通的第三方库，例如配置校验改用 zod，这样 `package.json` 中就不会再有 `@deepseek-ai/*`。

**Cordis 的写法需要改吗？**

大多不需要。`apply`、`inject`、`Service`、`ctx.on()`、`ctx.effect()` 和 `ctx.inject()` 都可以继续使用，只需要更换 import。不过两份 Cordis 的版本不同：DeepSeek Harness 使用 `@deepseek-ai/cordis`，FtAi 使用 `cordis` 4.0.0-rc.12。个别接口可能有差异，请以类型检查的结果为准。

**`$DSH_HOME` 下的文件还能读吗？**

FtAi 不设置 `DSH_HOME`，也不读取 DeepSeek Harness 的 profile，依赖这个路径的代码要修改。插件自己的文件请放进 `ctx.localInstall.dataDir`（用户的数据，卸载时默认保留）或 `cacheDir`（可以重新下载的内容，卸载时删除），这两项从契约 2.2.0 起提供；小块的结构化数据用 `ctx.storageDomain`，配置用 `ctx.settings`。

**迁移后还能读到旧的会话数据吗？**

FtAi 不导入 DeepSeek Harness 的会话，所以插件在 DeepSeek Harness 中写入的记录不会迁移过来。迁移后的插件从 FtAi 自己的会话开始积累数据。
