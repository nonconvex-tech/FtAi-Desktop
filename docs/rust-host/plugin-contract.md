# 插件契约（SDK 2.x）

> 发布口径：`@ftai/plugin-sdk` 与 `@ftai/plugin-host-api`（当前 `2.6.0`）已发布至 npm `latest`（`next` 停在旧版），安装时写明主版本 `@2`。插件界面一半采用 React 18.3.1，开发流程见 [plugin-react-porting.md](plugin-react-porting.md)。

写给为桌面端开发插件的团队与开发者，随 `@ftai/plugin-sdk` 2.x 发布。契约版本就是 SDK 的版本（见「版本与兼容」）。文中的服务表、扩展点表、挂载点表、设计 token 表与公开接口表由 SDK 生成（`node scripts/build/plugin-contract-doc.mjs`），由 CI 校验与代码一致。

SDK 2.x 起插件后端运行在 FtAi 自己的插件进程里，不再是 0.12 插件。按 0.12 契约（SDK 1.x）写的插件可照 [移植指南](porting-guide.md) 迁过来，其中的对照表逐项列出 0.12 写法在 SDK 2.x 里的对应。

## 一个插件是什么

一个 npm 包。它可以只有插件后端（改 Agent 行为）、只有插件前端（加界面），也可以两者都有。

| | 插件后端 | 插件前端 |
|---|---|---|
| 运行位置 | 插件进程：桌面端起的 Node 进程，所有插件共用一个 | 渲染进程 |
| 写法 | Cordis 插件（上游 `cordis` 4），宿主接口来自 `@ftai/plugin-sdk/host`，写法与 0.12 插件相似 | React 18.3.1 组件，经 `ctx.ftaiFeatures` 注册一份功能定义 |
| 声明 | `package.json` 的 `ftai.host` 指向插件后端的入口 | `package.json` 的 `ftai.client`：`entry` 是构建预设的产物 `./lib/client.js`，`external` 列出它引用的应用共享行（`@ftai/client-react`、`@ftai/client-app`） |
| 构建 | tsc 产出 ESM；有 remote 时再运行 `ftai-plugin-remote` | `@ftai/plugin-sdk` 的客户端构建预设（TSX，不接 SFC） |
| 前后端通信 | `@Remote` 方法提供 remote；工具结果里给出代码块 | `ctx.remote.<命名空间>` 调用；按代码块语言名渲染成组件 |

同一个包里还要加载别的插件时写 `ftai.plugins`：`[{ "entry": "./lib/search.js", "config": { ... } }]`，入口是包内的路径，身份都算这个插件，一起加载、一起撤销，一行失败整个插件失败；`config` 按那个模块自己的 `Config` 校验，配置文档只管 `ftai.host` 那一行。不能改别的插件的配置或开关。

前后端写在同一个包里。`package.json` 还必须有 `ftai.contract`（见「版本与兼容」）：有 `ftai.host` 或 `ftai.client`、并有本版本支持的 `ftai.contract` 的包才能安装，其余一律拒绝（「不是为 FtAi 开发的插件」）。插件装上后两半一起加载、一起停用与卸载：插件前端随插件的开关当场出现或撤销，升级后当场换成新版本，窗口不刷新。插件前端出错（加载失败、激活时抛错）只影响它自己，应用照常启动。

## 从模板开始

`@ftai/plugin-sdk` 带一个同时包含前后端的插件模板，用它生成新插件：

```bash
npx --package=@ftai/plugin-sdk ftai-create-plugin my-plugin --name @scope/my-plugin
```

生成的插件可以直接构建：插件后端注册一个工具并提供一个 remote 方法，插件前端注册一个功能，用 Markdown 代码块把工具结果渲染成卡片，卡片上的按钮直接调用 remote，文案中英两份。包名、插件 id 与由 id 派生的工具名、代码块语言名、remote 命名空间都已换成新插件的；`--id` 可另指插件 id。结构与约束见生成目录里的 `README.md`。模板本身在桌面端仓库里随 SDK 一起构建，SDK 或挂载点类型的改动不会让模板悄悄失效。

SDK 提供：

| 入口 | 内容 |
|---|---|
| `@ftai/plugin-sdk/host` | 插件后端的接口：宿主服务与扩展点的类型、`defineTool`、agent 的句柄与 `createUserMessage`、插件记录与会话投影、remote（`TypertRemoteService`、`@Remote`、`RemoteError`）。见「可以依赖的服务」 |
| `@ftai/plugin-sdk/features` | 挂载点类型与 `ctx.ftaiFeatures` 的类型（只有类型，`import type` 引用） |
| `@ftai/plugin-sdk/app` | 应用公开给插件前端的组件与接口（见「应用的组件与接口」） |
| `@ftai/plugin-sdk/remote` | 插件前端经 `ctx.remote` 调用插件后端的类型：命名空间表、结果 `RemoteResult`、流与 `$stream`（只有类型，见「前后端通信」） |
| `@ftai/plugin-sdk/tokens` | 插件前端可用的设计 token 清单（见「设计 token」） |
| `@ftai/plugin-sdk/vite` | 插件前端的构建预设 `defineClientConfig` |
| `@ftai/plugin-sdk/tsconfig.host.json`、`tsconfig.client.json` | 前后端的编译选项，插件的 tsconfig 继承它们 |
| `ftai-plugin-remote` | 在 `tsc` 之后为插件前端生成 remote 的调用描述与类型 `lib/remote.*`（见「前后端通信」） |
| `ftai-create-plugin` | 由模板生成插件 |
| `ftai-migrate-plugin` | 把按 0.12 契约写的插件改成 SDK 2.0 的写法（见移植指南） |

`ftai-plugin-typert` 只给按 0.12 契约写的插件用，随 0.12 宿主一起退役。

## 依赖声明

- **插件后端引用的宿主接口**：`@ftai/plugin-sdk` 与 `cordis` 写进 `devDependencies`，`cordis` 的版本取 SDK `peerDependencies` 里的那个，**不得打包进产物**，也不用写进 `peerDependencies`。插件进程把对 `cordis`、`@ftai/plugin-sdk/host` 的引用解析到桌面端自带的那一份。
  - 原因：插件进程里这两者必须只有一份。宿主连接装在 SDK 的那一份里，插件之间注入服务靠同一个 `cordis`；打包第二份时调用宿主会失败，注册也会落到错误的作用域。
- **插件后端用到的第三方库**写进 `dependencies`，随插件一起装进用户的插件目录。每个包都要过安装门禁，也受 24 小时冷却（见「发布与安装」）。依赖不能带安装脚本（`preinstall`、`install`、`postinstall`，以及隐含 `node-gyp rebuild` 的 `binding.gyp`）：安装时不运行它们，这样的依赖会让整个插件装不上，插件目录保持安装前的样子。原生模块用按平台预编译的包（如 napi-rs 按平台发布的 `optionalDependencies`）或 WASM。
- **插件前端**：用到、由构建预设打进 `lib/client.js` 的库（组件库、图标、独立状态库等）写进 `devDependencies`，它们只在构建时用，写进 `dependencies` 会被装进插件目录。预设把打进产物的第三方包记在 `lib/client.packages.json`，许可声明据此列出。React/ReactDOM 18.3.1 及 JSX 五模块由构建预设改写为请求共享行，写进 `devDependencies` 供类型检查，不能自行打包第二份运行时。插件前端用的 `cordis`（`Context` 的类型）与 `@ftai/plugin-sdk` 只为类型，同样写进 `devDependencies`；产物里对 `cordis` 的值引用由构建预设留给应用共享的那一份。
- 只有 `dependencies` 会装到用户机器上；`devDependencies` 与 `peerDependencies` 不装。

## 版本与兼容

| 版本 | 定义者 | 含义 |
|---|---|---|
| 契约版本 | 我们 | 即 `@ftai/plugin-sdk` 的版本：插件后端的服务与扩展点、挂载点、公开接口与构建产物的约定。每个桌面端版本实现一个确定的契约版本 |
| 桌面端版本 | 我们 | 应用自己的版本；发布说明写明它实现的契约版本 |

### 契约版本

- **major**：不兼容的变更——删除服务、扩展点、挂载点或公开接口，改变它们的形状或语义，改变构建产物或插件清单（`ftai.host` 等）的约定。
- **minor**：只增不改——新的服务、扩展点、挂载点、接口或可选字段。宿主的扩展点表新增公开条目时，SDK 随之出 minor。
- **patch**：不改约定的修正——类型更准确、文档、构建预设与命令行工具的缺陷。
- 插件写它要求的契约版本范围，即用到的最低版本：`"ftai": { "contract": "^2.0.0", "host": "./lib/index.js" }`，只接受 `^X.Y.Z` 这一种写法。`ftai-create-plugin` 写入生成时 SDK 的版本；插件用到更新的接口时，作者把它提上去。
- 例外：SDK 2.1.0 把 `ctx.agents.list()` 从同步改成 Promise，属于不兼容的改动，仍只提 minor：当时 2.0.0 还在预发布阶段，没有外部插件依赖该方法，同步版也只列本进程见过的句柄。
- 例外：SDK 2.2.0 有三处改了已有接口的行为，同样只提 minor（发布时 2.x 仍在预发布阶段）；之后不再有这类例外，不兼容的改动一律升 major。
  - 插件的拦截点失败（抛错、超时、插件进程不在、答复形状不对）由「拒绝」改成「当它没表态」，要照旧失败即拒绝的在 `ctx.on` 或 `ctx.tools.guard` 的选项里写 `failClosed: true`。
  - `permissionPresets.set` 切到完全访问要用户先允许，否则报 `permission/full-access-not-allowed`，会话不动；收紧与切到别的预设照旧。
  - 插件的网页路由只收本机回环与用户加的可信 Host，带 `Origin` 时要与 Host 相同，不符的答 403。
- SDK 2.3.0 加了能力声明（见「能力声明」），只对契约写到 `^2.3.0` 及以上的插件强制，更早的照旧加载，是只增不改。同一版本里代答审批改成要用户按插件授权：没授权时插件的批准当它没表态、照常弹卡，切到完全访问从全局开关改成按插件授权。2.3.0 还给摘要卡片的行加了可选的行尾操作 `ChatSummaryRow.action`（见「摘要卡片」）；用到它的插件把契约写到 `^2.3.0`。
- SDK 2.4.0 加了 Agent 预设（`ctx.agentPresets`，能力 `presets.register`）与读历史会话（`ctx.sessionPersistence`、`ctx.sessionQuery`、`ctx.sessionProjectionCache`，能力 `sessions.history`），`ctx.agents.create` 的 `meta` 多收 `agentPreset`，只增不改；用到它们的插件把契约写到 `^2.4.0`。
- SDK 2.5.0 加了 FTShare 短期访问令牌服务（`ctx.ftshare.accessToken()`，危险能力 `ftshare.token`，按插件与 FtAi 登录用户授权），只增不改；用到它的插件把契约写到 `^2.5.0`。
- SDK 2.6.0 加了消息来源的类型（`MessageFeed`、`FeedEvent` 与 `ctx.messageFeeds`，见「提供消息来源」），`ctx.agents.create` 多收 `workspaceId`（建在项目里，见「驱动 Agent」），只增不改；用到它们的插件把契约写到 `^2.6.0`。
- 桌面端只实现一个 major，实现的就是与它同时发布的 SDK 版本。安装门禁核对桌面端实现的契约版本是否满足插件的范围，不满足就拒绝，并说明插件要求的范围。桌面端升级后，宿主启动时对已装的插件做同样的核对，不满足的不加载，插件页标出「与当前版本的 FtAi 不兼容」。
- 按 0.12 契约（`^1.x`）写的插件在 SDK 2.x 的桌面端上不加载，照移植指南迁过来。
- 插件前端引用的行另外核对：`ftai.client.external` 列出的每一行都必须是当前桌面端提供的应用共享行（`@ftai/client-react`、`@ftai/client-app`）。引用不提供行（如已退役的 `@ftai/client-vue`）的插件安装与启动时均会被门禁拒绝，前后端两半都不加载。
  - 插件页标出需要升级的插件，以及它引用、而桌面端不提供的行。插件包、配置与停用状态不动，可以卸载；升级到只引用现有行的版本后恢复。
  - 只有插件后端的插件，以及插件前端不引用任何行、或只引用现有行的插件，不受影响。
  - 安装拒绝与启动时不加载用同一个错误码 `plugin_client_unavailable`，参数是「包名@版本」与桌面端不提供的行：安装失败时在错误的 `details.packages`、`details.rows` 里（几个包被拒时行取并集，去重后排序），插件页的加载失败在 `rows` 里。
  - 契约范围不满足、或不是为 FtAi 开发的插件，照旧先按那两条报出。

### 废弃

- 要删除或改形状的服务、扩展点、挂载点与接口，先在 SDK 里标 `@deprecated` 并给出替代，本文的表里随之注明。
- 废弃后至少保留 8 周、跨过两个桌面端 minor 版本，再随下一个契约 major 删除。
- 不做跨 major 的兼容层：一个桌面端版本只实现一套契约。

### cordis

