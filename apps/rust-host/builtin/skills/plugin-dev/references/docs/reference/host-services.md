---
description: 插件后端可以使用的宿主服务和扩展点、各自需要声明的能力、扩展点失败时的处理、各类标识的命名规则，以及尚未提供的能力。
---

# 宿主服务与扩展点

本页列出插件后端可以依赖的全部接口，对应插件契约 2.5.0。用法和示例见[插件后端](../host.md)。类型和函数都从 `@ftai/plugin-sdk/host` 引入，方法的参数和返回值以类型声明为准，文档与类型声明不一致时，以类型声明为准。不在本页的内容不属于插件契约，随时可能变化。

契约 2.0.0 只提供 `tools`、`systemPrompt`、`sessionProjections`、`agents`、`fs`、`attachments`、`llm` 七个服务的部分方法，以及 `tools/pre-execute`、`agent/created`、`agent/assistant-stream`、`session/event` 四个扩展点。本页其余的服务、方法和扩展点从契约 2.1.0 起提供，`ctx.localInstall` 从 2.2.0 起提供，`ctx.agentPresets`、`ctx.sessionPersistence`、`ctx.sessionQuery`、`ctx.sessionProjectionCache` 和 `ctx.agents.create()` 的 `meta.agentPreset` 从 2.4.0 起提供，`ctx.ftshare` 从 2.5.0 起提供。各版本对应的 FtAi Desktop 见[版本兼容性](./compatibility.md)。

「能力」一列是契约 2.3.0 起要在 `ftai.capabilities` 中声明的能力，见[能力声明与授权](../capabilities.md)。

## 服务清单

使用以下服务时，要把服务名写进 `inject`。读取宿主状态的方法都是异步的。

### Agent 与工具