插件进程用的 `cordis` 版本由桌面端固定，SDK 的 `peerDependencies` 写明。换 `cordis` 的版本改变了插件可见的行为时，按上面的规则加契约版本。

插件前端的声明在 SDK 2.0 起是 `ftai.client`，取代 0.12 的 `dsh.client`（`platform` 与 `inject` 不再要，激活顺序按 `external`，等服务靠插件自己导出的 `inject`）；`ftai-migrate-plugin` 会改好。

插件前端与插件后端用同一个上游 `cordis`：页面上只有应用带的那一份，插件前端的 `Context` 从 `cordis` 引入。按 0.12 写法写的插件前端照下表改，`ftai-migrate-plugin` 会改好：

| 原来 | 现在 |
|---|---|
| `import type { Context } from '@deepseek-ai/cordis'` | `import type { Context } from 'cordis'` |
| `import type {} from '@deepseek-ai/dsh-api-gateway/client'`（`ctx.remote` 的类型） | `import type {} from '@ftai/plugin-sdk/remote'`；只用本包的命名空间时，引用生成的 `<包名>/remote` 就带上了 |
| `@deepseek-ai/dsh-typert-protocol` 的 `RemoteResult`、`TypertRemoteNamespaceMap` | `@ftai/plugin-sdk/remote` 的 `RemoteResult`、`RemoteNamespaceMap` |
| 插件前端扩充 `@deepseek-ai/dsh-typert-protocol` 的 `RemoteErrorDetailsMap` | 去掉：界面一侧的错误码表沿用插件后端在 `@ftai/plugin-sdk/host` 登记的那一份 |
| `devDependencies` 里的 `@deepseek-ai/*` | `cordis` 与 `@ftai/plugin-sdk` |

## 可以依赖的服务

插件后端可以依赖的服务由宿主的扩展点表生成，经 `@ftai/plugin-sdk/host` 使用，下表就是表里的公开服务。宿主新增公开服务时，下表随之增加。

<!-- BEGIN GENERATED host-services (scripts/build/plugin-contract-doc.mjs) -->

| 服务 | 用途 | 插件里的写法 |
|---|---|---|
| `tools` | 注册模型可调用的工具（0.12 的 `ctx.tools`）。 | `ctx.tools.register(defineTool({ … }))`、`guard()`、`await get()`、`schemas()`、`executionMode()`、`execute()`；只对一个会话生效的写在 `agent.ctx.tools` 上 |
| `systemPrompt` | 系统提示词的段、运行环境段、变量与工具提供者（0.12 的 `ctx.systemPrompt`）。`agent` 给出时只对这个 agent 生效；经回调取值的内容在每一步组装之前取好，失败或超时时这一轮以错误结束。 | `ctx.systemPrompt.section({ … })`、`context()`、`variable()`、`tools()`、`suppressRuntimeContext()`、`await assemble()`、`refreshContext()`；只对一个会话生效的写在 `agent.ctx.systemPrompt` 上 |
| `pluginRemote` | 插件后端给界面的 remote（0.12 的 `TypertRemoteService`）：SDK 的 `TypertRemoteService` 用它挂载命名空间，界面经宿主协议的 `pluginRemote.*` 调用。 | 服务继承 `TypertRemoteService`，方法标 `@Remote`（见「前后端通信」） |
| `sessions` | 会话日志（0.12 的 `ctx.sessions` 与 `appendPluginRecord`）。 | `appendPluginRecord()`；`await ctx.sessions.create()`、`get()`、`list()`、`fork()`、`flush()`，`registerMessageProjection()`；读日志用句柄的 `session.readHeader()`、`readEvents({ fromSeq, toSeq })`、`readSurface()`、`readSeq()`、`ownEvents()`、`deriveMessages()` 等；读会话里的状态用 `ctx.sessionProjections` |
| `agentPresets` | Agent 预设（0.12 的 `ctx.agentPresets`，SDK 2.4.0 起）：内置的 `ftai` 加插件注册的。会话建立时定下预设（会话头的 `agentPreset`），第一轮之前可以换（记 `agent-preset/selected`），之后锁定。预设不在了的会话能看，不能接着对话（发送与开轮报 `agent-preset/not-found`）。默认预设只由用户在设置里改。 | `await ctx.agentPresets.list()`、`resolve(id)`、`presetForSession(session)`、`composedPreset(agent.ctx)`、`select(agent, id)`、`mount(agent.ctx, id)`；注册要声明 `presets.register`：`await ctx.agentPresets.register({ id, name, persona, tools, plugins })` |
| `sessionPersistence` | 只读地读用户全部的会话，含不在内存里的（0.12 的 `ctx.sessionPersistence` 的读取部分，插件进程据此另给 `sessionQuery`）。要声明 `sessions.history`。只读：不读进内存、不取写锁，写会话照旧经 `sessions`。还没落盘的新会话不在这里。 | 要声明 `sessions.history`：`await ctx.sessionPersistence.list()`、`stat(id)`、`open(id, 'read')` 得到只读句柄，`handle.read(offset, length)`；建在它上面的 `ctx.sessionQuery.listSessions()`、`readSession(id)`、`readTitle(id)`、`observeSession(id)`；冷会话的投影用 `ctx.sessionProjectionCache.cachedSnapshot()`、`coldSnapshot()` |
| `agents` | agent 的生命周期（0.12 的 `ctx.agents`）。经这里拿到的 agent 不按空闲卸下，直到 `dispose` 或插件进程退出。`create`、`resume` 的 `env` 给模型在这个会话里跑的命令加环境变量，随持有一起撤掉。要的模型路由没有时报 `llm/provider-unavailable`，`details` 是 `{ provider, reason }`（`reason` 如 `signed-out`、`unreachable`，没说明时为 null）。 | `ctx.agents.create({ meta, agentOptions, setup })`、`resume({ resumeSessionId })` 得到 `{ agent, dispose }`；`await ctx.agents.list()`、`roots()`、`isOwnedBy()`；`get(id)` 只认本进程见过的 agent |
| `turn` | 驱动一个 agent（0.12 的 `Agent` 上的方法）：SDK 包在 agent 的句柄上。子 agent 的会话拒绝写入。 | 经 agent 的句柄：`await agent.followup(message)`、`steer()`、`inject()`、`send()`、`cancel()`、`whenIdle()`、`runMaintenance()`；`await agent.status`、`agent.options`；收件箱在 `agent.inbox` |
| `agentDefaultModel` | 新对话的默认模型（0.12 的 `ctx.agentDefaultModel`）。 | `ctx.agentDefaultModel` |
| `fs` | 文件（0.12 的 `ctx.fs`）：与文件工具同一套路径解析与写入。不是权限边界（TS 插件进程本来就能读写本机文件）。 | `ctx.fs.resolve()`、`stat()`、`lstat()`、`readBytes()`、`readByteRange()`、`readText()`、`streamText()`、`listDir()`、`watch()`、`processPath()`、`processPathFromHostPath()`、`fileUrl()`、`contains()`；写文件用 `ctx.fs.writeBytes(target, bytes, { execution, expected })` 或 `writeText(target, text, { execution, expected })`，编辑用 `editText(target, edit, { execution, expected })` |
| `fsWatch` | 监听文件变化（SDK 的 `ctx.fs.watch`）。不是单独的 `ctx` 服务：实现在文件插件里，不属于 Agent 核心的文件服务。 | 经 `ctx.fs.watch(target, { signal })`，插件不直接调用 |
| `attachments` | 附件（0.12 的 `ctx.attachments`）。 | `ctx.attachments.saveImages([{ data, mediaType, name }])`、`saveImage()`、`saveFile()`、`saveFileStream()`、`readImage()`、`readFileStream()`、`validateImage()`、`imageLimits` 等 |
| `llm` | 模型（0.12 的 `ctx.llm`）：注册模型路由、按 id 取模型信息、插件直接调用模型。 | `ctx.llm.registerRoute(route, credentials)`、`registerAdapter(routes, { stream })`、`resolveModelInfo(provider, model)`、`stream(options)`（输出用 `BlockAssembler` 拼）、`await listProviders()`、`listModels()`、`prepareCall()`、`resolveCallConfig()`、`discoverModels()` 等 |
| `approval` | 审批（0.12 的 `ctx.approval`）：读与切换会话的审批策略，工具执行中途申请批准。 | `await ctx.approval.config()`、`overrideOf(sessionId)`、`setPolicy(sessionId, policy)`、`request(exec, reason, displayReason)`；代答审批监听 `approval/request` |
| `workingDirectory` | 会话的工作目录（0.12 的 `ctx.workingDirectory`），与界面切换目录同一条路径。可以操作任意会话。错误码同界面：会话不存在或写不了时 `ftai-sessions/not-live`，目录不对时 `ftai-sessions/invalid-directory`。 | `ctx.workingDirectory` |
| `workspaceRegistry` | 工作区登记（0.12 的 `ctx.workspaceRegistry`），与界面同一份登记、同一条路径。 | `await ctx.workspaceRegistry.create(path, title?)`、`get(id)`、`list()`、`delete(id)`、`insertBefore(id, before?)`、`archiveSession(id, { stopActivity? })`、`unarchiveSession(id)`、`pinSession(id)`、`unpinSession(id)`、`resolveByPath(path)`、`archivedSessionIds()`、`pinnedSessionIds()` |
| `goals` | 会话的 Goal（0.12 的 `ctx.goals`），与界面同一条路径。错误码同 0.12 的 `GoalErrorCode`。可以操作任意会话，只有 `create` 拒绝子 agent 的会话。 | `await ctx.goals.get(sessionId)`、`create(sessionId, { objective, maxGoalRounds? })`、`edit(sessionId, ref, { objective?, maxGoalRounds? })`、`pause(sessionId, ref)`、`resume()`、`complete()`、`block(sessionId, ref, reason)`、`clear()`、`disarm(sessionId)` |
| `schedule` | 已安排的任务（0.12 的 `ctx.schedule`），与界面同一条路径。任务是宿主级的：可以往任意会话排任务，`catalog` 能看全部会话的。请求与结果按 JSON 传，类型在 SDK 里，由定时插件的边界类型生成。输入不合规时错误码同 0.12 的 `ScheduleInputError`。 | `await ctx.schedule.create(sessionId, request, signal?)`、`list({ sessionId })`、`catalog()`、`history(request)`、`delete(request, signal?)`、`update(request, signal?)` |
| `compaction` | 上下文压缩（0.12 的 `ctx.compaction`）。调用方中止时压缩收到取消，照常写下带错误的 `compaction/end`。失败的错误码是 `compaction/busy`、`compaction/cancelled`、`compaction/changed`、`compaction/summary`、`compaction/commit`。 | `await ctx.compaction.compactNow(sessionId, signal?, sourceCommandId?)`、`compactIfNeeded(sessionId, trigger, signal?)` |
| `subagents` | 子 agent（0.12 的 `ctx.subagents`）：与委派工具同一条路径，深度、并发上限、权限与审批都一样。提供者固定为 `spawn`、`fork`。 | `await ctx.subagents.startActivation({ provider, label, delivery, signal, request: { parent, prompt } })` 得到 `{ childId, messageId, result, dispose }`；`sendMessage()`、`interrupt()`、`listChildren()`、`listDescendants()`、`waitForChildren()`、`list()`，收会话 id |
| `jobs` | 后台任务（0.12 的 `ctx.jobs`）。工作跑在插件进程里，宿主登记任务、发控制信号；`caller` 是读取方的会话，同 0.12：归属会话的任务只有那个会话读得到，不给 `caller` 时只看得到不归属会话的。 | `await ctx.jobs.start({ kind, label, owner, run(job) { return { cancel, done } } })`；`list()`、`get()`、`read()`、`readAt()`、`kill()`、`wait()`、`remove()`；`ctx.jobs.events.subscribe(filter, listener)` |
| `userQuestions` | 向用户提问（0.12 的 `ctx.userQuestions`），与模型的 `ask_user_question` 同一条路：先过 `user-questions/request`，最后到界面的卡片。 | `await ctx.userQuestions.ask({ questions, sessionId, signal })`、`answer(sessionId, callId, answer)`；失败抛 `UserQuestionError` |
| `web` | 抓取（0.12 的 `ctx.web.fetch`），与 `web_fetch` 工具同一套地址校验与上限；搜索在 `webSearch`。 | `await ctx.web.search({ query, maxResults }, signal)`、`fetch({ url }, signal)`；失败抛 `WebError` |
| `webSearch` | 搜索（SDK 的 `ctx.web.search`）。不是单独的 `ctx` 服务：实现在搜索插件里，抓取在抓取插件里。 | 经 `ctx.web.search()`，插件不直接调用 |
| `skills` | Skill（0.12 的 `ctx.skills`）：与模型看到的同一份，受用户的开关管。`cwd` 不给时没有项目里的。 | `await ctx.skills.list({ cwd, signal })`、`snapshot()`、`get(name, { cwd })`、`register({ name, description, source, content, … })` |
| `commands` | 命令表（0.12 的 `ctx.commands`）：插件给用户用的斜杠命令，界面并进输入框的斜杠建议。 | `ctx.commands.register({ name, description, handler })`，只对一个会话生效的写在 `agent.ctx.commands` 上；`await ctx.commands.list(sessionId)`、`find(sessionId, name)`、`execute(sessionId, line)` |
| `permissionPresets` | 权限预设（0.12 的 `ctx.permissionPresets`）：读预设表与会话当前的预设，切换会话的预设。 | `ctx.permissionPresets` |
| `sandboxPolicy` | 沙箱策略（0.12 的 `ctx.sandboxPolicy`）：只读。写文件用 `ctx.fs`，跑命令用 `ctx.shell`，宿主围住。 | `await ctx.sandboxPolicy.resolve({ sessionId, execution })`、`overrideOf(sessionId)`、`defaultMode()`、`workspaceRoot()` |
| `sandbox` | 把命令围进沙箱（0.12 的 `ctx.sandbox`）：只包启动参数，由调用方自己起进程。 | `await ctx.sandbox.confine(argv, policy, signal)`，没有可用的运行器时抛 `SandboxUnavailableError` |
| `shell` | 在沙箱里跑命令（0.12 的 `ctx.shell`）。不收调用方的策略：带 `execution` 时按这次工具调用定下的模式，不带时按部署默认的模式（插件自己的命令），都断网。不弹审批：带调用的在工具入口已经审过。环境变量去掉凭据、上限 10 分钟，同核心的 bash。 | `const spec = await ctx.shell.resolve({ command, execution: exec })`，`const run = await ctx.shell.execute(spec)`，之后 `await run.result()`、`readOutput()`、`kill()`、`done` |
| `ftshare` | FTShare 访问令牌（见 docs/rust-host/plugin-capabilities.md）。要声明危险能力 `ftshare.token`，还要用户按插件授权：插件第一次调用时问桌面端的用户（仅允许本次、始终允许此插件、拒绝），最多等 60 秒；授权按插件与 FtAi 用户记，换用户登录时重新问。没授权、用户拒绝、超时或桌面端没开时报 `ftshare/not-allowed`，未登录报 `ftshare/signed-out`，取令牌失败报 `ftshare/unavailable`。一方插件声明即可、不要授权；不归属插件的调用（经 `agent.ctx`）一律 `ftshare/not-allowed`。 | `ctx.ftshare` |
| `credentials` | 凭据（0.12 的 `ctx.credentials`），按插件隔离：记录与 `set`、`unset` 只在调用方插件自己的空间里；`resolve`、`describe` 先查自己的空间，再查插件进程的启动环境，别人保管的（FtAi 里配的、别的插件存的、0.12 留下的）要先声明 `credentials.shared`（没声明时报 `plugin/capability-not-declared`），再经用户在界面上允许才读得到，没允许时按没配置答。一方插件读别人保管的不要允许。隔离只在接口这一层：插件进程里的插件之间没有隔离。不归属插件的调用（经 `agent.ctx`）报 `forbidden`。 | `await ctx.credentials.resolve(credentialRef('X'))`、`describe()`、`set()`、`unset()`；记录用 `readRecord(credentialKey(scope, id))`、`describeRecord()`、`listRecords()`、`modifyRecord(key, mutate)`、`deleteRecord()`；变化监听 `credentials/reference-updated`、`credentials/record-updated` |
| `loader` | 启停插件（0.12 的 `ctx.loader`，FtAi 没有条目树，只开放开关）。与插件页同一条路径，开关记进 `disabled.json`，重启后保持。 | `ctx.loader` |

<!-- END GENERATED host-services -->

- `agents` 与 `turn` 不直接用：`ctx.agents` 给出 agent 的句柄，`turn` 的方法包在句柄上，写法见「驱动 Agent」。发起者（`ctx.agents.currentInitiator()` 等）在插件进程里实现。
- 另有几项在插件进程里实现：`ctx.sessionProjections`（会话投影）、`ctx.storage` 与 `ctx.storageDomain`（插件自己的结构化数据）、`ctx.settings`（插件自己的配置文档）、`ctx.subprocess`（子进程）、`ctx.localInstall`（2.2 起：插件自己的数据目录 `dataDir` 与缓存目录 `cacheDir`，与本机的 `ftai`：`cli.path` 与运行它要带的 `cli.env`，见下）、`ctx.invocation`（remote 方法里这次调用的信息）、`ctx.webServer`（插件的 HTTP 路由）与 `ctx.connection`（`/api` 下的精确路由与放行）。`cordis` 自带的 `ctx.logger`（写进宿主日志）、`ctx.effect`、`ctx.on`、`ctx.inject`、`ctx.get` 照常可用。
- `ctx.localInstall` 给要在本机落大文件或拉起外部应用的插件。文件按删了能不能找回来分两处：
  - 用户的数据放进 `dataDir` 下自己的子目录（`storages/` 与 `settings.json` 归存储与配置）。卸载插件时默认留下，重装后接着用；用户在卸载确认里勾选删除时，整个目录一起删掉。
  - 能重新得到的内容（下载的运行包、缓存）放进 `cacheDir`。插件没在运行时宿主可能清空它，插件要能自己重新下载；卸载时一定删掉。用户的数据不要放在这里。
  - 插件停用、卸载时，宿主先等插件收尾（`ctx.effect` 返回的清理可以是异步的，最多等 20 秒），再删目录：插件在清理里停掉自己起的进程，并等它停下。
  - 两个目录的大小显示在插件详情与设置「存储空间」里；插件在 `locale/*.json` 的 `meta.data` 里用一句话说明自己的数据是什么（见下面的「显示名称」），卸载确认照它写。

  运行 `ftai` 时带上 `cli.env`，不增不减：那是后台服务启动时的全部 `FTAI_*`，`ftai` 带的 `FTAI_*` 与在跑的后台服务不同时会替换掉它（`ctx.subprocess` 会去掉 `FTAI_*`，要经 `env` 显式交回）；交给外部应用时，也要它把这一份原样交给它起的 `ftai`。宿主旁边没有 `ftai` 时 `cli` 为 undefined。
- 不在这里的不做承诺，包括宿主自己的其他服务，以及一方插件用的内部服务。内部服务声明在仓库里不发布的 `@ftai/plugin-sdk-internal`，宿主对非一方插件拒绝调用。
- 依赖了宿主尚未提供或不再提供的服务（对照表里有这一行）时，插件在加载时失败，提示写明服务名与替代，其余插件照常加载。依赖的名字不在对照表里时照常等待：它可能由别的插件提供。
- 要用户批准时，在工具定义里写 `needsApproval: true`，或在 `tools/pre-execute` 里返回 `{ kind: 'ask', reason }`。插件可以在 `approval/request` 里参与应答审批，答 `allowed-once` 等于用户批准这一次；调用 `next` 拿到拒绝或取消之后改成 `allowed-once` 不算数（与 0.12 不同）。
- 工具要写会话的沙箱不许写的位置（如只读会话里写文件、写工作区以外）时，在工具定义里写 `sandboxEscalation: true`，同核心的文件工具：
  - 宿主给参数表加上 `sandbox_permissions` 与 `justification`（写法与说明同 write、edit），`parameters` 里不能自带；两个参数在 `execute` 的参数里读得到。
  - 模型申请时，宿主在执行之前经审批定下这一次的模式（「替我审批」时由审查者事先放行）；两个参数不成对、没批准时工具不执行，模型收到说明。批准只管这一次调用。
  - `ctx.fs.writeBytes` 带着这次调用（`execution: exec`）写入时按这个模式围住；越界被拒的 `FsError` 说明里带被拒标记与提权提示，原样抛出即可。

### 扩展点

宿主在 Agent 运行中触发的扩展点，插件用 `ctx.on(名字, 监听者)` 监听，随插件撤销；`agent.ctx.on(名字, 监听者)` 只收到这个 agent 的，随它卸下撤销。监听者的参数见 `@ftai/plugin-sdk/host` 对 `cordis` 的 `Events` 的类型扩充。

<!-- BEGIN GENERATED host-points (scripts/build/plugin-contract-doc.mjs) -->