| 服务                | 用途                                                                           | 主要方法                                                                                                                     | 能力                                 |
| ------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `tools`             | 注册模型可以调用的工具，查询和执行工具                                         | `register(defineTool({ … }))`、`guard()`、`get()`、`schemas()`、`execute()`                                                  | `guard()` 需要 `tools.intercept`     |
| `systemPrompt`      | 系统提示词的段落、运行环境段、变量和工具提供者                                 | `section()`、`context()`、`variable()`、`tools()`、`assemble()`、`refreshContext()`                                          |                                      |
| `agents`            | 创建、恢复和列出 Agent，取得 Agent 的句柄                                      | `create({ meta, agentOptions, setup })`、`resume({ resumeSessionId })`、`list()`、`roots()`、`get(id)`、`currentInitiator()` |                                      |
| `agentPresets`      | Agent 预设：列出和注册预设，给会话定下或更换预设，见 [Agent 预设](#agent-预设) | `list()`、`resolve(id)`、`register(definition)`、`mount(agent.ctx, id)`、`select(agent, id)`、`presetForSession(session)`    | `register()` 需要 `presets.register` |
| `agentDefaultModel` | 读取和修改新对话的默认模型                                                     | `currentSelection()`、`saveSelection()`                                                                                      |                                      |
| `commands`          | 后端注册的斜杠命令，出现在输入框的斜杠菜单中                                   | `register({ name, description, handler })`、`list(sessionId)`、`execute(sessionId, line)`                                    |                                      |
| `skills`            | 读取模型可以使用的 Skill，注册新的 Skill                                       | `list()`、`get(name)`、`register({ name, description, source, content, … })`                                                 |                                      |
| `subagents`         | 启动子 Agent，与委派工具走同一条路径                                           | `startActivation()`、`sendMessage()`、`interrupt()`、`listChildren()`、`waitForChildren()`                                   |                                      |
| `compaction`        | 压缩会话的上下文                                                               | `compactNow(sessionId)`、`compactIfNeeded(sessionId, trigger)`                                                               |                                      |
| `goals`             | 读取和修改会话的 Goal，与界面走同一条路径                                      | `get(sessionId)`、`create()`、`edit()`、`pause()`、`resume()`、`complete()`、`clear()`                                       |                                      |
| `schedule`          | 已安排的任务，可以往任意会话排任务                                             | `create(sessionId, request)`、`list()`、`catalog()`、`update()`、`delete()`                                                  |                                      |
| `jobs`              | 后台任务：工作在插件进程中运行，宿主登记任务、转发控制信号                     | `start({ kind, label, owner, run })`、`list()`、`read()`、`kill()`、`wait()`                                                 |                                      |
| `userQuestions`     | 向用户提问，与模型的 `ask_user_question` 显示同样的卡片                        | `ask({ questions, sessionId, signal })`、`answer()`                                                                          |                                      |

### 会话与工作区

| 服务                     | 用途                                                                                | 主要方法                                                                                       | 能力               |
| ------------------------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------ |
| `sessions`               | 创建、读取和分叉会话，登记插件记录的消息投影                                        | `create(id, { cwd })`、`get(id)`、`list()`、`fork()`、`flush()`、`registerMessageProjection()` |                    |
| `sessionProjections`     | 从会话日志计算状态，计算过程在插件进程中运行                                        | `register()`、`stateOf(session, key)`                                                          |                    |
| `sessionQuery`           | 只读地查询用户的全部会话，包括不在宿主内存中的会话，见[读取历史会话](#读取历史会话) | `listSessions()`、`readSession(id)`、`readTitle(id)`、`observeSession(id)`                     | `sessions.history` |
| `sessionPersistence`     | 只读地读取已保存的会话，`sessionQuery` 建在它上面                                   | `list()`、`stat(id)`、`open(id, 'read')`                                                       | `sessions.history` |
| `sessionProjectionCache` | 为不在宿主内存中的会话计算和缓存投影，与 `sessionPersistence` 一起提供              | `cachedSnapshot(header, keys)`、`coldSnapshot(header, inheritedEventCount, events)`            |                    |
| `workingDirectory`       | 读取和切换会话的工作目录，与界面走同一条路径                                        | `get()`、`set()`、`ensure()`、`defaultDirectory()`                                             |                    |
| `workspaceRegistry`      | 工作区的登记，以及会话的归档和置顶                                                  | `create(path)`、`list()`、`archiveSession(id)`、`pinSession(id)`、`resolveByPath(path)`        |                    |

### 文件、命令与网络

| 服务            | 用途                                                                      | 主要方法                                                                                                                | 能力                                 |
| --------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `fs`            | 与文件工具使用同一套路径解析和写入流程；不是权限边界                      | `resolve()`、`stat()`、`readBytes()`、`readText()`、`listDir()`、`writeBytes()`、`writeText()`、`editText()`、`watch()` |                                      |
| `attachments`   | 存入和读取图片、文件附件，得到的引用可以放进工具结果和模型请求            | `saveImages()`、`saveFile()`、`readImage()`、`readFileStream()`、`validateImage()`                                      |                                      |
| `shell`         | 在会话的沙箱中执行命令，始终断网，不弹审批                                | `resolve({ command, execution })`、`execute(spec)`                                                                      |                                      |
| `sandboxPolicy` | 读取会话的沙箱策略，只读                                                  | `resolve({ sessionId, execution })`、`defaultMode()`、`workspaceRoot()`                                                 |                                      |
| `sandbox`       | 把一条命令的启动参数围进沙箱，进程由调用方自己启动                        | `confine(argv, policy, signal)`                                                                                         |                                      |
| `subprocess`    | 在插件进程中启动子进程，不经过沙箱和审批                                  | `spawn()`、`resolveExecutable()`                                                                                        |                                      |
| `web`           | 联网搜索和抓取网页，与 `web_search`、`web_fetch` 工具使用同一套校验和上限 | `search({ query, maxResults })`、`fetch({ url })`                                                                       |                                      |
| `webServer`     | 接收本机的 HTTP 请求和 WebSocket，例如 OAuth 回调和 Webhook               | `register({ kind, path, handler })`、`registerUpgrade()`、`port`                                                        | `web.routes`                         |
| `connection`    | 只给应用页面或已登录的浏览器使用的路由，路径在 `/api` 下                  | `fetch.register()`、`requestRejection(req)`                                                                             | `fetch.register()` 需要 `web.routes` |

### 模型

| 服务  | 用途                                                   | 主要方法                                                                                                    |
| ----- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `llm` | 注册模型路由、列出模型、查询模型信息、在插件内调用模型 | `registerRoute()`、`registerAdapter()`、`listProviders()`、`listModels()`、`resolveModelInfo()`、`stream()` |

### 审批、权限与凭据

| 服务                | 用途                                                                                    | 主要方法                                                                         | 能力                                                                         |
| ------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `approval`          | 读取和切换会话的审批策略，在工具执行中途申请用户批准                                    | `config()`、`overrideOf(sessionId)`、`setPolicy(sessionId, policy)`、`request()` | `setPolicy()` 需要 `permissions.set`                                         |
| `permissionPresets` | 读取权限预设和会话当前的预设，切换会话的预设                                            | `names()`、`catalog()`、`current(sessionId)`、`set(sessionId, name)`             | `set()` 需要 `permissions.set`；切到完全访问还需要 `permissions.full-access` |
| `credentials`       | 凭据，按插件隔离：插件只能读写自己的记录                                                | `resolve()`、`describe()`、`set()`、`unset()`、`readRecord()`、`modifyRecord()`  | 读取别处保管的凭据需要 `credentials.shared`                                  |
| `ftshare`           | 契约 2.5.0 起：当前用户的 FTShare 短期访问令牌，见[FTShare 访问令牌](#ftshare-访问令牌) | `accessToken()`                                                                  | `ftshare.token`，并要用户授权                                                |

### 插件自身

| 服务            | 用途                                                                                       | 主要方法                                             |
| --------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `storageDomain` | 插件自己的结构化数据，按插件隔离                                                           | `open()`、`get()`                                    |
| `storage`       | 同上，以 `ctx.storage.domain` 的形式提供                                                   | `domain`                                             |
| `settings`      | 插件自己的配置文档，加载时按导出的 `Config` 校验后作为 `apply` 的第二个参数                | `describe()`、`update()`、`replace()`、`configure()` |
| `localInstall`  | 契约 2.2.0 起：插件的数据目录 `dataDir`、缓存目录 `cacheDir`，以及本机 `ftai` 的位置 `cli` | 只有属性                                             |
| `loader`        | 停用和启用插件，与「插件」页面的开关走同一条路径                                           | `list()`、`setEnabled()`                             |
| `messageFeeds`  | 契约 2.6.0 起：把插件掌握的消息交给主动助理，见[消息来源](#消息来源)                        | `register(feed)`                                     |

外部应用用 `ftai app --profile <名称>` 启动的进程中，另有 `cmdlineArgs`（命令行参数）、`appExit(code)`（退出）和 `appReady`（等待启动完成）三项。在用户的桌面应用中，参数为空，`appExit` 只记录日志。

### 消息来源 {#消息来源}

`messageFeeds` 让插件把自己掌握的消息交给「主动助理」：它定时来读新消息，判断要不要替用户处理。用户在主动助理的设置里打开这个来源之后才会开始读。

```ts
export function apply(ctx: Context): void {
  ctx.inject(['messageFeeds'], scope => {
    const { ready } = scope.messageFeeds.register({
      id: 'acme-mail',
      name: { 'zh-CN': 'Acme 邮件', 'en-US': 'Acme Mail' },
      threadIsTask: true,
      async poll(cursor: number | null, signal) {
        const mails = await readMails(cursor ?? Date.now(), signal)
        return { events: mails.map(mail => ({ id: mail.id, text: mail.body })), cursor: Date.now() }
      },
    })
    ready.catch(error => scope.logger.warn(`feed was refused: ${String(error)}`))
  })
}
```

- 主动助理没有开启时没有这个服务，要用 `ctx.inject` 等它；它重新开启时，回调会再执行一次。用 `ftai app --profile` 启动的外部应用进程中没有这个服务。
- `id` 不合法、已被占用或留给内置来源（`git`、`inbox` 和 `inbox-` 开头）时，`ready` 以 `message-feeds/invalid-id`、`message-feeds/duplicate`、`message-feeds/reserved` 拒绝。
- `poll` 大约每分钟调用一次，5 分钟没有结果算这一轮失败，下一轮再试。`since` 和选项的 `choices` 要在 30 秒内给出结果。
- 游标和返回的事件要能序列化成 JSON。游标由主动助理保存，插件重启后接着上次的位置读。

### 不需要注入的能力

| 能力           | 写法                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------ |
| Remote 服务    | 服务类继承 `TypertRemoteService`，方法标注 `@Remote`，见[前后端通信](../remote.md) |
| 写入插件记录   | `await appendPluginRecord(session, type, data)`，读取用 `pluginRecordOf(event)`            |
| 本次调用的信息 | 在 Remote 方法中读取 `ctx.invocation`                                                      |
| Cordis 自带    | `ctx.logger`（写入 FtAi 的日志）、`ctx.effect`、`ctx.on`、`ctx.inject`、`ctx.get`          |

### 写进 `inject` 之后

`inject` 依赖的服务不存在时，有两种结果：

- 依赖了 FtAi 已知、但尚未提供或不再提供的服务（例如 `planMode`、`agentLoop`）时，插件在加载时失败，「插件」页面显示「依赖的 ctx.{服务名} 在这个版本没有提供，没有加载」，其他插件照常加载。
- 依赖了其他名字时，插件会一直等待，因为这个服务可能由别的插件提供。

> [!WARNING]
> `pluginRemote` 不能注入，写进 `inject` 后插件会一直等待，也不会报错。提供 Remote 服务只需要继承 `TypertRemoteService`。

插件写入会话的内容只能是插件记录和通过 Agent 句柄发送的用户消息，不能写入自定义的会话事件。这是因为模型的输入必须能从会话日志重建。

插件之间不能引用彼此的运行时代码，只能通过服务协作，或者引用对方公开的服务、事件和 Remote 声明的类型。

### Agent 句柄

`ctx.agents` 和事件提供的句柄包含 `agent.id`（同时也是会话 id）、`agent.session` 和 `agent.ctx`。Agent 与会话一一对应。

| 成员                                                             | 说明                                                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `agent.ctx`                                                      | 这个 Agent 的上下文，上面的注册只对这个会话生效，随 Agent 结束自动注销                            |
| `agent.ctx.tools.register()`、`agent.ctx.tools.restrict(filter)` | 注册只对这个会话生效的工具；限制可用的工具，`filter` 是 `{ allow }` 或 `{ deny }`，多个限制取交集 |
| `agent.ctx.systemPrompt.section()`                               | 添加只对这个会话生效的提示词                                                                      |
| `agent.ctx.on()`、`agent.ctx.commands.register()`                | 只接收这个 Agent 的扩展点；注册只对这个会话生效的命令                                             |
| `followup()`、`steer()`、`inject()`、`send()`                    | 发送用户消息：排队单独成一轮、插话、放进下一步的输入、自行指定。消息用 `createUserMessage()` 创建 |
| `cancel()`、`whenIdle()`、`runMaintenance()`                     | 取消这一轮；等待空闲；占用空闲的 Agent 做维护                                                     |
| `status`、`options`、`inbox`                                     | 状态、请求配置和收件箱，读取时都要 `await`                                                        |

`agent.ctx` 上的注册和调用不归属某个插件，经它代答审批或切到完全访问一律不算数，见[外部应用与 `agent.ctx`](../capabilities.md#外部应用与-agent-ctx)。

### Agent 预设 {#agent-预设}

Agent 预设是一份有名字的组合，决定会话的身份段和模型能看到的工具。内置的预设只有 `ftai`，插件可以通过 `ctx.agentPresets.register()` 注册自己的预设，这需要声明 `presets.register`。

- 会话在创建时定下预设，记在会话头的 `agentPreset` 中。第一轮开始之前可以更换，开始之后锁定。
- 新会话不指定预设时，使用用户在设置中选择的默认预设；它不存在时使用 `ftai`。默认预设只能由用户在设置中修改。
- 预设不存在了的会话（例如注册它的插件已经停用）仍然可以查看，但不能继续对话，发送消息时报 `agent-preset/not-found`。
- 子 Agent 沿用父会话的预设。

`register()` 接收的定义如下：

| 字段                  | 说明                                                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | 预设的 id，必填。为空或与已有的预设重名时，`register()` 以 `agent-preset/invalid` 失败                                                        |
| `name`、`description` | 预设的名称和说明                                                                                                                              |
| `order`               | 在列表中的顺序，数字小的在前                                                                                                                  |
| `persona`             | 换掉顶层会话的身份段。回复语言的规则不变，子 Agent 仍按委派给它的身份                                                                         |
| `tools`               | 模型能看到哪些工具，写法与 `agent.ctx.tools.restrict()` 的 `filter` 相同                                                                      |
| `plugins`             | 只对这个预设的会话生效的插件，每一项是插件本身或 `[插件, 配置]`。这些插件注册的工具、提示词段等，以及对会话的监听，只作用于使用这个预设的会话 |

`register()` 返回撤销函数，预设也会随插件停用或卸载而撤销。DeepSeek Harness 的插件行（例如 `{ name: '@deepseek-ai/dsh-persona', config }`）不被接受，`register()` 会以 `TypeError` 失败。

`ctx.agentPresets` 的其他方法：

| 方法                        | 说明                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `list()`、`defaultId`       | 全部预设；默认预设的 id，读取时要 `await`                                                                             |
| `resolve(id)`               | 查找一个预设，不传 `id` 时是默认预设；没有这个预设时以 `agent-preset/not-found` 失败                                  |
| `mount(agent.ctx, id)`      | 给还没开始的会话定下预设，在 `ctx.agents.create()` 的 `setup` 中调用；不传 `id` 时使用默认预设                        |
| `select(agent, id)`         | 在第一轮之前更换会话的预设。开始过一轮时以 `agent-preset/locked` 失败，没有这个预设时以 `agent-preset/not-found` 失败 |
| `composedPreset(agent.ctx)` | `agent.ctx` 所在会话此刻的预设；不是 Agent 的上下文时为 `undefined`                                                   |
| `presetForSession(session)` | 会话此刻的预设，`session` 是带 `id` 的对象；没有这个会话时为 `null`                                                   |

创建会话时，可以在 `meta.agentPreset` 中指定预设。不指定时使用默认预设，指定的预设不存在时报 `agent-preset/not-found`：

```ts
import type {} from '@ftai/plugin-sdk/host'
import type { Context } from 'cordis'

export const name = 'acme-analyst'
export const inject = ['agents', 'agentPresets']

export async function apply(ctx: Context) {
  // 需要在 ftai.capabilities 中声明 presets.register
  await ctx.agentPresets.register({
    id: 'acme-analyst',
    name: 'Acme Analyst',
    persona: 'You are a research analyst. Cite a source for every figure.',
    tools: { allow: ['web_search', 'web_fetch'] },
  })
}

export async function startAnalysis(ctx: Context) {
  const { agent, dispose } = await ctx.agents.create({
    meta: { agentPreset: 'acme-analyst' },
  })
  return { sessionId: agent.id, dispose }
}
```

### 读取历史会话 {#读取历史会话}

`ctx.sessionQuery` 和 `ctx.sessionPersistence` 用来读取用户的全部会话，包括不在宿主内存中的会话，`ctx.sessionProjectionCache` 为这些会话计算投影。使用前两者要声明 `sessions.history`，没有声明时调用以 `plugin/capability-not-declared` 失败。

- 这些接口只读：不把会话读进宿主的内存，也不占用写锁，其他进程正在写入的会话同样可以读取。写入会话仍然通过 `ctx.sessions` 和 `appendPluginRecord()`。
- 刚创建、还没有写过事件的会话尚未保存，不在 `sessionPersistence` 中；`sessionQuery` 会用宿主内存中的会话补上。
- `sessionQuery` 和 `sessionProjectionCache` 随 `sessionPersistence` 一起提供。一般用 `sessionQuery` 即可。

`ctx.sessionQuery` 的方法如下。在宿主内存中的会话按内存中的内容读取，其余的从磁盘读取：

| 方法                 | 说明                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listSessions()`     | 全部会话，按创建时间从新到旧排列。每一项是 `{ header, live, persisted }`：会话头，此刻是否在宿主内存中，是否已经保存                                                                                              |
| `readSession(id)`    | 读出整个会话 `{ session, inheritedEventCount, events }`，`events` 是日志原文，没有结束的最后一轮不会补上收尾事件。没有这个会话时以 `session/not-found` 失败                                                       |
| `readTitle(id)`      | 最新的标题 `{ title, eventSeq, updatedAt }`；日志中没有标题时为 `undefined`，没有这个会话时以 `session/not-found` 失败                                                                                            |
| `observeSession(id)` | 读出一个会话 `{ source, header, inheritedEventCount, events, cursor, revision }`。选项 `projectionMode` 只支持 `'none'`，传入 `'all'` 时以 `UNSUPPORTED_CAPABILITY` 失败，需要投影时使用 `ctx.sessionProjections` |

`ctx.sessionPersistence` 读取已保存的会话：

| 方法               | 说明                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `list()`           | 已保存的全部会话，包括子 Agent 的，不保证顺序，读不出来的会话会被跳过。只读会话头，每一项是 `{ header, revision, sizeBytes }` |
| `stat(id)`         | 一个已保存的会话，没有时为 `undefined`                                                                                        |
| `open(id, 'read')` | 以只读方式打开会话，得到句柄；没有这个会话时以 `session/not-found` 失败，传入 `'write'` 时以 `session/read-only` 失败         |

句柄的 `read(offset, length)` 读取 seq 从 `offset`（默认为 0）开始的最多 `length` 个事件（默认读到末尾），每次调用都重新读取日志。日志读不出来时以 `session/unreadable` 失败，会话已被删除时以 `session/not-found` 失败。句柄的 `append()` 和 `flush()` 以 `session/read-only` 失败；调用 `close()` 之后再读，以 `session/handle-closed` 失败。

`revision` 是会话日志的变更令牌。日志只会追加，令牌相同就表示日志没有变化。令牌的内容没有含义，只能比较是否相等。

`ctx.sessionProjectionCache` 为不在宿主内存中的会话计算投影，计算使用已注册的 `ctx.sessionProjections`，结果缓存在调用方插件自己的缓存目录中，丢失后从日志重新计算：

- `cachedSnapshot(header, keys)` 同步读取缓存，不读日志。结果可能落后于日志，`asOfSeq` 是各项都已计算到的位置。没有可用的缓存时为 `undefined`。
- `coldSnapshot(header, inheritedEventCount, events)` 接收按 seq 排好的整个日志，从缓存的位置继续计算到末尾，并把结果写回缓存。
- `cachedPredecessorTitle()` 总是返回 `undefined`。

```ts
import type {} from '@ftai/plugin-sdk/host'
import type { Context } from 'cordis'

export const inject = ['sessionQuery']

// 需要在 ftai.capabilities 中声明 sessions.history
export async function recentTitles(ctx: Context, limit: number) {
  const records = await ctx.sessionQuery.listSessions()
  const result: { id: string, title: string | undefined }[] = []
  for (const record of records.slice(0, limit)) {
    const title = await ctx.sessionQuery.readTitle(record.header.id)
    result.push({ id: record.header.id, title: title?.title })
  }
  return result
}
```

### FTShare 访问令牌 {#ftshare-访问令牌}

`ctx.ftshare.accessToken()` 返回当前用户的 FTShare 短期访问令牌 `{ token, expiresAt }`，`expiresAt` 是到期时刻的 Unix 毫秒时间戳。插件以 `Authorization: Bearer <token>` 请求 FTShare 的接口，FTShare 按令牌对应用户的套餐放行，消耗的是这个用户的额度。

使用它要声明危险能力 `ftshare.token`，并且要用户按插件授权：插件第一次调用时，FtAi 会询问用户，见[使用 FTShare 订阅](../capabilities.md#使用-ftshare-订阅)。

- 令牌只能用于访问 FTShare，到期后失效，不能当作 FtAi 的登录凭据使用。
- 每次使用前调用一次 `accessToken()`，不要自己保存令牌。拿到的令牌至少还有一半的有效期；有效期的前一半内重复调用，得到的是同一枚令牌，不会重复签发。
- 令牌沿用用户当前登录的身份（个人或公司），按哪个套餐放行由 FTShare 决定。用户退出登录或切换用户后，再次调用得到的是新用户的令牌，或者以 `ftshare/signed-out` 失败。

| 错误码                           | 含义                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `plugin/capability-not-declared` | 没有声明 `ftshare.token`，不会询问用户                                                                 |
| `ftshare/not-allowed`            | 用户没有允许：拒绝、关闭对话框、60 秒内没有答复，或者桌面端没有打开；经 `agent.ctx` 调用时也是这个错误 |
| `ftshare/signed-out`             | 用户没有登录 FtAi，不会询问用户                                                                        |
| `ftshare/unavailable`            | 取令牌失败，例如网络不通                                                                               |

```ts
import type {} from '@ftai/plugin-sdk/host'
import type { Context } from 'cordis'

export const inject = ['ftshare']

// 需要在 ftai.capabilities 中声明 ftshare.token
export async function fetchFtshare(
  ctx: Context,
  url: string,
): Promise<Response | undefined> {
  try {
    const { token } = await ctx.ftshare.accessToken()
    return await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  }
  catch (error) {
    const code = (error as { code?: unknown }).code
    // 用户没有允许或没有登录：按没有订阅处理，不要反复请求
    if (code === 'ftshare/not-allowed' || code === 'ftshare/signed-out') {
      return undefined
    }
    throw error
  }
}
```

## 扩展点

扩展点是宿主在 Agent 运行过程中触发的事件，插件用 `ctx.on(名称, 监听器)` 监听，插件停用时自动注销。`agent.ctx.on()` 只接收这个 Agent 的事件。

扩展点分为三种类型：

- **拦截**：监听器组成有序的链，调用 `next()` 把决定权交给下一个监听器，且只能调用一次（`tools/execute` 可以再调用一次来重试）。
- **等待**：宿主依次等待每个监听器完成后再继续，每个最多等待 30 秒。
- **观察**：宿主不等待监听器，监听器也不能修改内容。

### 失败时的处理

拦截类监听器失败（抛出错误、60 秒内没有结论、插件进程不可用、答复的格式不对）时，按「当它没表态」处理：

- 已经从 `next()` 拿到结论的，使用这个结论。
- 没有调用过 `next()` 的，宿主照常执行后面的监听器和默认行为。
- 调用了 `next()`、还没有拿到结论的，这一次按拒绝处理。

需要「失败即拒绝」时，注册时写 `ctx.on(名称, 监听器, { failClosed: true })`。这样的监听器失败一律按拒绝处理；插件进程重启期间，它在 `tools/pre-execute`、`tools/execute`、`tools/post-execute` 上的拦截照样生效，调用不会派发，结果也不会放出。各扩展点的「拒绝」含义不同，见下表。

> [!TIP]
> **契约 2.1.0 及更早**
>
> 在实现契约 2.1.0 及更早版本的 FtAi 上，拦截类监听器失败一律按拒绝处理。

等待类监听器失败（抛出错误、超时、插件进程不可用）时，后面的监听器不再调用，第一个错误交回发起这个操作的一方。个别扩展点的处理不同，见下表。

### 工具

| 扩展点               | 类型 | 触发时机和用途                                                                     | 失败时                                                                                                | 能力                                                             |
| -------------------- | ---- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `tools/pre-execute`  | 拦截 | 工具执行前：放行、拒绝、取消或要求审批。默认放行，工具本身要求审批时询问用户       | 当它没表态；`failClosed` 时拒绝这次调用                                                               | `tools.intercept`；返回 `allow` 代答审批还需要 `approval.answer` |
| `tools/execute`      | 拦截 | 包住工具的执行：调用 `next()` 得到结果，可以重试或更换 `exec.signal`，不能修改参数 | 不设超时。当它没表态：没调用 `next()` 时照常执行工具，拿到过结果时使用它；`failClosed` 时这次调用失败 |                                                                  |
| `tools/post-execute` | 拦截 | 工具结果写进会话之前：收下、替换内容、拦下或追加上下文                             | 当它没表态，结果照下游的；`failClosed` 时换成固定的失败文本                                           |                                                                  |
| `tools/result`       | 观察 | 工具结果确定之后                                                                   |                                                                                                       |                                                                  |
| `tools/change`       | 观察 | 工具的注册或按 Agent 的限制发生变化，没有载荷                                      |                                                                                                       |                                                                  |

### Agent 与回路

| 扩展点                                                                 | 类型 | 触发时机和用途                                           | 失败时                                                          |
| ---------------------------------------------------------------------- | ---- | -------------------------------------------------------- | --------------------------------------------------------------- |
| `agent/created`                                                        | 等待 | Agent 创建或恢复时，在这里按会话注册工具和提示词         | 新会话不会创建，错误交回调用方；恢复的会话和子 Agent 只记录日志 |
| `agent/disposed`                                                       | 观察 | Agent 从宿主的内存中卸下                                 |                                                                 |
| `agent/status`                                                         | 观察 | Agent 在空闲和运行之间切换                               |                                                                 |
| `agent/error`                                                          | 观察 | 一步或一轮失败                                           |                                                                 |
| `agent/inbox/inserted`、`agent/inbox/claimed`、`agent/inbox/discarded` | 观察 | 一条消息进入收件箱、被这一轮认领、被丢弃                 |                                                                 |
| `agent/pre-step`                                                       | 拦截 | 一步开始之前：追加消息、替换消息或否决这一步             | 当它没表态；`failClosed` 时否决这一步，这一轮以 `blocked` 结束  |
| `agent/request`                                                        | 拦截 | 模型调用发出之前：更换路由、推理强度或输出上限           | 当它没表态；`failClosed` 时这一轮以错误结束                     |
| `agent/request-error`                                                  | 拦截 | 模型请求失败时：返回 `{ kind: 'retry' }` 立即再请求一次  | 超时或崩溃时按不接手，交回内置的重试判断                        |
| `agent/assistant-stream`                                               | 观察 | 模型的流式输出，按 start、若干 chunk、end 的顺序送达     |                                                                 |
| `agent/turn-stopping`                                                  | 等待 | 一轮正常结束之前，这里追加的插件记录落在 `turn/end` 之前 | 只记录日志，这一轮照常结束                                      |
| `subagent/start`、`subagent/end`                                       | 观察 | 子 Agent 的一段运行开始和结束                            |                                                                 |

#### 消息中的文件 {#消息中的文件}

用户消息的文件块（`{ type: 'file', attachment }`）有两种 `attachment`，按有没有 `attachmentId` 区分：

| 类型           | 字段                            | 含义                                                                                         |
| -------------- | ------------------------------- | -------------------------------------------------------------------------------------------- |
| `FileRef`      | `attachmentId`、`name`、`bytes` | 附件存储中的副本，用 `ctx.attachments.fileHostPath()` 取路径，用 `readFileStream()` 读取内容 |
| `LocalFileRef` | `path`、`name`、`bytes`         | 用户从本机附上的原文件，`path` 是它的绝对路径。文件可能已经被移动或删除，也不要改写它        |

`agent/pre-step` 的监听器不处理文件时，把文件块原样交回即可。交回的消息形状不对时，宿主会否决这一步，并在日志中写明插件名和原因。

`agent/request-error` 的 `failure.code` 是宿主用于判断重试的分类。若需区分同一分类下的具体原因，请读取 `failure.providerError` 中的 `code`、`param` 和 `requestId`，不要从错误文案中猜测。这些字段、HTTP 失败状态 `failure.status` 和建议等待时间 `failure.providerRetryAfterMs`（毫秒）都可能缺省。流开始后才收到的失败没有 HTTP 失败状态。

### 会话

| 扩展点             | 类型 | 触发时机和用途                                 | 失败时                                                 |
| ------------------ | ---- | ---------------------------------------------- | ------------------------------------------------------ |
| `session/event`    | 观察 | 每条事件写入会话日志时，插件的会话投影由它驱动 |                                                        |
| `session/created`  | 观察 | 会话进入宿主的内存，包括新建、查看和恢复       |                                                        |
| `session/disposed` | 观察 | 会话从宿主的内存中卸下                         |                                                        |
| `session/flush`    | 等待 | 一批事件写下之后，插件据此落盘自己缓冲的数据   | 只有 `ctx.sessions.flush()` 能拿到错误，其余只记录日志 |

### 提示词与模型

| 扩展点                   | 类型     | 触发时机和用途                                                                                         | 失败时                                      | 能力             |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ---------------- |
| `system-prompt/assemble` | 拦截     | 每一步组装系统提示词之前，调用 `next()` 得到组装结果再改写。回复语言规则和沙箱、审批的说明改不掉       | 当它没表态；`failClosed` 时这一轮以错误结束 | `prompt.rewrite` |
| `system-prompt/change`   | 观察     | 提示词段落、变量和工具提供者的注册发生变化                                                             |                                             |                  |
| `llm/stream`             | 流式拦截 | 模型的流式输出，监听器可以改写，写进会话的是改写后的结果。自动审批、标题和压缩等宿主内部的调用不经过它 | 这次调用以错误结束                          | `llm.rewrite`    |
| `llm/adapters-updated`   | 观察     | 模型路由、模型清单或可配置的服务商发生变化                                                             |                                             |                  |

### 文件

| 扩展点            | 类型 | 触发时机和用途                                                       | 失败时                                  |
| ----------------- | ---- | -------------------------------------------------------------------- | --------------------------------------- |
| `fs/write-intent` | 拦截 | 整份写入之前，给出写入的条件。插件的监听器只能收紧，不能放宽先读后改 | 当它没表态；`failClosed` 时这次写入失败 |
| `fs/edit-intent`  | 拦截 | 编辑之前，给出要核对的版本。限制同上                                 | 同上                                    |
| `fs/observed`     | 观察 | 文件工具确定地看到一个文件存在或不存在                               |                                         |

### 工作区、Goal 与任务

| 扩展点                       | 类型 | 触发时机和用途                                               | 失败时                            |
| ---------------------------- | ---- | ------------------------------------------------------------ | --------------------------------- |
| `workspace/session-activity` | 拦截 | 归档会话之前，报告这个会话还有什么在运行，非空时拒绝归档     | 60 秒超时或崩溃时按没有报告处理   |
| `workspace/session-stop`     | 等待 | 归档之后，请各方停下这个会话的工作                           | 30 秒超时，只记录日志，不撤销归档 |
| `goal/changed`               | 观察 | Goal 的一次变更写进会话                                      |                                   |
| `goal/activation-changed`    | 观察 | 宿主是否在为 Goal 安排轮次发生变化                           |                                   |
| `schedule/changed`           | 观察 | 已安排的任务发生变化，没有载荷                               |                                   |
| `compaction/summary-error`   | 拦截 | 压缩的摘要请求失败时，写下改动后返回 `true` 让宿主再请求一次 | 60 秒超时或崩溃时按不重试处理     |

### 审批、提问与其他

| 扩展点                               | 类型 | 触发时机和用途                                                               | 失败时                                                                  | 能力                                                             |
| ------------------------------------ | ---- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `approval/request`                   | 拦截 | 工具调用需要批准时：返回结论作答，或调用 `next()` 交给下一个，最后是审批卡片 | 当它没表态，交给下一个；`failClosed` 时按没有应答方处理，不放行也不转交 | `approval.observe`；答复 `allowed-once` 还需要 `approval.answer` |
| `user-questions/request`             | 拦截 | 向用户提问之前：调用 `next()` 交给后面，最后是提问卡片；不调用就是替用户作答 | 60 秒超时或抛错时不算作答，交给下一个                                   |                                                                  |
| `skills/change`                      | 观察 | Skill 可能发生了变化，没有载荷                                               |                                                                         |                                                                  |
| `commands/change`                    | 观察 | 命令表发生变化，没有载荷                                                     |                                                                         |                                                                  |
| `permission-presets/catalog-changed` | 观察 | 权限预设的目录发生变化。预设表目前是固定的，不会触发                         |                                                                         |                                                                  |

「替我审批」的会话和审批策略为 `never` 的会话不派发 `approval/request`。`next()` 给出拒绝或取消之后，不能再改成 `allowed-once`。

## 按目标查找接口

| 目标                           | 接口                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------- |
| 增加模型可以调用的工具         | [`ctx.tools.register()`](../host.md#给模型提供工具)                               |
| 只对一个会话增加工具或提示词   | 在 [`agent/created`](../host.md#按会话调整-agent) 中注册到 `agent.ctx`            |
| 限制会话可用的工具             | 在 `agent/created` 中调用 `agent.ctx.tools.restrict()`                                    |
| 拒绝工具调用，或者要求用户审批 | [`tools/pre-execute`](../host.md#在工具执行前把关)、`needsApproval`               |
| 在审批之后再做一次检查         | `ctx.tools.guard()`，只能拒绝                                                             |
| 代替用户答复审批               | [`approval/request`](../host.md#代答审批)，需要用户授权                           |
| 修改工具结果                   | `tools/post-execute`                                                                      |
| 向模型补充说明                 | [`ctx.systemPrompt.section()`](../host.md#补充系统提示词)                         |
| 改写组装好的系统提示词         | `system-prompt/assemble`                                                                  |
| 观察或改写模型的流式输出       | [`agent/assistant-stream`](../host.md#观察模型输出和会话事件)、`llm/stream`       |
| 响应会话中发生的事             | [`session/event`](../host.md#观察模型输出和会话事件)                              |
| 在会话中保存状态               | [`appendPluginRecord()` 和 `ctx.sessionProjections`](../host.md#在会话中保存状态) |
| 创建会话并向它发送消息         | `ctx.agents.create()`、`agent.followup()`                                                 |
| 提供身份和工具不同的预设       | [`ctx.agentPresets.register()`](#agent-预设)，需要声明 `presets.register`                 |
| 读取用户的历史会话             | [`ctx.sessionQuery`](#读取历史会话)，需要声明 `sessions.history`                          |
| 以用户的订阅访问 FTShare 数据  | [`ctx.ftshare.accessToken()`](#ftshare-访问令牌)，需要声明 `ftshare.token` 并由用户授权   |
| 读写与文件工具相同路径的文件   | [`ctx.fs`](../host.md#读写文件)                                                   |
| 为一次工具调用申请沙箱提权     | [`sandboxEscalation: true`](../host.md#申请沙箱提权)                              |
| 在沙箱中执行命令               | `ctx.shell`                                                                               |
| 切换对话的权限                 | [`ctx.permissionPresets.set()`](../host.md#切换对话的权限)                        |
| 在工具结果中返回图片           | [`ctx.attachments.saveImages()`](../host.md#在结果中返回图片)                     |
| 在插件内部调用模型             | [`ctx.llm.stream()`](../host.md#调用模型)                                         |
| 接入一个模型服务               | [`ctx.llm.registerRoute()`](../host.md#接入模型服务)                              |
| 保存插件自己的数据和配置       | `ctx.storageDomain`、`ctx.settings`、`ctx.localInstall.dataDir`                           |
| 接收 OAuth 回调或 Webhook      | `ctx.webServer`，需要声明 `web.routes`                                                    |
| 把消息交给主动助理处理         | [`ctx.messageFeeds.register()`](#消息来源)                                                |

## 命名规则

以下标识位于所有插件共同的命名空间中，请为它们加上插件 id 前缀。下表以插件 id `acme-weather` 为例：

| 标识                    | 写法                      | 示例                        | 重名时                                           |
| ----------------------- | ------------------------- | --------------------------- | ------------------------------------------------ |
| 工具名                  | 下划线形式                | `acme_weather_forecast`     | 注册被拒绝；在插件启动时注册的，整个插件加载失败 |
| 系统提示词名称          | `<插件 id>:<名称>`        | `acme-weather:units`        | 同上                                             |
| 后端斜杠命令            | 小写字母开头的一段文字    | `acme-weather-refresh`      | 同上                                             |
| 投影的 `key`            | 驼峰形式                  | `acmeWeatherWatchlist`      | 后注册的定义覆盖先注册的                         |
| 插件记录类型            | `plugin:<插件 id>/<名称>` | `plugin:acme-weather/watch` | 不同插件的数据混在一起                           |
| 服务名、Remote 命名空间 | 驼峰形式                  | `acmeWeather`               | 后注册的失败，前端调用的是先注册的命名空间       |
| 网页路由                | 以插件 id 开头的路径      | `/acme-weather/callback`    | 注册时抛出错误                                   |
| 卡片的语言标识          | 连字符形式                | `acme-weather-card`         | 后注册的这一项被跳过                             |
| 前端斜杠命令            | `/` 加一段文字            | `/acme-weather-refresh`     | 后注册的这一条被跳过，比较时不区分大小写         |
| 功能 id                 | 插件 id                   | `acme-weather`              | 后注册的整个功能被拒绝                           |

命令 id 和标签的 `kind` 由功能 id 生成，不需要另外处理。偏好的键会自动加上 `feature:<功能 id>:` 前缀，无法读写应用和其他功能的偏好。存储、配置和数据目录按插件隔离，不会与其他插件冲突。

网页路由中的 `/`、`/index.html`、`/ws`，以及 `/assets`、`/client` 下的路径属于应用，不能注册；`/api` 下的路由要用 `ctx.connection.fetch.register()` 注册。

## 尚未提供的能力

以下能力目前还没有提供。依赖相应服务的插件会在加载时失败，提示中写明服务名：

- 脚本运行时：Code mode、`run_code`、`ctx.workflowEngine` 和 `ctx.tools.presentAs`。
- 计划模式 `ctx.planMode`，以及由插件提供 MCP 资源。
- 由插件替换内置的提供方：`ctx.skills.registerProvider()`、`ctx.web.registerSearchProvider()`、`ctx.web.registerFetchProvider()` 和 `ctx.subagents.registerProvider()`。
- 伪终端 `ctx.subprocess.spawnTerminal()`。普通子进程可以用 `ctx.subprocess.spawn()`。
- 限时提问 `ctx.userQuestions.askTimed()`。需要限时可以给 `ask()` 传入 `signal`。
- 读取当前用户的身份。
- 按插件记录类型渲染对话节点、按工具名渲染工具卡片的前端挂载点。

以下能力不提供：替换 Agent 的驱动（`ctx.agents.setFactory()`、`ctx.agentLoop`），以及修改其他插件的配置或开关。需要自己编写 Agent 循环时，可以组合 `ctx.agents.create()`、`ctx.llm.stream()` 和 `ctx.tools.execute()`。