| 扩展点 | 方式 | 说明 |
|---|---|---|
| `tools/pre-execute` | 拦截 | 工具执行前：放行、拒绝、取消，或要求审批。默认放行，工具本身要求审批时询问。监听要声明 `tools.intercept`。TS 插件的 `allow` 代答这个默认询问：要声明 `approval.answer` 并经用户授权，否则照常弹卡、卡上写明插件的建议；代答不弹卡、记为插件代答，审批策略 never 时仍被拒、「替我审批」时仍交审查者；规则给的询问与拒绝盖不过。监听者失败当它没表态，带 `failClosed` 的按拒绝。 |
| `tools/execute` | 拦截 | 包住工具执行：调用 `next` 得到结果（可以再调用一次重试），可以换 `exec.signal`，改不了参数与调用身份，也去不掉调用方的取消。工具可能跑很久，不设超时。监听者失败当它没表态：没调用 `next` 时照常执行工具，拿到过结果时用它；调用了还没拿到（插件进程不在时工具随之停下）与带 `failClosed` 的这次调用按失败收。 |
| `tools/post-execute` | 拦截 | 工具结果写进会话之前：收下、换内容、拦下或追加上下文。不调用 `next` 时宿主补跑下游，下游拦下则拦下。监听者失败当它没表态，结果照下游的；带 `failClosed` 的换成固定的失败文本，不回退到原文。 |
| `tools/result` | 观察 | 工具结果定下了（按模型给的顺序，紧接着记成 tool/result）。观察点，不等答复。 |
| `tools/change` | 观察 | 工具注册或按 agent 的收起变了：重新读 `ctx.tools.schemas()`。观察点，没有载荷，不按 agent 过滤。 |
| `agent/created` | 等待 | agent 建好：在这里按会话注册工具、提示词段与收起工具，从第一步起生效。新会话（`startup`）在交给调用方之前发：建会话、发送新会话的第一条消息时在输入排进队列之前，分叉（含侧聊与编辑重发）时在返回新会话之前；监听者失败时会话不建，错误原样交回调用方，输入退回。续上已有的会话（`resume`）与新建的子 agent 在第一步之前发，监听者失败只记日志。 |
| `agent/assistant-stream` | 观察 | 模型的流式输出：每次模型调用按 start、若干 chunk、end 的顺序发。 |
| `session/event` | 观察 | 每条落盘的会话事件；插件的会话投影由它驱动。 |
| `session/created` | 观察 | 会话进了宿主的内存：新建的、读进来查看或续上的都算。同一个会话之后的 `session/event` 都在它之后。不能否决。 |
| `session/disposed` | 观察 | 会话从宿主的内存卸下：之后的 `session/event` 不会再有，排在 `agent/disposed` 之前。 |
| `session/flush` | 等待 | 一批事件写下之后（`ctx.sessions.flush` 时再发一次）：排在这批的 `session/event` 之后，宿主按顺序等监听者。插件据此落盘自己缓冲的事件。写入不等它；只有 `ctx.sessions.flush` 能拿到监听者的失败，其余的只记日志。 |
| `agent/disposed` | 观察 | agent 从宿主内存卸下：按它留的注册随之撤销。再用到这个会话时它是一个新的 agent，再发一次 `agent/created`。 |
| `agent/status` | 观察 | agent 在空闲与运行之间切换。 |
| `agent/error` | 观察 | 一步或一轮失败。 |
| `agent/inbox/inserted` | 观察 | 一条消息进了收件箱。 |
| `agent/inbox/claimed` | 观察 | 一条消息从收件箱被这一轮认领。 |
| `agent/inbox/discarded` | 观察 | 一条消息从收件箱丢弃（撤下、删除、清空）。 |
| `agent/pre-step` | 拦截 | 一步开始之前：内层默认给出认领的输入与有变化时的运行环境快照，监听者在后面追加消息、替换消息或否决这一步（这一轮以blocked 结束）。消息随之落盘。不调用 `next` 时宿主补跑下游，下游否决则否决。监听者失败当它没表态，带 `failClosed` 的否决。 |
| `agent/request` | 拦截 | 模型调用发出之前：调用 `next` 得到这次的配置，返回替换后的配置可以换路由、推理强度与输出上限。换到没注册的路由时这一轮以错误结束；监听者失败当它没表态，用下游的配置，带 `failClosed` 的这一轮以错误结束。 |
| `agent/request-error` | 拦截 | 一次模型请求失败：返回 `{ kind: 'retry' }` 立即再请求一次（退避由监听者自己等），不计入内置重试；默认不接手，走内置的重试判断。超时或崩溃按不接手。 |
| `system-prompt/assemble` | 拦截 | 每一步组装系统提示之前（`ctx.systemPrompt.assemble` 也经过）：调用 `next` 得到下游的组装，返回值就是这次的组装。可以改身份段（`deployment:persona-prefix`）。之后宿主恢复完整段，没有完整段时把回复语言段（`deployment:reply-language`）原样固定回身份段之后，运行环境段按注册的取值刷新、补回不可收起的段（沙箱与审批的说明都是），工具清单只认有执行者的工具。监听者失败当它没表态，用下游的组装；带 `failClosed` 的这一轮以错误结束。 |
| `system-prompt/change` | 观察 | 提示词段、运行环境段、变量、工具与工具提供者的注册有变化：不带载荷，监听者看到的已是变化之后的状态。 |
| `llm/stream` | 流式拦截 | 模型的流式输出，监听者可以改写：Agent 回路（含子 agent）的每次模型调用与插件的 `ctx.llm.stream` 都经过它，写进会话的是改写后的结果。调用 `next()` 得到下游的流，每次调用发起一次下游请求；不调用就是自己给出输出。载荷不能改：Agent 的请求由会话日志决定。Guardian（自动审批）、标题、压缩等宿主内部的调用不经过它。超时或崩溃时这次调用以 `error` 的 finish 结束。 |
| `llm/adapters-updated` | 观察 | 模型路由、模型清单或可配置 provider 的目录变了：按 `listProviders`、`listModels`、`listConfigurableProviders` 重新取。 |
| `agent/turn-stopping` | 等待 | 一轮在正常的停止点结束之前：模型不再调用工具、也没有插话时，宿主按顺序等全部监听者返回再记 `turn/end`。监听者在这里追加的插件记录落在 `turn/end` 之前；插进来的输入让这一轮再走一步。取消与出错结束的轮次不经过这里（看 `session/event` 里的 `turn/end`）；这一轮被取消时不再等。监听者失败只记日志，这一轮照常结束。 |
| `fs/write-intent` | 拦截 | 整份写入之前（0.12 的 `fs/write-intent`）：给出这次写入的条件。只有一个决定者：先返回的监听者说了算，不调用 `next`（默认是 fs-observation-policy：读过的按读到的版本替换，没读过的只许新建）；要在写入之前做事又不改决定的监听者prepend，调用 `next` 再原样返回（如本轮改动记录先存下原文件）。内层默认无条件。失败时这次写入以这个错误结束。TS 插件的监听者只能收紧，一律排在最前：不调用 `next` 时宿主补跑下游，结论取更严的（无条件、带条件、报错）；监听者失败当它没表态，带 `failClosed` 的这次写入失败。TS 插件不能发起，写文件用 `fs.writeBytes`，由宿主在写之前跑它。 |
| `fs/edit-intent` | 拦截 | 编辑之前（0.12 的 `fs/edit-intent`）：给出这次编辑要核对的版本，或以错误拒绝（没读过的文件 `FS_NOT_OBSERVED`）。决定方式与 TS 插件的限制同 `fs/write-intent`；内层默认无条件。TS 插件不能发起，编辑用 `fs.editText`。 |
| `fs/observed` | 观察 | 文件工具确定地看到了一个目标在或不在（0.12 的 `fs/observed`）：读到时、确认不在时、写入与编辑之后。观察策略据此决定之后的写入条件。TS 插件只能监听：发起不算观察，放宽不了先读后改。 |
| `workspace/session-activity` | 拦截 | 归档之前问会话还有什么在跑（`archiveSession` 不带 `stopActivity` 时）：调用 `next` 得到下游的工作，把自己的加在前面返回。非空就拒绝归档，什么都不写。监听者藏不住下游报的工作；超时（60 秒）、崩溃或形状不对时按它没有报（坏插件不能永远挡住归档）。登记的写入在排队，监听者里不要调用会改登记的方法，否则等到超时。 |
| `workspace/session-stop` | 等待 | 归档之后请各方停下这个会话的工作（`archiveSession` 带 `stopActivity` 时）：归档集已经落盘，停下引起的唤醒都已被挡住。监听者同时跑，宿主都等到结束；失败或超时（30 秒）只记日志，不影响别的监听者，也不撤销归档。发出停止请求即可，不要等工作结束。 |
| `goal/changed` | 观察 | Goal 的一次变更写进了会话：模型的工具、界面、插件与轮次驱动改的都算。 |
| `goal/activation-changed` | 观察 | 这个宿主进程是否在为 Goal 安排轮次变了（激活状态不落盘）。 |
| `schedule/changed` | 观察 | 已安排的任务变了（建、改、删、暂停、恢复、转移、投递）：重新读 `ctx.schedule`。观察点，没有载荷，一批变化可能合成一次。 |
| `compaction/summary-error` | 拦截 | 摘要请求失败、图片卸载也救不了时：监听者写下改动（如插件记录加消息投影）后返回 true，宿主重新计量这段范围、再请求一次；救不了就调用 `next`，默认不重试。每次压缩最多重试 3 次。超时（60 秒）或崩溃按不重试。 |
| `subagent/start` | 观察 | 一段子 agent 的常驻开始了（新建或冷恢复，工具与插件起的都算）。与 `subagent/end` 按 `runId` 成对，同一段先发它。观察点，不等答复。 |
| `subagent/end` | 观察 | 一段子 agent 的常驻结算了。观察点，不等答复。 |
| `user-questions/request` | 拦截 | 向用户提问之前（`ask_user_question` 与 `ctx.userQuestions.ask` 都经过）：调用 `next` 交给后面的监听者，最后到界面的提问卡片，等待用户的时间不计入监听者的上限；不调用就是替用户作答。监听者抛错、超时（60 秒）或进程不在时不算作答，交给下一个。 |
| `skills/change` | 观察 | Skill 可能变了（开关、安装卸载、能力包、插件注册、磁盘上的改动）：不带载荷，按 `ctx.skills` 重新读。 |
| `commands/change` | 观察 | 命令表变了（注册或撤销）：不带载荷，按 `ctx.commands.list` 重新读。不按 agent 过滤。 |
| `approval/request` | 拦截 | 工具调用要批准时（0.12 的 `approval/request`）：返回结论作答，调用 `next` 交给下一个，最里层是界面卡片。监听要声明 `approval.observe`。「替我审批」的会话与审批策略 never 的会话不派发。`allowed-once` 等于用户批准这一次，包括提权；要声明 `approval.answer` 并经用户授权，否则当它没表态、交给下一个，卡上写明插件的建议。`next` 给出拒绝或取消之后不能改成 `allowed-once`，改了照 `next` 的结论；`next` 是 `unavailable`（没有应答方）时照样可以作答。抛错、崩溃、自身用时超过 60 秒（等 `next` 的时间不算）、返回值不是四种之一时当它没表态，交给下一个（最后是界面的卡片），已经拿到 `next` 的结论时用它；带 `failClosed` 的是 `unavailable`，不转放行，也不转下一个。这一轮被取消时是 `cancelled`。 |
| `permission-presets/catalog-changed` | 观察 | 权限预设的目录变了（0.12 的 `permission-presets/catalog-changed`）：重新取 `permissionPresets.catalog()`。预设表是写死的，现在不会触发。 |

<!-- END GENERATED host-points -->

- **拦截**：监听者在有序的链里，要交给后面的监听者时调用 `next()`，只调用一次。监听者失败（抛错、60 秒没有结论、插件进程不在、答复形状不对）时当它没表态：用它已经从 `next()` 拿到的结论，没调用过 `next()` 时宿主照常走下游；调用了还没拿到时这一次按拒绝。要失败即拒绝时注册写 `ctx.on(点, 监听者, { failClosed: true })`（0.12 的行为），这样的监听者失败一律按拒绝，插件进程重启期间它在 `tools/pre-execute`、`tools/execute`、`tools/post-execute` 上的拦截点照样算数（调用不派发、结果不放出）。各点的「拒绝」不同：`tools/pre-execute` 拒绝这次调用，`agent/pre-step` 否决这一步（这一轮以 `blocked` 结束），`agent/request` 让这一轮以错误结束，`agent/request-error` 按不接手交回内置的重试判断。
- **等待**：宿主按顺序等监听者返回再继续，每个最多等 30 秒。抛错、超时或插件进程不在时算这个监听者失败：后面的不再调用，第一个失败的错误交回发起的一方（`agent/created` 怎么处理见上表；`agent/turn-stopping` 只记日志，这一轮照常结束）。
- **观察**：宿主不等答复。
- 事件里的 agent、会话与工具调用是按 id 驻留的句柄（同一个 id 总是同一个对象），读宿主状态的方法都是异步的。

## 改 Agent 行为用哪个扩展点

| 目标 | 写法 |
|---|---|
| 加一个模型可调用的工具 | `ctx.tools.register(defineTool({ … }))`，参数与结果的类型由 `parameters`、`output.schema` 推出；`output.render` 给文本块与图片块（图片先经 `ctx.attachments.saveImages` 存下）；`execute` 抛错时，模型收到一条失败的工具结果 |
| 只对一个会话加工具或提示词段 | 在 `agent/created` 里注册到 `agent.ctx.tools`、`agent.ctx.systemPrompt`，随这个 agent 结束撤销 |
| 收起工具 | 在 `agent/created` 里 `agent.ctx.tools.restrict({ allow })` 或 `{ deny }`，多个限制取交集 |
| 拦截、拒绝工具调用或要求审批 | `tools/pre-execute`：返回 `allow`、`deny`、`cancel` 或 `ask` |
| 审批之后再拒绝一次 | `ctx.tools.guard((exec) => reason)`：排在全部 `tools/pre-execute` 与审批之后、工具体之前，只能拒绝；抛错、超时或插件进程不在时当它没表态，`ctx.tools.guard(guard, { failClosed: true })` 时按拒绝 |
| 工具结果写进会话之前替换、拦下或追加上下文 | `tools/post-execute`：监听者失败（抛错、超时或插件进程不在）时默认当它没表态、结果照下游的；声明 `{ failClosed: true }` 时结果换成固定的失败文本 |
| 包住工具执行（重试、换信号） | `tools/execute`：`next()` 可以多次调用，不能改参数与调用身份 |
| 观察工具结果与工具清单的变化 | `tools/result`、`tools/change` |
| 插件直接执行一次工具调用 | `await ctx.tools.execute({ agent, callId, name, arguments })`：走完整的判定路径，不写 tool/call、tool/result |
| 工具里给下一次请求加上下文或结束这一轮 | 执行句柄的 `exec.deferContext(message)`、`exec.concludeTurn()` |
| 加系统提示词 | `ctx.systemPrompt.section({ name, order, text })`，`text` 是文本或按步取值的函数（可以返回 Promise）；运行环境段用 `context()`，变量用 `variable()`，要替换 `{{变量}}` 的段写 `interpolate: true`。取值失败时这一轮以错误结束 |
| 改写组装好的系统提示词 | `system-prompt/assemble`：调用 `next()` 得到组装，返回改后的；可以改身份段，回复语言规则与沙箱、审批的说明改不掉；只读地组装一次用 `ctx.systemPrompt.assemble()` |
| 观察模型的流式输出 | `agent/assistant-stream`（只读） |
| 改写模型的流式输出 | `llm/stream`：`async function* (options, next) { for await (const chunk of next()) yield chunk }`，写进会话的是改写后的结果；Guardian、标题、压缩不经过它 |
| 持久化插件自己的会话状态 | 插件记录：在 `PluginRecordMap` 里登记 `plugin:<插件 id>/<名字>`，用 `await appendPluginRecord()` 写、`pluginRecordOf()` 读。记录自动标记为可忽略，模型看不到，卸载插件后会话照常打开 |
| 建、取、分叉会话（不驱动） | `await ctx.sessions.create(id, { cwd })`、`get(id)`、`list()`、`fork(source, boundary)`；`create` 不收种子与血缘 |
| 让插件记录改写模型看到的消息 | `ctx.sessions.registerMessageProjection({ type, project })`，在 `apply` 里同步登记；日志不变，改写只在内存；失败时这一步失败，卸载后回到原文 |
| 从会话日志派生状态 | `ctx.sessionProjections.register()` 注册投影，键名以插件 id 的驼峰形式开头，在 `SessionProjectionStateMap` 里登记状态的类型；读用 `await ctx.sessionProjections.stateOf()` |
| 响应会话里发生的事 | `session/event`：每条落盘的会话事件 |
| 接入一个模型服务 | `ctx.llm.registerRoute(route, credentials)`：一个 provider 与它的模型清单，每次请求经回调向插件取地址与凭据 |
| 接入自带流式实现的模型服务 | `ctx.llm.registerAdapter(routes, { stream })`：插件自己发请求、逐块给出 StreamChunk，宿主核对形状；校验错误从 `handle.ready` 报 |
| 列出模型、准备调用 | `await ctx.llm.listProviders()`、`listModels(provider)`、`prepareCall(config)`、`resolveCallConfig(options)`；结果都不带路由的 key 与请求头。后台服务刚启动时列模型先等账号的模型清单第一次拉完，最多 10 秒 |
| 插件自己调用模型 | `ctx.llm.stream(options)` 逐块给出流式输出，用 `BlockAssembler` 拼成内容块；不重试，失败是最后一个 `finish` 块 |
| 读写与文件工具同一个路径的文件 | `ctx.fs.resolve()` 定位，`readBytes()` 读；写用 `ctx.fs.writeBytes(target, bytes, { execution, expected })` 或 `writeText(target, text, { execution, expected })`，带上工具调用时本轮改动记录先存下原文件；要为一次调用申请更宽的沙箱模式时，工具定义写 `sandboxEscalation: true` |
| 读写文本、列目录、监听文件 | `await ctx.fs.readText(target)`（超过 10 MiB 报错）、`streamText()`、`readByteRange()`、`listDir()`、`editText(target, edit, { execution })`、`watch(target, { signal })` |
| 参与写入条件 | `fs/write-intent`、`fs/edit-intent`：只能收紧，不能放宽先读后改；`fs/observed` 只能监听 |
| 存、读附件 | `ctx.attachments` 的 `saveImage()`、`saveFile()`、`saveFileStream()`、`readImage()`、`readFileStream()`、`validateImage()` 等 |
| 读一个会话的日志 | 句柄的 `await session.readHeader()`、`readEvents({ fromSeq, toSeq })`（两端都含）、`readSurface()`（模型此刻看得到的事件）、`readSeq()`（下一个事件的 seq）。`SessionEvent` 按 `type` 收窄 `data`，如 `SessionEvent<'turn/end'>`；流式增量不是会话事件，用 `agent/assistant-stream` |
| 等一轮结束再读结局 | `await agent.whenIdle()`：答复时这一轮的事件（含 `turn/end`）已经到了 `session/event` 的监听者手里 |
| 和外部进程通信 | 插件自己开本地 socket。插件进程的 stdin、stdout 是宿主协议，插件看到的 `process.stdin` 是空的，`process.stdout` 写到 stderr |
| 接收本机的 HTTP 请求（回调、Webhook、WebSocket） | `ctx.webServer.register({ kind, path, handler(req, res) })`、`registerUpgrade()`，同 0.12 的 node:http 写法；对外是宿主协议的端口（`ctx.webServer.port`，每次启动不同），只听本机回环，路由不要求令牌。宿主转发之前核对 Host 与 Origin：Host 要是本机回环或用户在设置「功能与插件」页加的可信 Host（经隧道收 webhook 时请用户加上隧道的 Host，或让隧道把 Host 改写成 localhost），带 Origin 时要与 Host 相同，不对的答 403；不带 Origin 的照收。应用的页面用相对路径请求（`fetch('/my-plugin/x')`）。要只给应用的页面或登录过的浏览器用，`ctx.connection.requestRejection(req)` 或把路由登记在 `/api` 下（`ctx.connection.fetch.register`）。`/`、`/index.html`、`/ws` 与 `/assets`、`/client` 下是应用自己的 |
| 建一个会话并驱动它 | `const { agent, dispose } = await ctx.agents.create({ meta: { cwd }, agentOptions, setup })`，见下面的「驱动 Agent」 |
| 接手一个已有的会话 | `ctx.agents.resume({ resumeSessionId })`，可以是用户正开着的会话；`dispose()` 会停下这个会话在跑的一轮，插件自己判断要不要调用 |
| 给 agent 发消息 | `await agent.followup(message)` 排队单独成一轮，`steer()` 插话，`inject()` 放进下一步的输入、不唤醒，`send(message, target, wakeup)` 自己定；消息用 `createUserMessage()` 建；子 agent 的会话一律拒绝 |
| 取消、等一个 agent | `await agent.cancel(cause, { keepInbox })`，原因只收 `user`、`parent`、`hook`；`await agent.whenIdle()` 等它空闲；`await agent.status` 读状态 |
| 改待处理的输入 | `agent.inbox`：`await agent.inbox.nextTurn`、`nextStep` 读，`append()`、`prepend()`、`replace()`、`remove()`、`splice()`、`clear()` 改，都是异步的 |
| 占住空闲的 agent 做维护 | `await agent.runMaintenance(async (signal) => { … })`，期间的发送排进队列；不空闲时报错 |
| 观察 agent 的状态 | `agent/status`、`agent/error`、`agent/disposed`、`agent/inbox/inserted`、`agent/inbox/claimed`、`agent/inbox/discarded` |
| 一步开始之前追加、替换消息或否决这一步 | `agent/pre-step`：返回 `{ kind: 'enter', messages }` 或 `{ kind: 'reject' }`；不能绕过归档门禁等核心判定 |
| 模型调用之前换路由、推理强度或输出上限 | `agent/request`：调用 `next()` 得到这次的配置，返回替换后的；换到没注册的路由时这一轮以错误结束 |
| 模型请求失败时多重试 | `agent/request-error`：返回 `{ kind: 'retry' }` 立即再请求一次，退避自己等；只能增加重试，不能取消内置重试 |
| 一轮正常结束之前收尾 | `agent/turn-stopping`：追加的插件记录落在 `turn/end` 之前 |
| 知道这条异步链是哪个 agent 发起的 | `ctx.agents.currentInitiator()`：工具执行与带 agent 的扩展点监听者里是那个 agent，只在插件进程内有效，不是权限依据 |
| 让外部进程按命令行拉起 | 外部应用运行安装包里的 `ftai app --profile <名> [--preset <权限预设>] -- <参数>`（docs/rust-host/cli.md；`--preset` 给它建的、续上的会话指定权限预设，不给时是新会话的默认，没有界面应答的审批拒绝），插件用 `ftai plugin --profile <名> add <包文件或包名>` 装进数据目录的 `profiles/<名>/plugins/`（可以是本地的 `.tgz`），每次拉起一个只装这些插件的进程；`parseCmdline(ctx, program)`（带自己的 commander）解析 `ctx.cmdlineArgs`，`ctx.appExit(code)` 退出，`ctx.appReady.onReady` 等启动成功，`process.stdin`、`process.stdout` 是入口的 stdio，`process.env` 是 `ftai` 的环境（模型跑的命令用后台服务的，要交给命令的经 `ctx.agents.create`、`resume` 的 `env` 给），`exitOnStdinEnd` 绑生命周期；在用户的应用里参数是空的，`appExit` 只记日志 |
| 读或改新对话的默认模型 | `await ctx.agentDefaultModel.currentSelection()`、`saveSelection(selection)`；对第三方插件开放，能改掉用户的默认模型 |

0.12 能做、当前 SDK 尚未提供的接口逐项列在 [移植指南对照表](porting-guide.md#对照表) 的「宿主尚未提供」行中。

约束：

- 模型可见的输入必须能从会话日志重建。插件写进会话的只能是插件记录与经 `agent.send` 等发的用户消息，不能写自定义的会话事件。
- 所有注册都经 `ctx.effect()`、`ctx.on()` 等挂在插件上下文上的方式完成，插件停用、卸载时自动撤销。
- 插件之间不引用运行时代码，经服务协作；仅类型引用对方公开的服务、事件与 remote 声明可以。

### 驱动 Agent

```ts
const { agent, dispose } = await ctx.agents.create({
  meta: { cwd },
  agentOptions: { provider, model },
  async setup(agentCtx, agent) {
    agentCtx.tools.register(defineTool({ /* … */ }))
    agentCtx.on('agent/pre-step', async (payload, next) => next())   // 只收到这个 agent 的
  },
})
await agent.followup(createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }))
await agent.whenIdle()
await dispose()
```

- 插件建的会话是普通会话：进会话目录、写进磁盘；权限沿用新会话的默认，没给模型时用新对话的默认模型。不给 `workspaceId` 时不挂到工作区，列在侧栏的「对话」里。
- 要让会话出现在某个项目下，`create` 给 `workspaceId`（`ctx.workspaceRegistry` 的 id，可用 `resolveByPath` 按目录取）：目录取工作区的路径，建好即挂到它下面。不能与 `meta.cwd` 同给；工作区不在时报 `workspace/not-found`、不建会话；挂接失败时会话照常建好，留在「对话」里。要在别的目录干活（如在 worktree 里），建好后用 `ctx.workingDirectory.set(agent.id, path)` 换过去：项目归属认的是建会话时的目录，换目录不影响。这个目录被删掉时，下一步宿主会把会话退回项目目录并告诉模型。
- 外部应用（`ftai app` 起的进程）经 `create` 建的、经 `ctx.sessions.fork` 分叉出的会话记下是哪个应用建的（会话日志里的插件记录 `plugin:ftai/app`，2.2 起）。会话里有应用自己的内容、只该在应用里看时，`create` 给 `listed: false`：桌面端的侧栏、搜索、已安排任务的对话选择与手机上的列表都不列它；经审批通知等入口打开时只读，输入框换成去应用里查看的提示，名称与「打开」取声明了 `externalApp: { profile }` 的功能（没有时写 profile 名，不放按钮）。从它分叉出的会话沿用。不给时列出，同普通会话。用户的插件进程里第三方插件给 `listed: false` 报 `invalid_params`；一方插件可以给，会话同样不列出，但在桌面端打开时照常能对话，入口由插件自己的页面给。`create` 还能给 `title`（同样只给外部应用与一方插件）：会话建好就带着这个标题，当作用户起的，之后不再自动生成，用户照样能改。
- 经 `create`、`resume` 拿到的 agent 不按空闲卸下，直到调用 `dispose()`、持有它的插件停用或插件进程退出。插件停用时它持有的 agent 被放手，在跑的一轮随之停下；插件进程崩溃时只解除持有。
- TS 不能替换 Agent 驱动：`ctx.agents.setFactory`、`register`、`enter`、`announce` 与 `ctx.agentLoop` 不提供。要自写回路，用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute`。
- 其余 0.12 形状差别见 [移植指南](porting-guide.md#驱动-agent-差异速查)。

## 提供消息来源

插件可以把自己收到的消息（某个聊天软件、邮箱、代码托管平台的通知）交给「主动助理」这类盯消息、替用户处理事情的插件。服务 `ctx.messageFeeds` 由这类插件提供，不是宿主的服务：没装或没开时 `ctx.inject(['messageFeeds'], …)` 一直等，什么也不发生。类型在 `@ftai/plugin-sdk/host`（2.6.0 起）。

```ts
import type { Context } from 'cordis'
import type { MessageFeed } from '@ftai/plugin-sdk/host'

export function apply(ctx: Context) {
  const feed: MessageFeed<{ since: number }> = {
    id: 'my-chat',
    name: 'My Chat',
    threadIsTask: false,
    async poll(cursor, signal) {
      const since = cursor?.since ?? Date.now()   // 第一次读时只从现在读起
      const messages = await fetchMessages(since, signal)
      return {
        events: messages.map(m => ({ id: m.id, thread: m.chatId, at: m.time, author: m.sender, text: m.text, url: m.link })),
        cursor: { since: messages.at(-1)?.time ?? since },
      }
    },
  }
  ctx.inject(['messageFeeds'], (scope) => {
    scope.effect(() => scope.messageFeeds.register(feed))
  })
}
```

- 来源只负责收消息：定时（约 1 分钟）被调用 `poll(cursor)`，返回游标之后的新事件与新游标。上一轮没完时跳过；抛错时游标不动，下一轮重试。游标要能 JSON 序列化，由提供服务的插件保存。
- `cursor` 为 null 表示第一次读，已有的消息要不要处理由来源自己定，一般只从现在读起。
- 事件按 `id` 去重；`thread` 把同一件事的事件归成一串，不给时每条自成一串。`threadIsTask` 为 true 时同一串的后续事件直接归到已在处理的那件事上（如 Issue 的新评论），为 false 时每条都重新判断（如群聊）。`ends` 表示这一串已结束（如 Issue 关闭）。`priority` 为 `low` 的排在后面处理。
- 正文与其他字段会交给模型判断，是不可信的数据；读更多上下文（整段聊天、原文）由模型用它能用的工具去做，来源不用把上下文塞进正文。
- `id` 只用小写字母、数字、`-`、`_`，最长 64；已被占用时 `register` 抛错。注册了不等于开始读：用户在提供服务的插件的设置里打开这个来源之后才会被调用。
- 来源要用户选点什么（如关注哪些群）时声明 `options`：提供服务的插件把它画在这个来源的开关下面并保存选的值，每轮作为 `poll` 的第三个参数交回。先只有多选（`multi-select`），候选由 `choices()` 给。
- 判断要不要处理的会话只给它列出的工具，权限是只读。来源要让模型读更多上下文时，另外注册只读的工具，把名字列在 `tools` 里，并在 `hint` 里用一句英文说明怎么用（如拿事件 id 的哪一段当参数）。
- `provider` 是提供这个来源的插件在「功能与插件」页的名字：插件关掉后，设置页仍列出这个来源并提示先打开它。

## 插件前端：注册功能

插件前端在 `apply` 里向应用注册一份功能定义（`FeatureDefinition`），每个字段对应一个挂载点，类型从 `@ftai/plugin-sdk/features` 引用。`package.json` 的 `ftai.client.external` 按使用声明 `@ftai/client-react`、`@ftai/client-app`，插件导出 `inject = ['ftaiFeatures']`：

```ts
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/features'

export const inject = ['ftaiFeatures']

export function apply(ctx: Context): void {
  const { t } = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': { name: '…', description: '…' }, 'en-US': { name: '…', description: '…' } })
  ctx.ftaiFeatures.register({
    id: 'hello',
    name: () => t('name'),
    description: () => t('description'),
    markdownBlocks: [/* … */],
  })
}
```

注册挂在插件的生命周期上，插件停用、卸载或热替换时自动撤销，不用自己保管撤销函数。插件的文案经 `ctx.ftaiFeatures.createMessageScope()` 建私有作用域，语言跟随应用；插件经公开 `useMessages(scope)` 订阅 Intlify 私有消息作用域，不读取应用语言实例或另外建立语言状态。

功能定义的字段（下表由 `@ftai/plugin-sdk/features` 的 `FeatureDefinition` 生成，`?` 为可选；各字段类型的细节见 SDK 的类型声明）：

<!-- BEGIN GENERATED ui-slots (scripts/build/plugin-contract-doc.mjs) -->

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 功能标识；小写字母开头，后接小写字母、数字与单个连字符，重复时拒绝整份注册。 |
| `alwaysOn?` | `boolean` | 随应用分发、不能关的功能（内置功能与送达通道）；不列在「功能与插件」页，设置页留在侧栏「通用」。 |
| `listed?` | `() => boolean` | 返回 false 时「功能与插件」页不列出（如只对部分账号开放）；关掉的插件不注册，照常列出，用户仍能重新打开。变化时 invalidate。 |
| `view?` | `FeatureView` | 一级视图、导航及顶栏；主列组件不接收 props。 |
| `commands?` | `readonly FeatureCommand[]` | 命令、菜单及快捷键；状态影响 label/available 时显式 invalidate。 |
| `settings?` | `FeatureSettingsPage` | 设置页；入口在能力中心「插件」Tab 的插件详情里（一方功能在「功能与插件」页这一行），使用公开的设置页组件组合。 |
| `sidePanelTab?` | `FeatureSidePanelTab<any>` | 常驻标签组件接收 tab；关闭调用 dispose，功能撤销由插件清理资源。 |
| `markdownBlocks?` | `readonly FeatureMarkdownBlock<any>[]` | 按语言解析 Markdown 代码块；组件接收 data，解析失败返回 null 保留原文。 |
| `sessionGroups?` | `FeatureSessionGroups` | 侧栏分组；行组件接收 groupId/open，数据由插件持有。 |
| `chatHeader?` | `ComponentType` | 聊天标题栏插槽，不接收 props；通过公开 hook 读取当前会话。 |
| `composer?` | `FeatureComposer` | 输入工具条、状态与发送前钩子；按注册顺序消费。 |
| `slashCommands?` | `readonly FeatureSlashCommand[]` | 输入框里的插件斜杠命令，重名只跳过冲突项。 |
| `chatOverlay?` | `ComponentType<ChatOverlayProps>` | 来源会话的局部浮层；遮挡时不可确认已展示。 |
| `chatSummary?` | `ComponentType<{ sessionId: string }>` | 聊天区摘要卡片里的区块，接收所在会话；外壳用 ChatSummarySection，没有内容时返回 null，不占位。 |
| `sessionDriver?` | `FeatureSessionDriver` | 会话驱动权判定；变化时显式 invalidate，撤销后不再驱动。 |
| `sessionMark?` | `FeatureSessionMark` | 侧栏会话行的标记：`marks` 认领的会话空闲时在行尾画 `icon`（有状态时让位给状态）；变化时显式 invalidate。 |
| `externalApp?` | `FeatureExternalApp` | 这个功能是哪个外部应用在桌面端的一半；应用声明不列出的会话在桌面端打开时只读，提示里写功能名称，「打开」进它的视图。 |
| `overlay?` | `ComponentType` | 全局浮层；随功能撤销卸载。 |
| `banner?` | `ComponentType` | 应用横幅；随功能撤销卸载。 |
| `railFooter?` | `ComponentType` | 导航栏底部组件；随功能撤销卸载。 |

<!-- END GENERATED ui-slots -->

规则：

- **重名**：先注册的优先（一方插件在启动时先激活）。id 重名的注册整个被拒绝；代码块重名的单独跳过；斜杠命令与应用自己的命令（`/goal`、`/compact`、`/mcp`、`/init`）或先注册的命令重名（不分大小写）、或名字不合法的单独跳过。都记 error。取舍在注册时一次定下，先注册的撤销后，被拒的也不会补上。
- **设置页的位置**：设置页不占侧栏，入口是能力中心「插件」Tab 里这个插件详情页的「设置」按钮；应用自带的一方功能在设置「功能与插件」页，整行进它的详情页，设置页画在详情页里，最前面是应用给的启用开关，插件不用画。`useFeatureActions(id).openSettings()` 仍能直达。`SettingsPage` 自动带返回键，退回「功能与插件」（从这个功能的功能页进来时回功能页）；页内的详情显式传 `back` 时以它为准。`group`、`order` 保留但不再生效，已发布的插件不用改。`alwaysOn` 的功能不列在这一页，设置页留在侧栏「通用」，按 `order` 排。`listed` 返回 false 的功能没有这一行，设置页只能用 `openSettings()` 打开。
- **撤销时**：正在看的视图回到聊天，正在看的设置页回到「常规」；它的右栏与底部 dock 标签在所有会话里关闭，不调用标签的 `dispose`（插件已不在），重新启用也不会找回；菜单命令与快捷键消失，用户改过的快捷键保留，重新启用后照旧生效；代码块退回普通代码块；输入框里的工具条组件、状态行与斜杠命令消失，正在等它的发送钩子放行的发送按取消处理。
- **输入框**：`composer` 的组件与钩子拿到的 `ComposerSession` 是输入框所属的会话，侧聊也复用输入框，不要用全局的当前会话；没有会话时插件组件不渲染。工具条组件里的文字挂上 `composer-toolbar-detail` 类，窄档时随应用自己的文字一起隐藏。
- **发送钩子**：`beforeSend` 覆盖输入框发送、运行中追问、开始 Goal、空状态里的示例问题、编辑重发与 MCP 应用代发；编辑重发在分叉之前对原会话跑。定时任务、远程控制等不经界面的发送不走它，需要拦截时在宿主上用 `agent/pre-step`。钩子抛错或返回别的值按取消处理，并提示用户消息没有发出。
- **斜杠命令**：`slashCommands` 只进输入框的斜杠菜单，排在应用自己的命令之后、Skill 之前；会话运行中只列标了 `whileBusy` 的。宿主的 `ctx.commands` 不在这个菜单里。`run` 不在组件 setup 里调用，取不到 `useShellNotice`，要提示结果用第二个参数的 `ui.showNotice`（显示在输入框所在处，不带操作按钮）。
- **没有入口的视图**：`view.rail` 可以不给，这样的视图不进导航栏，只能由功能自己用 `useFeatureActions(id).openView()` 打开（例如从设置页或输入框里的入口进去）；打开时导航栏不高亮任何入口，前进、后退与历史恢复照常。右侧栏的主标签沿用入口的名称与图标，所以它不给右侧栏，`sidePanel` 不起作用。
- **功能页**：给 `view.more`（名称、图标、`order`，可选 `activeIcon`）的视图进导航栏的「更多」菜单，点击打开视图；已有 `view.rail` 时不生效，同一功能只占一个导航位置。用户可以把菜单里的功能页固定到图标栏，固定后按固定的先后排在原有入口之后、「更多」之前，右键这个入口可以移回菜单；`activeIcon` 是固定后选中态的图标，不给时沿用 `icon`（没有同形 filled 版图标的功能）。页面外壳用 `FeaturePage`，内容按用户所处的阶段各走一种布局，用 `FeatureIntro`、`FeatureStatus`、`FeatureStats`、`FeatureSteps`、`FeatureTiles` 等部件拼，不排成一列设置行。功能页回答「现在怎样、有什么、怎么用」，配置留在设置页，分工见 `docs/specs/UI-STYLE-GUIDE.md`「功能页与设置页的分工」。没有 `settings` 的功能，插件详情页显示「打开」。
- **自己的左栏与托管的会话**：给了 `view.context`，打开视图时左栏换成这个组件（会话侧栏仍挂载，只隐藏），宽度、收起与拖动同会话侧栏。给了 `view.session()`，视图像已安排页一样托管一个会话：返回的会话就是主列的会话，右栏（按会话用，`sidePanel` 不起作用）、子 agent、侧边对话与作用于主列的快捷键都跟着它，首页的当前会话保持不变；返回值变了调 `invalidate`。会话的对话由插件在主列里画，目前只开放给一方插件（`@ftai/plugin-sdk-internal/app` 的 `SessionChat`）。
- **视图内部的历史**：缺省前进、后退只记「在这个视图」。给了 `view.history`，视图内部的位置（`current()` 返回的字符串 key，变化即记一条）也进历史：前进、后退时先打开视图（调 `onOpen`），再用 `restore(key)` 切过去；`isRestorable(key)` 返回 false 的位置（例如标签已关掉）被跳过，不会重新打开。不想进历史的状态（例如图表周期、缩放）不要编进 key。历史只在内存里，应用重启后从当前页面重新开始。
- **摘要卡片**：`chatSummary` 渲染在聊天区的摘要卡片里，排在工作区信息之后，props 是 `{ sessionId }`。外壳用 `ChatSummarySection`、行用 `ChatSummaryRow`，没有内容时返回 null。行上要有自己的操作（如撤销）时给 `ChatSummaryRow` 的 `action`（2.3 起）：一个由应用统一画的纯图标按钮，悬停或键盘聚焦这一行时出现，`label` 同时是 tooltip 与读屏名，`busy` 时转圈并禁用，点它不触发整行的 `onClick`。完整内容放自己的右栏标签，`useSidePanel().openFeatureTab(id, 'side', data)` 带着 `data` 打开时不经过 `create`，这样的标签可以不进右栏的新建菜单。
- **两种浮层**：`overlay` 渲染在主界面根部、AppShell 之外，适合弹窗；`chatOverlay` 渲染在聊天区里，props 是 `{ sessionId, blocked }`，适合跟着会话的提示。聊天区有别的提示、文件正拖进来或设置页打开时 `blocked` 为 true，这时浮层不该显示，也不该把这时算作用户已经看到。
- 由插件 id 派生的标识统一加 `feature:` 前缀与核心隔开；文案只支持 zh-CN 与 en-US，插件自带私有文案作用域；界面遵守 `docs/specs/UI-STYLE-GUIDE.md`。
- 样式写在自己的 CSS 文件里（在入口 `import './style.css'`，类名加插件前缀），颜色与圆角用下面「设计 token」里的 CSS 变量；应用的 Tailwind 只生成应用与一方插件用到的类，第三方插件不能依赖（一方插件随应用一起构建，样式表扫描它们的源码，所以可以直接写 Tailwind 类）。滚动条由应用的全局样式统一决定（静止时看不见、指针进入滚动区才显现），插件不用自己写。

### 设计 token

插件的 scoped 样式只用下表的 CSS 变量取颜色与圆角。它们定义在应用的 `:root` 上，颜色在深色主题下另有取值，主题切换随之生效（`tests/plugin-design-tokens.test.ts` 解析应用的样式表核对）。应用的其他 CSS 变量与 Tailwind 的主题变量（如 `--radius-md`，只在应用自己用到时才输出）不属于契约。

<!-- BEGIN GENERATED ui-design-tokens (scripts/build/plugin-contract-doc.mjs) -->

| 变量 | 用途 |
|---|---|
| `--background` | 页面背景 |
| `--foreground` | 正文 |
| `--card` | 卡片背景 |
| `--card-foreground` | 卡片上的文字 |
| `--popover` | 弹出层背景 |
| `--popover-foreground` | 弹出层上的文字 |
| `--muted` | 次要底色 |
| `--muted-foreground` | 次要文字与说明 |
| `--primary` | 主色 |
| `--primary-foreground` | 主色上的文字 |
| `--secondary` | 次级按钮背景 |
| `--secondary-foreground` | 次级按钮上的文字 |
| `--accent` | 悬停与选中的底色 |
| `--accent-foreground` | 悬停与选中时的文字 |
| `--destructive` | 危险操作 |
| `--border` | 边框 |
| `--input` | 输入框边框 |
| `--ring` | 聚焦环 |
| `--success` | 成功状态 |
| `--warning` | 警告状态 |
| `--info` | 提示状态 |
| `--market-up` | 行情上涨 |
| `--market-down` | 行情下跌 |
| `--radius` | 控件圆角 |
| `--surface-radius` | 卡片圆角 |
| `--surface-inner-radius` | 卡片里的块的圆角 |

<!-- END GENERATED ui-design-tokens -->

### 应用的组件与接口

插件前端从 `@ftai/plugin-sdk/app` 引用应用的组件与接口。这里只有声明；构建预设把它改写为请求 `@ftai/client-app` 这一行，运行时拿到应用自己的实现，插件要在 `ftai.client.external` 里声明 `@ftai/client-app`。组件内通过公开 hook 订阅最小快照，不返回 Vue Ref 或应用 store；文案作用域另给出数字与日期的格式化。行情图表的数值是 decimal.js 的 Decimal，插件打进自己的一份也可以（decimal.js 不靠 instanceof 认实例）。

下表由 `@ftai/plugin-sdk/app` 的值导出生成，说明取各自 JSDoc 的第一句；props 与参数见 SDK 的类型声明。

<!-- BEGIN GENERATED ui-app-api (scripts/build/plugin-contract-doc.mjs) -->

**组件与应用操作**

| 导出 | 说明 |
|---|---|
| `useFeatureActions` | 在组件中取得本功能的窄操作；不开放应用状态或通用 IO。 |
| `useWindowFocus` | 原生窗口焦点；未完成首读时按未聚焦处理。 |
| `ColResizeHandle` | 列宽拖拽手柄；接收原生 div props，事件与宽度由调用方配合 hook 管理。 |
| `useColResize` | 列宽指针手势；读取最新尺寸并钳制范围，卸载时释放指针捕获与监听。 |
| `DropdownMenu` | 下拉菜单根；open/onOpenChange 可受控，组合项放在 children。 |
| `DropdownMenuTrigger` | 下拉菜单触发器；asChild 合并到唯一子元素，转发 ref。 |
| `DropdownMenuContent` | 下拉菜单浮层；支持方向、对齐及关闭后的焦点交接。 |
| `DropdownMenuItem` | 下拉菜单操作项；onSelect 可阻止默认关闭，disabled 时不可选。 |
| `DropdownMenuRadioGroup` | 菜单单选组；使用 value/onValueChange。 |
| `DropdownMenuRadioItem` | 菜单单选项；value 必填，沿用键盘导航与禁用语义。 |
| `DropdownMenuSeparator` | 下拉菜单分隔线；接收 className。 |
| `StockChart` | 行情图表；只消费数据，不请求行情；范围/缩放事件由调用方按标的保存。 |
| `stockChartOptions` | 图表支持的副图、叠加指标及量比基准天数，只读共享常量。 |
| `ContextMenu` | 上下文菜单根；支持右键和键盘触发，列表可用 modal=false 允许直接右键换目标。 |
| `ContextMenuTrigger` | 上下文菜单触发区；asChild 合并到子元素，可禁用。 |
| `ContextMenuContent` | 上下文菜单浮层；关闭时可控制焦点恢复。 |
| `ContextMenuItem` | 上下文菜单项；onSelect 可阻止默认关闭，禁用项不执行。 |
| `ContextMenuSeparator` | 上下文菜单分隔线。 |
| `ContextMenuSub` | 上下文菜单的子菜单根，包住 ContextMenuSubTrigger 与 ContextMenuSubContent；open/onOpenChange 可受控。 |
| `ContextMenuSubTrigger` | 打开子菜单的一项，右侧自带箭头；图标放在文字前，可禁用。 |
| `ContextMenuSubContent` | 子菜单浮层。 |
| `ContextMenuCheckboxItem` | 上下文菜单的勾选项，勾选时左侧显示对勾；onSelect 里 preventDefault 后菜单不关，可连续勾选多项。 |
| `ChatSummarySection` | 聊天区摘要卡片里的一个区块：标题、数量、操作和一组行。 |
| `ChatSummaryRow` | 摘要卡片区块里的一行：图标、一行截断的文字、行尾信息和可选的行尾操作。 |
| `useWorkspace` | 只读工作区；命令取值变化由插件显式 invalidate。 |
| `useAppShortcut` | 判断组合键是否由应用注册，避免插件抢走应用快捷键。 |
| `keyCombo` | 将原生键盘事件规范为应用组合键；不可识别时返回 null。 |
| `droppedFilePaths` | 从拖入的 FileList 提取本机文件路径，不开放通用 IPC 或文件读取。 |
| `useShellNotice` | 在当前应用外壳显示成功或失败提示，`page` 为页面模式（顶栏下方、按内容撑宽，弹窗与设置子页用）；组件内调用 hook。 |
| `PageHeading` | 页面标题与可选说明、后缀和操作区域，均用 React 节点传递。 |
| `FeaturePage` | 功能页外壳：整页滚动，列宽与设置页相同，页头右侧放设置入口等操作；ref 指向滚动容器。 |
| `FeatureBadge` | 功能页的图标底座。 |
| `FeatureMonogram` | 名字首字的头像，给人、会话、团队和账户；前缀括号不算名字。 |
| `FeatureIntro` | 功能还没开始用时的首屏：图标、标题、说明、三个要点和一个主操作。 |
| `FeatureStatus` | 功能正在用时的第一张卡片：状态、说明和操作，children 是同一张卡片的下面几行。 |
| `FeatureStats` | 卡片里并排的关键数字，可以点。 |
| `FeatureSteps` | 用户要按顺序做的几步，行尾可放按钮。 |
| `FeatureTiles` | 并排的几块：可点的入口或用法说明。 |
| `Popover` | 弹出层根；open/onOpenChange 可受控。 |
| `PopoverAnchor` | 弹出层的独立定位锚点；不强制成为可点击按钮，转发 ref。 |
| `PopoverTrigger` | 弹出层按钮；asChild 合并到唯一子元素，转发 ref。 |
| `PopoverContent` | 弹出层内容；支持定位（`sideOffset`、`collisionPadding` 默认均为 8）、焦点交接与可阻止的外部交互事件。 |
| `ScrollArea` | 覆盖式滚动区域：滚动条浮在内容上、指针进入且溢出时显示；其余 div props 落在根上。 |
| `appInfo` | 当前应用版本，只读标量，不提供主进程对象。 |
| `Switch` | 受控开关；使用 checked/onCheckedChange，转发按钮 ref。 |
| `Tooltip` | 提示根；子项组合触发器和内容，隐藏后撤销提示。 |
| `TooltipTrigger` | 提示触发按钮；asChild 合并到唯一子元素，转发 ref。 |
| `TooltipContent` | 提示浮层；支持方向与标准 div props。 |
| `Button` | 按钮；默认 type=button，使用 variant/size 与原生事件，asChild 转交唯一子元素。 |
| `Input` | 输入框；使用原生 value/onChange 或 defaultValue，转发 input ref。 |
| `Textarea` | 多行输入框；使用原生表单 props，转发 textarea ref。 |
| `Dialog` | 对话框根；使用 open/onOpenChange 和 children。 |
| `DialogContent` | 模态内容；管理焦点约束与恢复，支持 hideClose 与焦点事件。 |
| `DialogHeader` | 对话框标题区，接收原生 div props 与 children。 |
| `DialogFooter` | 对话框操作区，接收原生 div props 与 children。 |
| `DialogTitle` | 对话框语义标题，用于无障碍关联。 |
| `DialogDescription` | 对话框语义说明，用于无障碍关联。 |
| `MarkdownView` | 沿用核心 Markdown 净化与链接处理，不执行插件自定义代码块。 |
| `openExternal` | 只允许 http(s)，经既有外链服务打开。 |
| `useOpenInApp` | 只允许 http(s)，在当前视图的作用域打开内置浏览器；hook 卸载后失效。 |
| `createLogger` | 创建带作用域的日志端口；debug/info/warn/error 接收消息与附加参数。 |
| `SettingsPage` | 设置页外壳；title 必填，说明、操作、返回和页脚以 props 传入。 |
| `SettingsGroup` | 设置分组；variant 为 rows/form/plain，内容放 children。 |
| `SettingsRow` | 设置行；title 必填，action 为行右控件，content/children 为补充内容。 |
| `useMessages` | 订阅后返回同一份私有文案作用域，不另建语言状态。 |
| `useChat` | 最小聊天操作；只在应用组件树内使用，不公开 store、消息对象或服务。 |
| `useSidePanel` | 当前标签作用域和本功能标签操作；修改校验注册代际，卸载后旧句柄失效。 |
| `preferences` | 自动加 feature:<id>: 前缀，禁止传入含冒号的功能 id。 |

<!-- END GENERATED ui-app-api -->

开放的范围随用到它的插件逐步扩大，以 `app.ts` 为准。应用的 store、服务层与领域模型不对插件公开，只经这里给出最小形状。用户身份与账号、会改变应用或用户状态的操作（新对话的默认权限、应用更新、业务埋点等）不开放：它们声明在仓库里不发布的 `@ftai/plugin-sdk-internal`，只有随应用发布的一方插件使用，不属于插件契约。

- **状态与释放**：每次 apply 创建独立状态，组件用 `useSyncExternalStore` 或局部状态订阅；快照引用稳定，资源经 `ctx.effect` 和组件 effect 释放。不共享应用 store，不引入 Pinia。旧调用结束不得覆盖接手方，已发出的 remote 命令跑完后仅丢弃旧结果。
- **显示名称**：包里的 `locale/en.json`、`locale/zh-CN.json` 写 `{ "meta": { "title", "description" } }`，并把 `locale` 列进 `files`（宿主直接读包目录）。在 `dataDir` 里存用户数据的插件另写 `meta.data`，一个名词短语说明这些数据是什么（如 `"你的设计与项目"`、`"your designs and projects"`），卸载确认的「同时删除…」照它写；不写时用「它保存的数据」。一方插件带着它们，就出现在设置「功能与插件」页，用户可以在那里停用整个插件；第三方插件的名称显示在能力中心的「插件」Tab。

还会有两类渲染 Agent 输出的挂载点：按插件记录类型渲染对话节点（插件记录的显示），按工具名渲染工具调用卡片。挂载点等第一个使用者出现时再加，类型定义随 `@ftai/plugin-sdk` 发布。

## 前后端通信

两条路：

- **remote（直接调用）**：插件后端的服务继承 `TypertRemoteService`，界面可调用的方法加 `@Remote`；插件后端在时命名空间就挂着，插件前端经 `ctx.remote.<命名空间>` 调用。
- **经模型衔接**：工具结果里带一个代码块，模型把它写进回复，插件前端按代码块语言名渲染。适合要留在对话记录里的结果。

remote 的写法（模板里有完整示例）：

```ts
// 插件后端 src/index.ts（ftai.host 指向它编译出的 lib/index.js）
import type { Context } from 'cordis'
import { Remote, TypertRemoteService } from '@ftai/plugin-sdk/host'
import type { Forecast } from './types.ts'

export class Weather extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, 'weather') }   // 服务名即命名空间，由插件 id 派生，所有插件里唯一
  @Remote
  async forecast(city: string): Promise<Forecast> { /* … */ }   // Forecast 定义在 src/types.ts
}
export default Weather

// 插件前端 src/client/index.ts
import type { Context } from 'cordis'
import type {} from '@scope/weather/remote'   // ftai-plugin-remote 生成的调用签名

export const inject = ['ftaiFeatures', 'remote']

export function apply(ctx: Context): void {
  ctx.inject(['remote.weather'], (ctx) => { /* await ctx.remote.weather.forecast('北京') */ })
}
```

规则：

- 参数与返回值只能是 JSON。宿主另传最后一个参数 `signal: AbortSignal`，界面取消调用时触发。边界上用到的类型放在 `src/types.ts`，经 `./types` 导出，插件前端以 `import type` 引用。
- 宿主调用方法之前按它声明的参数类型核对界面给的参数，不合的（类型不对、缺了必填的、多给了参数）不交给插件，界面收到宿主的错误 `invalid_params`，`details.issues` 逐条写明。只核对 JSON 能表达的部分：类别、字面量与枚举、对象的必填属性、数组的元素；递归的类型、函数、泛型参数放宽成不限，对象不拒多出来的属性，剩余参数（`...args`）不核对。取值范围、长度、格式之类方法自己核对。
- 调用不抛异常，结果是 `{ ok: true, value }` 或 `{ ok: false, error }`。插件后端用 `new RemoteError(code, message, details)` 给出可分支的错误码：错误码写成 `<插件 id>/<原因>`，`details` 原样交给界面。错误码先在 `src/types.ts` 里写成一个导出的接口（值是 `details` 的类型），再扩充 `@ftai/plugin-sdk/host` 的 `RemoteErrorDetailsMap`，写在两半共用的 `src/types.ts` 里。插件前端的结果类型（`@ftai/plugin-sdk/remote`）沿用这张表，按 `error.code` 分支时 `error.details` 带上对应的类型。宿主与连接自己的失败另有 `disconnected`（与宿主的连接断开）、`unavailable`（提供命名空间的插件已停用、卸载或正在重启）、`invalid_params`、`internal`。写法见移植指南第 5 步。
- 宿主要主动推给界面（状态变化、进度）时写成流式方法 `@Remote({ mode: 'stream' })`，返回可迭代对象，逐条交给界面。界面往流里回写（上行）还不支持。调用名与流式可以合写成 `@Remote({ name: '名字', mode: 'stream' })`；选项只认这两个键，别的键（如 dsh 的 `resources`）在生成 remote 产物与加载时都报错。
- 插件前端调一次流式方法得到一次打开的流，连接断开即结束。要跟随整个页面生命周期的，用 `ctx.remote.$stream({ name, open, ended })`：`open(signal)` 调流式方法，连接断开时按退避重开、从头给；每一条带 `value` 与 `accept()`，校验过开头的快照后调 `accept()`，之后再断开时的等待清零；这一次自己正常结束时抛出 `ended()` 给的错误，其余失败原样抛出，不再重开；`dispose()` 停下。
- 与会话相关的方法直接收 `sessionId` 字符串。
- 构建时在 `tsc` 之后运行 `ftai-plugin-remote`，生成 `lib/remote.js` 与 `lib/remote.d.ts`。它读源码：服务类要从 `ftai.host` 指向的入口导出，命名空间写成 `super(ctx, '<服务名>')` 的字符串字面量（或选项里的 `namespace`）；参数类型按包的 `tsconfig.json` 推导，投成上一条的校验用的 schema，写进 `lib/remote.js`，插件进程挂载命名空间时交给宿主。`package.json` 要声明 `./types` 与 `./remote` 两个导出：插件前端经它们引用边界类型与调用描述，没有 `./remote` 时生成命令报错。
- remote 方法名不能用命名空间服务自己的成员名（`remove`、`has`、`install` 等）：重名的方法在界面一侧挂不上，其余方法照常可用。要「删除」时写成 `removeItem` 这类名字。
- 命名空间随插件停用、卸载一起撤销，同名的命名空间已挂着时挂载失败。用到它的代码放在 `ctx.inject(['remote.<命名空间>'], …)` 里，等它挂上；不要写进插件顶层的 `inject`，否则插件要等自己的命名空间，在它挂上之前起不来。插件前端不用自己挂载。

## 能力声明

契约写到 `^2.3.0` 及以上的插件要在 `package.json` 里声明用到的敏感能力，没声明的接口调不到。声明给用户看：插件市场的详情页、
安装确认与插件详情都列出它。需求与产品约束见 [plugin-capabilities.md](plugin-capabilities.md)。

```json
"ftai": {
  "contract": "^2.3.0",
  "host": "./lib/index.js",
  "capabilities": ["tools.intercept", "approval.observe", "approval.answer"]
}
```

| 能力 | 档 | 管的接口 |
|---|---|---|
| `tools.intercept` | 敏感 | 监听 `tools/pre-execute`；`ctx.tools.guard` |
| `approval.observe` | 敏感 | 监听 `approval/request` |
| `prompt.rewrite` | 敏感 | 监听 `system-prompt/assemble` |
| `llm.rewrite` | 敏感 | 监听 `llm/stream` |
| `permissions.set` | 敏感 | `permissionPresets.set`、`approval.setPolicy` |
| `credentials.shared` | 敏感 | 经 `credentials.resolve`、`describe` 读别人保管的凭据（另外仍要用户按引用允许） |
| `web.routes` | 敏感 | `ctx.webServer` 的 `register`、`registerUpgrade`、`registerFallback`、`tapIndex`，`ctx.connection.fetch.register` |
| `presets.register` | 敏感 | 注册 Agent 预设：`ctx.agentPresets.register`，预设可以换掉它的会话的身份段、收起工具（2.4.0 起） |
| `sessions.history` | 敏感 | 读用户全部的会话，含不在内存里的：`ctx.sessionPersistence`，以及建在它上面的 `ctx.sessionQuery`（2.4.0 起） |
| `permissions.full-access` | 危险 | `permissionPresets.set` 切到完全访问 |
| `approval.answer` | 危险 | `approval/request` 答 `allowed-once`；`tools/pre-execute` 答 `allow` 代答默认询问 |
| `ftshare.token` | 危险 | `ctx.ftshare.accessToken()` 取当前用户的 FTShare 短期访问令牌（2.5.0 起，见 [plugin-capabilities.md](plugin-capabilities.md)） |

- 敏感的声明过就能用。危险的声明过才能发起，还要用户按插件授权：
  - 切到完全访问：没授权时宿主问桌面端的用户（仅允许本次、始终允许此插件、拒绝），调用等用户答完才返回，最多 60 秒；拒绝、
    超时或桌面端没开时报 `permission/full-access-not-allowed`。
  - 代答审批：没授权时插件的批准当它没表态，交给下一个应答方，最后是审批卡；卡上写明插件建议批准，用户可以在卡上授权它以后代答。
    插件的拒绝、取消与要求审批不受影响。没有界面应答时没授权的批准不算数。
  - 取 FTShare 令牌：同切到完全访问，没授权时问桌面端的用户，最多 60 秒；拒绝、超时或桌面端没开时报 `ftshare/not-allowed`，
    没登录报 `ftshare/signed-out`（不问用户），取令牌失败报 `ftshare/unavailable`。令牌以 `Authorization: Bearer` 请求 FTShare 网关，
    到期作废，每次使用前取一次；拿到的令牌至少还有一半的有效期。
  - 授权按包名记，升级保留，卸载删掉；FTShare 令牌的授权另外按 FtAi 用户记，换用户登录时重新问。用户在插件详情与「功能与插件」页的
    「插件权限」里撤销。
- 危险的不顶替敏感的：切到完全访问要同时声明 `permissions.set`，经 `approval/request` 代答要同时声明 `approval.observe`。
- 没声明就用：注册监听与网页路由时同步抛错，调服务报 `plugin/capability-not-declared`（插件进程按宿主给的声明提前报，宿主照样
  核对）。声明了没用到的照常。写得不对（不是字符串的列表、有本版本不认识的名字）时安装门禁拒绝（`plugin_capabilities_invalid`）。
- 契约早于 2.3.0 的插件当作声明了全部能力，详情页标「未声明能力」；危险的照样要授权。`ftai-migrate-plugin` 按源码写一份声明的
  草稿，作者核对。
- 一方插件同样声明，不要授权。外部应用（`ftai app`）里命令行装的插件，声明了危险的就算授权。经 `agent.ctx` 的调用不归属插件，
  不查声明，但危险的授权不了：经它代答与切到完全访问一律不算数，取 FTShare 令牌报 `ftshare/not-allowed`。
- 声明只约束宿主给的接口，不是隔离：插件仍能用 Node 的全部能力（见「发布与安装」的「安全前提」）。

## 当前限制

- **0.12 的部分接口尚未提供。** 逐项见 [移植指南对照表](porting-guide.md#对照表) 的「宿主尚未提供」。依赖这些服务的插件加载时失败，提示写明服务名与状态。
- **同步读取都变成了异步。** 跨进程读不了同步值：agent 的状态、配置、收件箱，`ctx.agents.list()`、`roots()`、`isOwnedBy()`，`stateOf()`。`ftai-migrate-plugin` 自动加 `await`，加不了的地方插 TODO。`ctx.agents.get()` 还是同步的，只认本进程见过的 agent。
- **没有本地开发回路。** 门禁只放行 npm 源上的包，目录、git、压缩包与 `link:` 一律拒绝。发布前要在本机试，起一个本机 npm 源，启动应用时用 `FTAI_PLUGIN_REGISTRY` 换掉设置页选的下载源（移植指南第 8 步）；也可以发预发布版本。
- **刚发布的版本有 24 小时冷却。** 不选发布不到 24 小时的版本：有更早的版本满足要求时装更早的，没有时才装新版本。发布后马上测试或升级，请指定精确版本。
- **安装不经过设置页的代理。** 安装与门禁核对都直接访问下载源。默认的 npmmirror 在国内一般能直连；切到 npm 官方源后，需要代理才能访问 npm 的网络里可能装不上。
- **宿主不校验工具参数。** 模型给工具的参数原样交给插件，插件自己核对（界面给 remote 的参数宿主按类型核对，见「前后端通信」）。
- **拿不到当前用户的完整身份。** 完整登录身份仅限内部 SDK（`ftaiAccount`）供一方插件使用；第三方插件如只需访问 FTShare，可在 2.5.0 起声明危险能力 `ftshare.token` 经用户授权换取短期访问令牌。

## 发布与安装

1. 插件发布到 npm 官方源（`registry.npmjs.org`），包名与作用域由作者自定。用户默认从 npmmirror 安装（它同步官方源，通常几分钟内跟上），可以在设置「网络」页的「下载源」切回 npm 官方源。
2. 用户在能力中心的「插件」Tab 里安装、启用、停用、升级与卸载，运行中都当场生效。
   - 插件市场（[ts-plugin-market.md](../features/ts-plugin-market.md)）列出我们上架的插件。从市场安装与更新都装市场审核过的精确版本，并核对它的完整性哈希；装着的插件按包名对上市场条目，有更新的版本时提示更新。
   - 也可以在右上角的「添加 → 按包名安装」按包名（可带版本）安装不在市场上的插件：只写包名时，装发布满 24 小时的最新版，已装着时即升级；写「包名@版本」装指定的版本。
   - 插件声明的设置页（`FeatureDefinition.settings`）从它在「插件」Tab 里的详情进入。
   - 详情页显示包根目录的 `README.md`（同 VS Code 扩展的「详情」，[ts-plugin-market.md](../features/ts-plugin-market.md) 的「README」）。市场上的插件在上架这个版本时读取：图片要用 https 地址；SVG 只能来自常见的徽章站点（`img.shields.io` 等）；不能写 `<svg>` 标签与 SVG 的 data URL；还是模板原文的 README 上不了架。相对路径只在 `repository` 指向 GitHub 或 gitlab.com 时改写成仓库里发布那次提交的地址，其余显示成纯文字（链接）或替代文字（图片）。README 里的 HTML 按 VS Code 的白名单渲染，脚本不执行，`style` 与类名不生效。不在市场上的已装插件显示本机包里的 README，相对路径不改写。
   - 停用与启用当场生效。停用时宿主等插件收尾，最多 20 秒，到时照常停用。安装、升级与卸载换一个插件进程，宿主与进行中的对话不重启；换进程的那一刻，所有插件的注册短暂撤销，插件正在执行的工具调用失败。
   - 卸载时宿主先停用这个插件并等它收尾，再删包、换插件进程，然后删掉它的 `cacheDir`；用户在卸载确认里勾选「同时删除…」时连 `dataDir` 一起删。卸载确认显示两个目录各占多少。有文件正被占用、删不掉的目录（多见于 Windows）原样留下，设置「存储空间」把它列成已卸载插件留下的数据，用户可以稍后删除。插件同时装在某个 profile 里时两个目录都不动（目录按包名共用）。
   - 插件进程崩溃时，宿主撤销它的全部注册，正在进行的拦截按上面「拦截」的规则收场（没声明 `failClosed` 的当它没表态），然后重启进程、重新激活插件。
3. 安装门禁核对三项，任何一项不符就拒绝，插件目录不变（门禁之后安装失败时也一样）：
   - 来源：每个包都来自 npm 官方源、带完整性哈希；
   - 白名单（开启时）：「包名@版本」与完整性哈希都在单上；
   - 契约：直接安装的包有 `ftai.host` 或 `ftai.client`，并有满足本版本的 `ftai.contract`。

   桌面端的市场只负责挑选、钉版本与展示，也不开白名单：插件仍是用户信任的代码。上架前的人工审核在服务端完成，不改变这一点。私有源是另外的需求。

**插件权限**（设置「功能与插件」页，存在宿主、改了当场生效）：
- 按插件的授权：切到完全访问、代答审批与 FTShare 令牌三项危险能力，插件第一次要用时问用户，用户允许过的列在这里，能撤销（见「能力声明」）；FTShare 令牌的授权只列当前用户的。早先的全局开关「允许插件把对话切到完全访问」已去掉，开过的不迁移。撤销不撤回已经切过去的会话。用户自己切（界面、远程控制、`ftai app --preset`）不受它管。
- 插件的 HTTP 路由只收本机回环的 Host 与用户加的可信 Host（`host`、`host:port` 或 `*.example.com`，通配只配子域名、至少两段，不收 IP 的通配），默认没有。可信 Host 只对插件的普通路由生效：`/api` 与首页（`ctx.connection`）仍只收本机，宿主自己的路径也只收本机。Origin 只认与 Host 相同的，可信 Host 不当作可信 Origin；所以发到插件路由的 OAuth `form_post` 回调（带着提供方的 Origin）会被拒。

**安全前提**：插件是用户信任的代码，与用户同权，信任在安装时给出。按包名安装市场上没有的「包名@版本」时，安装确认换成警告样式，列出源上的发布者、发布时间与声明的能力，用户勾选「我了解风险」之后才能装。插件后端与宿主不在同一个进程，但插件进程里没有隔离：插件可以用 Node 的全部能力，不经沙箱。插件前端与应用同一个页面。插件能访问用户能访问的全部文件与网络。沙箱与审批管的是模型发起的动作，不管插件自己的代码。恢复审核之前，用户只应安装信任的作者发布的插件。

## React 正式客户端入口

插件前端统一使用 React 18.3.1，公开 `/app`、`/features` 与唯一 React 双半模板（详细开发流程见 [plugin-react-porting.md](plugin-react-porting.md)）：

- 客户端继承 `@ftai/plugin-sdk/tsconfig.client.json`，使用 `defineClientConfig`，入口为 `src/client/index.ts`，产物为启动壳加载的单文件 factory `lib/client.js`。
- React / ReactDOM 固定 `18.3.1`，由 `@ftai/client-react` 提供 `react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom`、`react-dom/client`；消费者在 `ftai.client.external` 中声明所需共享行（`@ftai/client-react`、`@ftai/client-app`），不得自带第二份 React。
- `cordis` 与 remote 类型从上游 `cordis`、`@ftai/plugin-sdk/remote` 取得；应用桥提供宿主命名空间，不再 `$mount`。
- [正式模板](../../packages/plugin-sdk/template/DEVELOPMENT.md) 包含宿主工具、remote、React 设置页与 Markdown 卡片；模板 `README.md` 为占位空壳，上架插件市场前必须替换为插件说明。
- 宿主安装、升级与冷启动仅提供 `@ftai/client-react` 与 `@ftai/client-app` 两行；引用已退役 Vue 行的旧包统一以 `plugin_client_unavailable` 拒绝，原包、配置与会话不动。
