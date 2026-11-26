# 插件移植指南：0.12 写法 → SDK 2.x

写给把 0.12 宿主的插件迁到 SDK 2.x（Rust 宿主的 TS 插件进程 + React 界面）的作者。目标是「写法相似」：插件后端仍是 `apply(ctx, config)` 或继承服务类，`ctx.on`、`ctx.effect`、`inject` 照旧，服务名、扩展点名与参数形状沿用 0.12；跨进程差异集中在三类：同步读取改为异步、活对象改为句柄、0.12 内部类型改为 SDK 类型（见 [architecture.md](architecture.md#契约与权限约束)）。SDK 2.x 的完整契约见 [plugin-contract.md](plugin-contract.md)。

> `@ftai/plugin-sdk` 与 `@ftai/plugin-host-api` 2.x 已发布至 npm `latest`（`next` 停在旧版），安装时写明 `@2`。`ftai-migrate-plugin` 仅做确定的宿主侧迁移与能力声明探测；若原插件带有 Vue 界面一半，请按 [plugin-react-porting.md](plugin-react-porting.md) 重写为 React 并将 `ftai.client.external` 改为 `@ftai/client-react` / `@ftai/client-app`。

## 步骤

1. **升级依赖**：`pnpm add -D @ftai/plugin-sdk@2`，下一步的 codemod 随它装上。插件后端只从 `cordis` 与 `@ftai/plugin-sdk/host` 引入宿主接口，两者都只在 `devDependencies`（`cordis` 由 codemod 加上，版本取 SDK 的 `peerDependencies`）：插件运行时把对它们的引用解析到应用自带的那一份。原 `ftai-plugin-typert` 生成产物依赖的 `zod` 如插件自身不用则移除（`pnpm remove zod`）。
2. **跑 codemod**：在插件包目录运行 `npx ftai-migrate-plugin`。它按下方对照表做确定的改写，并运行 `detectCapabilities()` 扫描源码生成 `ftai.capabilities` 声明草稿（作者须逐项核对）：
   - 插件后端：`@deepseek-ai/cordis` 换成 `cordis`；有 SDK 对应的 0.12 导出移到 `@ftai/plugin-sdk/host`，名字不同的连引用一起改（0.12 的 `AgentHandle` 改成 `OwnedAgent`）；`declare module` 目标随之换掉；只为类型扩充的 `import type {} from '@deepseek-ai/dsh-…'` 删掉或换为 `@ftai/plugin-sdk/host`；
   - 同步读取改为异步：`ctx.sessionProjections.stateOf()`、`appendPluginRecord()`、`ctx.agents.list()`、`roots()`、`isOwnedBy()`、`ctx.agentDefaultModel.currentSelection()`，以及 agent 句柄上的 `send`、`steer`、`followup`、`inject`、`cancel`、`status`、`options` 与 `inbox.*` 加 `await`，所在函数改为 `async`；
   - 品牌类型包装去掉：`SessionId(id)`、`MessageId(id)`、`ToolCallId(id)` 直接写 `id`；
   - 提示词段与运行环境段按 0.12 默认值补齐：`ctx.systemPrompt.section({…})` 补 `interpolate: true`，`context({…})` 补 `interpolate: true` 与 `required: false`；
   - 插件前端：删掉 `ctx.effect(() => ctx.remote.$mount(remote))` 及对应 `./remote` import；
   - `package.json`：写入 `ftai.host`、`ftai.contract`（当前 SDK `^` 范围）与 `ftai.capabilities` 草稿；移除 `dsh.bundle`、`./typert`、`cordis.patch.yml` 与 `peerDependencies` 中的 `@deepseek-ai/*`；构建脚本中的 `ftai-plugin-typert` 换成 `ftai-plugin-remote`。若带有 Vue 界面一半，codemod 保留旧 `external` 并提示手工迁至 React。

   形状有变、不再提供、宿主尚未提供的地方不改写，在所在行上方插 `// TODO(ftai-sdk-2): …`；跑两遍结果不变。codemod 仅改 `src/` 下的 TS 源码；手写 JS 插件需按对照表手工补 `await` 与 import。
3. **处理 TODO**：搜索 `TODO(ftai-sdk-2)` 按提示修改并删除注释，重点检查四类：
   - 未自动加 `await` 的回调、同步 getter/构造函数、`render`、投影 `init`/`apply` 与可选链；
   - 被改为 `async` 的具名函数在同文件或跨文件的调用处需补 `await`；
   - `session/event` 监听者加了 `await` 后同一会话事件可能交错，须自行串行化「读-核对-写」；
   - 依赖「宿主尚未提供」服务的插件加载时会直接报错，应从 `inject` 与调用处移除该服务依赖；移除不再使用的 `@deepseek-ai/*` 依赖。
4. **构建**：`pnpm build`。宿主 `tsc` 之后由 `ftai-plugin-remote` 读取入口导出的 Remote 服务类生成 `lib/remote.*` 与参数校验 schema；工具定义的 `output`（`schema` 与 `render`）必填。
5. **插件前端（React）**：使用 `ctx.inject(['remote.<命名空间>'], …)` 等待命名空间就绪，不再 `$mount`；将组件迁至 React 18.3.1 并配置 `ftai.client`（`entry: "./lib/client.js"`，`external: ["@ftai/client-react", "@ftai/client-app"]`，详见 [plugin-react-porting.md](plugin-react-porting.md)）。remote 错误码统一在两半共用的 `src/types.ts` 中扩充 `@ftai/plugin-sdk/host` 的 `RemoteErrorDetailsMap`：

   ```ts
   // src/types.ts（两半共用）
   export interface WeatherErrorDetails { 'weather/unavailable': {} }
   declare module '@ftai/plugin-sdk/host' {
     interface RemoteErrorDetailsMap extends WeatherErrorDetails {}
   }
   ```

6. **单测**：单测用上游 `cordis` 的 `Context` 启插件，依赖的宿主服务以继承 `Service` 的替身注册；涉及 `appendPluginRecord()` 时调用 `@ftai/plugin-sdk/host` 的 `installRuntime()` 注入替身。
7. **发布**：`pnpm publish` 发至 npm 官方源（`devDependencies` 中的 SDK 与 `cordis` 不会安装到用户端）。安装门禁校验来源、契约版本、`ftai.capabilities` 与 `ftai.client.external`；新版本默认有 24 小时冷却，急测时安装精确版本 `包名@版本`。
8. **本地验证**：发布前可用本机 npm 源（如 verdaccio）配合 `FTAI_PLUGIN_REGISTRY=<本机源地址>` 启动桌面端，在能力中心「插件」Tab 完整验证安装、升级、停用、启用与卸载；安装与换代均经宿主启动图（[architecture.md](architecture.md#前端接入与界面插件启动图)）即时生效，不刷新窗口。

## 前后对照

### 0.12 模板生成的插件（宿主侧与清单）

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

`package.json` 关键变化（客户端完成 React 迁移后的终态）：

```diff
   "exports": {
-    "./typert": { "types": "./lib/typert.host.d.ts", "default": "./lib/typert.host.js" },
-    "./remote": { "types": "./lib/typert.remote-client.d.ts", "default": "./lib/typert.remote-client.js" },
+    "./remote": { "types": "./lib/remote.d.ts", "default": "./lib/remote.js" },
-    "./client": "./lib/client.js",
-    "./cordis.patch.yml": "./cordis.patch.yml",
   },
-  "files": ["lib", "lib/typert.host.js", "lib/typert.host.d.ts", "lib/typert.remote-client.js", "lib/typert.remote-client.d.ts", "cordis.patch.yml"],
+  "files": ["lib"],
-  "dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "client": { "platform": "web", "external": ["@ftai/client-vue"], "inject": ["@ftai/client-app"] } },
-  "ftai": { "contract": "^1.0.0" },
+  "ftai": { "contract": "^2.5.0", "host": "./lib/index.js", "client": { "entry": "./lib/client.js", "external": ["@ftai/client-react", "@ftai/client-app"] } },
-    "build": "tsc -p tsconfig.json && ftai-plugin-typert && vue-tsc -p tsconfig.client.json && vite build"
+    "build": "tsc -p tsconfig.json && ftai-plugin-remote && tsc -p tsconfig.client.json --noEmit && vite build"
-  "dependencies": { "zod": "^4.4.3" },
-  "peerDependencies": { "@deepseek-ai/cordis": "…", "@deepseek-ai/dsh-tools": "…", "@deepseek-ai/dsh-typert-protocol": "…" },
   "devDependencies": {
-    "@deepseek-ai/dsh-tools": "0.2.1-alpha.2",
-    "@ftai/plugin-sdk": "^1.0.0",
+    "@ftai/plugin-sdk": "^2.5.0",
+    "cordis": "4.0.0-rc.12",
   }
```

原 `cordis.patch.yml` 删掉；若仅含 `insert`，改写为 `ftai.plugins`：

```json
"ftai": { "host": "./lib/index.js", "plugins": [{ "entry": "./lib/search.js", "config": { "limit": 10 } }] }
```

### 驱动 Agent 差异速查

| 接口 | 0.12 | SDK 2.x |
|---|---|---|
| `agent.send`、`steer`、`followup`、`inject`、`cancel` | 返回 void | 返回 Promise，错误交回调用方 |
| `agent.status`、`agent.options`、`inbox.nextTurn`、`inbox.nextStep` | 同步属性 | 读属性得到 Promise |
| `inbox.append`、`prepend`、`clear`、`remove`、`replace`、`splice` | 同步 | Promise |
| `ctx.agents.list`、`roots`、`isOwnedBy` | 同步 | Promise |
| `ctx.agents.get` | 同步，全部活着的 agent | 同步，只认本进程见过的 agent；要全量用 `list` |
| `ctx.agents.create`、`resume` 的结果 | `AgentHandle`（`{ agent, dispose }`） | `OwnedAgent`（同形）；SDK 的 `AgentHandle` 指 agent 句柄 |
| `create` 的 `meta`、`seed`、`inheritedEventCount` | 全收 | `meta` 只收 `cwd` 与 `agentPreset`（2.4.0 起），其余报错 |
| `agent.cancel` 的原因 | 含 `disposed` | 只收 `user`、`parent`、`hook` |
| `agent/pre-step` 的结论 | 有 `startsRequestSeries` | 没有，宿主自己判断 |
| `agent/request` 的结论 | `LlmCallConfig` 全部字段 | 只认 `provider`、`model`、`reasoningEffort`、`maxTokens` |
| `agent/request-error` 的监听者 | 接手恢复，可跳过内置重试 | 只能增加重试，不能取消内置重试 |
| `agent/assistant-stream` 的帧 | `start`、`chunk`、`end` | 同形，`chunk` 帧另带 `turn`、`step` |
| `ctx.agents.setFactory`、`register`、`enter`、`announce`、`ctx.agentLoop` | 替换 Agent 驱动 | 不提供；自写回路用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute` |

`setup` 在 agent 发布之前跑，往 `agentCtx` 上注册；`agent.ctx.on(...)` 只收到该 agent 的事件，随 `agent/disposed` 撤销。

## 对照表

0.12 的核心接口、现有插件用到的扩展点与函数在 SDK 2.x 里的对应。表由 `@ftai/plugin-host-api/porting` 生成（`node scripts/build/plugin-contract-doc.mjs`），`tests/porting-table.test.ts` 核对它覆盖 0.12 宿主的 255 项核心接口与现有插件的全部用法、且所有 SDK 对应真实存在。

0.12 基线为 dsh 0.2.1-alpha.2，同时覆盖 dsh 0.1.0-rc.7 到 0.2.2-rc.1 的版本差异：

- **同名同形**：换 import 即可，codemod 自动改。
- **形状有变**：照「改法」修改，codemod 插 TODO（同步改异步、类型改名与品牌类型解包自动完成）。
- **不再提供**：照「替代」修改。
- **宿主尚未提供**：依赖该服务的插件加载时直接失败并报明状态。

<!-- BEGIN GENERATED porting-table (scripts/build/plugin-contract-doc.mjs) -->

| 0.12 写法 | 状态 | SDK 2.0 | 改法、替代或由谁提供 |
|---|---|---|---|
| `ctx.tools` | 形状有变 | `ctx.tools` | `ctx.tools.register(defineTool({...}))` 照旧；`get`、`schemas`、`executionMode` 跨进程后返回 Promise，`get` 只给 schema、不含执行体；工具定义的差别见 `ToolDefinition` 一行；`presentAs` 尚未提供（脚本运行时）。dsh 0.2.2-rc.1 起服务改名 `ToolsService`，另有 `resolve`、`definitions`、`executable`、`setExecutor`、`checkGuards`，这里不提供 |
| `ctx.tools.register` | 同名同形 | `ctx.tools` | 收 `defineTool` 的结果，或直接写 JSON Schema 的定义（`parameters` 根上 `type: 'object'`，schema 来自外面时用，同 0.12）。重名时插件加载失败。dsh 0.2.2-rc.1 起的第二个参数 `{ when }`（按会话决定工具出不出现）不支持，传了就抛错；要按 agent 收起，在 `agent/created` 里调用 `agent.ctx.tools.restrict(filter)` |
| `ctx.tools.restrict` | 形状有变 |  | 只能按 agent 收起：在 `agent/created` 里调用 `agent.ctx.tools.restrict(filter)`，随 agent 结束撤销 |
| `ctx.tools.guard` | 形状有变 | `ctx.tools` | 排在全部 `tools/pre-execute` 与审批之后、工具体之前，只能拒绝。可以是异步的；抛错、超时（60 秒）或插件进程不在时当它没表态（0.12 按拒绝）；要按拒绝写 `ctx.tools.guard(guard, { failClosed: true })`，这时进程重启、重新激活之前调用不派发 |
| `ctx.tools.get` | 形状有变 | `ctx.tools` | 返回 Promise，加 `await`；只有 `name`、`description`、`parameters`，不含执行体与回调，也没有 `timeoutMs`（宿主按工具声明的时限自己管超时，不用再包一层）。每次是新对象，不能用 `===` 比较。dsh 0.2.2-rc.1 起的第三个参数 `toolSet` 不支持，传了不生效 |
| `ctx.tools.schemas` | 形状有变 | `ctx.tools` | 返回 Promise，加 `await`；不给 `scope` 时是全局注册的，不给 `deferLoading`。dsh 0.2.2-rc.1 起的第二个参数 `toolSet` 不支持，传了不生效 |
| `ctx.tools.executionMode` | 形状有变 | `ctx.tools` | 返回 Promise，加 `await`；判定函数超时（5 秒）、抛错或不是 `true` 都是 `exclusive` |
| `ctx.tools.execute` | 形状有变 | `ctx.tools` | 走模型发起时的同一条路（`tools/pre-execute`、审批、`guard`、沙箱、`tools/execute`、`tools/post-execute`），同 0.12 不写 tool/call 与 tool/result。`agent` 必填；要审批的调用只能在进行中的一轮里；核心工具的结果没有 `value`；没有这个 agent 或会话已归档时 Promise 拒绝。dsh 0.2.2-rc.1 起改成一次执行一批（`execute({ calls, signal, agent })`，结果是 `{ results, additionalContexts, concluded }`）；这里照 0.12 一次执行一个调用，逐个调用后自己拼结果 |
| `ctx.tools.presentAs` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `tools/pre-execute` | 形状有变 | `tools/pre-execute` | `exec` 是工具调用的句柄（同一次调用总是同一个对象），`exec.arguments` 照 0.12 是解析后的 JSON；结论的四种 `kind` 写法照旧。`allow` 同 0.12 跳过工具本身要求的审批：不出卡，记为这个插件代答；但越不过用户的设置，审批策略 never 时照样拒绝、「替我审批」时照样交审查者，命令规则里要询问的命令与危险命令照样问。`ask` 可以带 `displayReason`（`{ en, zh }`，只给界面、不落盘，没有 `en` 时不用）。抛错、超时或插件进程不在时当它没表态（0.12 按拒绝）；注册时写 `{ failClosed: true }` 的按拒绝，进程重启、重新激活之前调用不派发 |
| `tools/post-execute` | 形状有变 | `tools/post-execute` | 写法照旧。换 `value` 只对 TS 插件的工具有效，核心工具没有 `value`；`additionalContexts` 的来源同 `deferContext`。不调用 `next` 时宿主补跑下游，下游拦下则拦下。超时（60 秒）、抛错或插件进程不在时当它没表态，结果照下游的；要拦住内容的监听者写 `{ failClosed: true }`，这时结果换成固定的失败文本，不回退到原文；这一轮已取消时不再等，换成取消的结果 |
| `tools/execute` | 形状有变 | `tools/execute` | 写法照旧：`next()` 可以再调用一次重试（前一次结束之后），可以换 `exec.signal`（只在监听者运行期间），改不了参数与调用身份。不设超时；监听者失败时当它没表态：没调用过 `next()` 就照常执行工具，拿到过结果就用它，调用了还没拿到（插件进程不在时工具随之停下）与声明了 `failClosed` 的这次调用按失败收。核心工具体经宿主被丢掉，不是收到 signal；核心工具的结果没有 `value`，自己写成功结果时给 `content` |
| `tools/result` | 形状有变 | `tools/result` | 工具结果定下时通知（按模型给的顺序，紧接着记成 tool/result），不等答复；核心工具的结果没有 `value` |
| `tools/change` | 同名同形 | `tools/change` | 工具注册或收起变了时通知，不按 agent 过滤；通知另起任务发出，要读最新的工具重新调用 `await ctx.tools.schemas()` |
| `tools/ptc-dispatch-log` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `ctx.llm` | 形状有变 | `ctx.llm` | 接口同名，形状变化见各自一行：同步读取变成 Promise；同步查询（重试策略、图片定价）注册时以数据给出；适配器只有流式实现；路由的 key 与请求头不经过任何接口 |
| `ctx.llm.registerAdapter` | 形状有变 | `ctx.llm` | 两种写法。协议层由宿主负责：`ctx.llm.registerRoute(route, credentials)`，每次请求经回调向插件取地址与凭据。插件自己发 HTTP：`ctx.llm.registerAdapter(routes, { stream(options) })`，逐块给出 v4 的 `StreamChunk`，宿主核对形状，插件崩溃或超时（300 秒没有产出）时这次请求以 `error` 的 `finish` 结束。第一个参数是路由清单（`RouteDeclaration`），不是 provider 名；`providerInfo`、`listModels`、`resolveModel`、`providerRetryPolicy`、`imageRequestPricing` 不再是方法，写进清单。`handle.replace` 返回 Promise，校验错误（0.12 同步抛出）从 `handle.ready` 与它的 Promise 报 |
| `ctx.llm.stream` | 形状有变 | `ctx.llm` | `tools`、`temperature`、`stop`、`purpose` 同 0.12；没有 `toolHistory`（路由都按完整声明发）。Responses 协议没有 `stop` 字段，宿主在流里截断并断开上游，上游已生成的 token 照算。模型不收图时图片换成占位文本、请求照发，同 0.12；不重试，失败是最后一个 `finish` 块；`finish` 带 `replayState`，经 `BlockAssembler.message()` 放回下一次请求 |
| `ctx.llm.resolveModelInfo` | 形状有变 | `ctx.llm` | 没有这个 provider 报 `NO_ADAPTER`，没有这个模型报 `UNKNOWN_MODEL`（`LlmError`）；`reasoning.efforts` 的 `name` 就是档位 id（宿主不写自然语言名字，由界面翻译）；`description` 只有路由声明了才有；`systemPromptUpdate`、`toolUpdate` 总是没有 |
| `ctx.llm.listProviders` | 形状有变 | `ctx.llm` | 返回 Promise，加 `await`。后台服务刚启动、账号的模型清单还在第一次加载时先等它，最多 10 秒，外部应用一拉起就列也拿得到完整的目录 |
| `ctx.llm.listModels` | 同名同形 | `ctx.llm` | 藏起来的模型不列；每一项还带 `resolveModelInfo` 的字段；路由还没有、第一次加载还没完时先等，同 `listProviders` |
| `ctx.llm.registerConfigurableProviders` | 形状有变 | `ctx.llm` | 空列表同步报 `INVALID_DIRECTORY`；其余校验错误（`DUPLICATE_DIRECTORY`）要跨进程：从 `handle.ready` 报；`handle.replace` 返回 Promise。目录里只有插件声明的，核心的第三方提供方不在里面 |
| `ctx.llm.listConfigurableProviders` | 形状有变 | `ctx.llm` | 返回 Promise，加 `await`；只有插件声明的条目 |
| `ctx.llm.registerModelDiscovery` | 同名同形 | `ctx.llm` | 重复注册的 `DUPLICATE_DISCOVERY` 只进日志（0.12 同步抛出） |
| `ctx.llm.discoverModels` | 同名同形 | `ctx.llm` | 发现实现出错时报 `DISCOVERY_FAILED`，60 秒没有结果报 `TIMEOUT` |
| `ctx.llm.remoteDiscoverModels` | 形状有变 | `ctx.llm` | 宿主协议上没有 `llm` 命名空间：界面要用时由插件自己的 `@Remote` 方法转一道；失败报 `RemoteError`（`llm/model-discovery-rejected`） |
| `ctx.llm.providerRetryPolicy` | 形状有变 | `ctx.llm` | 返回 Promise，加 `await`。路由在注册时以数据给出（`retryPolicy`），内置重试照它执行；只有 `normal` 一种：`always` 写不进核对过的会话写法，注册时拒绝 |
| `ctx.llm.imageRequestPricing` | 形状有变 | `ctx.llm` | 返回 Promise，加 `await`；结果是路由注册时声明的数据（`modelOptions[id].imagePricing`：`baseTokens`、`pixelsPerToken`、`maxTokens`），没有 `priceImages` 函数，上下文计量按它算 |
| `ctx.llm.fileRequestText` | 形状有变 | `ctx.llm` | 返回 Promise，加 `await` |
| `ctx.llm.resolveCallConfig` | 同名同形 | `ctx.llm` | 与 `stream` 共用同一份规则；0.12 的 `adapter` 自定义的解析不再有 |
| `ctx.llm.prepareCall` | 同名同形 | `ctx.llm` | `configure` 照旧在插件进程里同步调用。句柄在宿主里是 id，凭据只在派发时向注册方取，注册方断开时这次调用按缺凭据结束。没派发的句柄最多留 256 个，超出时最早的失效（`INVALID_PREPARED_CALL`） |
| `ctx.llm.typertRemote` | 不再提供 |  | 0.12 内部的网关绑定，插件用不到；调用模型用 `ctx.llm.stream` |
| `llm/stream` | 形状有变 | `llm/stream` | 同 0.12 写：`(options, next) => AsyncIterable<StreamChunk>`，写进会话的是改写后的结果。作用于 Agent 回路（含子 agent）与插件的 `ctx.llm.stream`，Guardian、标题、压缩不经过它。`next()` 每次调用发起一次下游请求，都从后面的第一个监听者开始（0.12 第二次调用会跳过后面的监听者）；`options` 冻结，改不了请求。监听者抛错、形状不对、60 秒没有产出也没有在等下游、或进程不在时，这次请求以 `error` 的 `finish` 结束 |
| `llm/adapters-updated` | 同名同形 | `llm/adapters-updated` | 模型清单变化也发；一批变化可能合成一次 |
| `ctx.agents` | 形状有变 | `ctx.agents` | `create`、`resume`、`get`、`list`、`roots`、`isOwnedBy` 与发起者四个方法都有，见各自一行；`setFactory`、`register`、`enter`、`announce` 不提供。`agent` 是跨进程的句柄（同一个 id 总是同一个对象），读状态与发消息都异步，codemod 对直接写的调用、经一层别名或解构的调用自动加 `await`；把 `ctx.agents` 传走或存进字段的地方认不出来，在那里写明「此处未加 await」。dsh 0.2.2-rc.1 起的 `turnBoundaryOf(session)` 不提供：用 `await ctx.sessionProjections.stateOf(session, 'turnBoundary')` |
| `ctx.agents.create` | 形状有变 | `ctx.agents` | 结果是 `OwnedAgent`（0.12 的 `AgentHandle`，同形 `{ agent, dispose }`）；`meta` 只收 `cwd` 与 `agentPreset`（setup 里 `ctx.agentPresets.mount(agent.ctx, id)` 也行），`seed`、`inheritedEventCount` 报错；已有的会话 id 报 `agent/session-exists`；没给模型时用新对话的默认模型；插件建的是普通会话，权限是新会话的默认（`workspace-write`）；要审批的动作没有界面应答时立即 `unavailable`（拒绝）：外部应用用 `ftai app --preset` 指定预设，或插件监听 `approval/request` 代答、用 `ctx.permissionPresets.set` 切预设（切到完全访问要用户先在设置里允许） |
| `ctx.agents.resume` | 形状有变 | `ctx.agents` | 结果是 `OwnedAgent`；不存在的会话 id 报 `agent/session-not-found`；可以接手用户正开着的会话，`dispose()` 会停下这个会话在跑的一轮，插件自己判断要不要调用。对已在内存的 agent 不拒绝（0.12 拒绝）：续失败时这次 `setup` 的注册不撤销，随 agent 卸下一起撤 |
| `ctx.agents.get` | 形状有变 | `ctx.agents` | 同步，只认本进程见过的 agent（要全部活着的用 `await ctx.agents.list()`）；参数是会话 id 字符串，`SessionId(...)` 包装由 codemod 去掉 |
| `ctx.agents.list` | 形状有变 | `ctx.agents` | 返回 Promise，加 `await`：宿主内存里全部的 agent，按建立的先后 |
| `ctx.agents.roots` | 形状有变 | `ctx.agents` | 返回 Promise，加 `await`：没有持有者的 agent |
| `ctx.agents.isOwnedBy` | 形状有变 | `ctx.agents` | 返回 Promise，加 `await`：`owner` 是不是这个 agent 的直接持有者 |
| `ctx.agents.currentInitiator` | 同名同形 | `ctx.agents` | 用 `AsyncLocalStorage` 实现，只在插件进程内有效：工具执行与带 agent 的扩展点监听者里是那个 agent，`session/event` 里是这个会话的 agent |
| `ctx.agents.requireInitiator` | 同名同形 | `ctx.agents` | 同 `currentInitiator`，没有发起者时抛错 |
| `ctx.agents.withInitiator` | 同名同形 | `ctx.agents` |  |
| `ctx.agents.withoutInitiator` | 同名同形 | `ctx.agents` |  |
| `ctx.agents.setFactory` | 不再提供 |  | TS 不能替换 Agent 驱动：建 agent 用 `ctx.agents.create`；要自写回路，用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute` |
| `ctx.agents.register` | 不再提供 |  | TS 不能替换 Agent 驱动：建 agent 用 `ctx.agents.create`；要自写回路，用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute` |
| `ctx.agents.enter` | 不再提供 |  | TS 不能替换 Agent 驱动：建 agent 用 `ctx.agents.create`；要自写回路，用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute` |
| `ctx.agents.announce` | 不再提供 |  | TS 不能替换 Agent 驱动：建 agent 用 `ctx.agents.create`；要自写回路，用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute` |
| `ctx.agentLoop` | 不再提供 |  | TS 不能替换 Agent 驱动：建 agent 用 `ctx.agents.create`；要自写回路，用 `ctx.agents.create`、`ctx.llm.stream` 与 `ctx.tools.execute` |
| `ctx.configuredAgentIdentities` | 不再提供 |  | 不提供：声明式的 agent 列表是 0.12 改 `agent-loop` 这一行的配置，FtAi 不允许覆盖其他插件。要在启动时建或续 agent，在插件的 `apply` 里调 `ctx.agents.create`、`resume`，失败自己处理 |
| `agent-loop/config-start-failed` | 不再提供 |  | 不提供：声明式的 agent 列表是 0.12 改 `agent-loop` 这一行的配置，FtAi 不允许覆盖其他插件。要在启动时建或续 agent，在插件的 `apply` 里调 `ctx.agents.create`、`resume`，失败自己处理 |
| `ctx.agentDefaultModel` | 形状有变 | `ctx.agentDefaultModel` | 只有 `currentSelection` 与 `saveSelection`，都是异步的；对第三方插件开放，`saveSelection` 能改掉用户新对话的默认模型 |
| `ctx.agentDefaultModel.currentSelection` | 形状有变 | `ctx.agentDefaultModel` | 返回 Promise，加 `await`；没有默认模型时为 null |
| `ctx.agentDefaultModel.saveSelection` | 同名同形 | `ctx.agentDefaultModel` |  |
| `@deepseek-ai/dsh-agent#Agent` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | agent 的句柄（SDK 的 `AgentHandle`）：读状态、发消息与改收件箱都异步，codemod 自动加 `await`；其余见 `Agent.*` 各行 |
| `@deepseek-ai/dsh-agent#Agent.id` | 同名同形 | `@ftai/plugin-sdk/host#Agent` | 会话 id 字符串，不是品牌类型 |
| `@deepseek-ai/dsh-agent#Agent.options` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 读属性得到 Promise，加 `await`：这个 agent 此刻的请求配置 |
| `@deepseek-ai/dsh-agent#Agent.status` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 读属性得到 Promise，加 `await` |
| `@deepseek-ai/dsh-agent#Agent.session` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 会话的句柄：`id`、`header.cwd` 同步可读，其余读法见 `Session.*` 各行 |
| `@deepseek-ai/dsh-agent#Agent.inbox` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 读与改都异步，见 `Inbox.*` 各行 |
| `@deepseek-ai/dsh-agent#Agent.ctx` | 同名同形 | `@ftai/plugin-sdk/host#Agent` | 真的 `Context`：`agent.ctx.on(...)` 只收到这个 agent 的事件，`effect`、`tools`、`systemPrompt`、`agents` 都可用，随 agent 从宿主内存卸下（`agent/disposed`）撤销 |
| `@deepseek-ai/dsh-agent#Agent.cancel` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 返回 Promise，加 `await`；原因只收 `user`、`parent`、`hook`，0.12 的 `disposed` 不再有 |
| `@deepseek-ai/dsh-agent#Agent.whenIdle` | 同名同形 | `@ftai/plugin-sdk/host#Agent` |  |
| `@deepseek-ai/dsh-agent#Agent.runMaintenance` | 同名同形 | `@ftai/plugin-sdk/host#Agent` | 任务在插件进程里跑，占住空闲的 agent；不空闲时报错，`signal` 随 `agent.cancel` 触发 |
| `@deepseek-ai/dsh-agent#Agent.send` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 返回 Promise，加 `await`：要跨进程，错误交回调用方；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Agent.followup` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 返回 Promise，加 `await`：要跨进程，错误交回调用方；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Agent.steer` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 返回 Promise，加 `await`：要跨进程，错误交回调用方；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Agent.inject` | 形状有变 | `@ftai/plugin-sdk/host#Agent` | 返回 Promise，加 `await`：要跨进程，错误交回调用方；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Inbox` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 读与改都要跨进程，都是异步的，codemod 自动加 `await` |
| `@deepseek-ai/dsh-agent#Inbox.nextTurn` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 读属性得到 Promise，加 `await` |
| `@deepseek-ai/dsh-agent#Inbox.nextStep` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 读属性得到 Promise，加 `await` |
| `@deepseek-ai/dsh-agent#Inbox.clear` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 返回 Promise，加 `await`；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Inbox.append` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 返回 Promise，加 `await`；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Inbox.prepend` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 返回 Promise，加 `await`；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Inbox.replace` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 返回 Promise，加 `await`；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Inbox.remove` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 返回 Promise，加 `await`；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#Inbox.splice` | 形状有变 | `@ftai/plugin-sdk/host#Inbox` | 返回 Promise，加 `await`；子 agent 的会话一律拒绝 |
| `@deepseek-ai/dsh-agent#AgentHandle` | 形状有变 | `@ftai/plugin-sdk/host#OwnedAgent` | 改名 `OwnedAgent`，同形 `{ agent, dispose }`，codemod 连引用一起改；SDK 的 `AgentHandle` 已经指 agent 句柄（0.12 的 `Agent`） |
| `@deepseek-ai/dsh-agent#CreateAgentOptions` | 形状有变 | `@ftai/plugin-sdk/host#CreateAgentOptions` | `meta` 只收 `cwd`，没有 `seed`、`inheritedEventCount` |
| `@deepseek-ai/dsh-agent#ResumeAgentOptions` | 同名同形 | `@ftai/plugin-sdk/host#ResumeAgentOptions` |  |
| `@deepseek-ai/dsh-agent#AgentSetup` | 同名同形 | `@ftai/plugin-sdk/host#AgentSetup` | agent 发布之前往它的上下文里注册，只做组合，不驱动它 |
| `@deepseek-ai/dsh-agent#AgentOptions` | 形状有变 | `@ftai/plugin-sdk/host#AgentOptions` | 只有 `provider`、`model`、`reasoningEffort`、`maxTokens` |
| `@deepseek-ai/dsh-agent#AgentStatus` | 同名同形 | `@ftai/plugin-sdk/host#AgentStatus` |  |
| `@deepseek-ai/dsh-agent#InboxTarget` | 同名同形 | `@ftai/plugin-sdk/host#InboxTarget` |  |
| `@deepseek-ai/dsh-agent#CancelOptions` | 同名同形 | `@ftai/plugin-sdk/host#CancelOptions` |  |
| `@deepseek-ai/dsh-agent#PreStepDecision` | 形状有变 | `@ftai/plugin-sdk/host#PreStepDecision` | 没有 `startsRequestSeries`：只影响提示缓存的分段，宿主自己判断 |
| `@deepseek-ai/dsh-agent#RequestErrorAction` | 形状有变 | `@ftai/plugin-sdk/host#RequestErrorAction` | 只有 `{ kind: 'retry' }`，不含 undefined：监听者的返回类型写成 `RequestErrorAction \| undefined` |
| `@deepseek-ai/dsh-agent#AssistantStreamFrame` | 形状有变 | `@ftai/plugin-sdk/host#StreamFrame` | 改名 `StreamFrame`，codemod 连引用一起改；同样是 `start`、`chunk`、`end` 三种帧，`chunk` 帧另带 `turn`、`step` |
| `@deepseek-ai/dsh-session/types#AgentCancelCause` | 形状有变 | `@ftai/plugin-sdk/host#AgentCancelCause` | 只有 `user`、`parent`、`hook` |
| `@deepseek-ai/dsh-llm#UserMessage` | 同名同形 | `@ftai/plugin-sdk/host#UserMessage` |  |
| `@deepseek-ai/dsh-llm#createUserMessage` | 同名同形 | `@ftai/plugin-sdk/host#createUserMessage` | 同 0.12：分配 id 并冻结，`source.kind` 写消息的来源 |
| `@deepseek-ai/dsh-llm#LlmCallConfig` | 同名同形 | `@ftai/plugin-sdk/host#LlmCallConfig` | 作为 `agent/request` 的结论时只认 `provider`、`model`、`reasoningEffort`、`maxTokens` |
| `@deepseek-ai/dsh-llm#LlmCallControls` | 同名同形 | `@ftai/plugin-sdk/host#LlmCallControls` |  |
| `@deepseek-ai/dsh-llm#ConfigureCall` | 同名同形 | `@ftai/plugin-sdk/host#ConfigureCall` |  |
| `@deepseek-ai/dsh-llm#callConfigEquals` | 同名同形 | `@ftai/plugin-sdk/host#callConfigEquals` |  |
| `@deepseek-ai/dsh-llm#isAgentLoopRequest` | 同名同形 | `@ftai/plugin-sdk/host#isAgentLoopRequest` | 宿主在 `options.agentLoop` 上标明 |
| `@deepseek-ai/dsh-llm#markAgentLoopRequest` | 不再提供 |  | Agent 回路由宿主驱动，请求由宿主标明；插件用 `isAgentLoopRequest` 读 |
| `@deepseek-ai/dsh-llm#LlmAdapter` | 形状有变 | `@ftai/plugin-sdk/host#LlmAdapter` | 接口，不是要继承的类：只有 `stream(options)`，路由清单与重试策略、图片定价在 `registerAdapter` 时以数据给出，见 `ctx.llm.registerAdapter` 一行 |
| `@deepseek-ai/dsh-llm#AdapterRegistrationHandle` | 形状有变 | `@ftai/plugin-sdk/host#AdapterRegistrationHandle` | `replace` 收路由清单、返回 Promise；校验错误从 `ready` 与它的 Promise 报 |
| `@deepseek-ai/dsh-llm#DirectoryRegistrationHandle` | 形状有变 | `@ftai/plugin-sdk/host#DirectoryRegistrationHandle` | `replace` 返回 Promise；校验错误从 `ready` 与它的 Promise 报 |
| `@deepseek-ai/dsh-llm#PreparedLlmCall` | 同名同形 | `@ftai/plugin-sdk/host#PreparedLlmCall` |  |
| `@deepseek-ai/dsh-llm#ReplayEnvelope` | 同名同形 | `@ftai/plugin-sdk/host#ReplayEnvelope` |  |
| `@deepseek-ai/dsh-llm#LlmProviderInfo` | 同名同形 | `@ftai/plugin-sdk/host#LlmProviderInfo` |  |
| `@deepseek-ai/dsh-llm#LlmConfigurableProvider` | 同名同形 | `@ftai/plugin-sdk/host#LlmConfigurableProvider` |  |
| `@deepseek-ai/dsh-llm#LlmModelDiscoveryRequest` | 同名同形 | `@ftai/plugin-sdk/host#LlmModelDiscoveryRequest` |  |
| `@deepseek-ai/dsh-llm#LlmDiscoveredModel` | 同名同形 | `@ftai/plugin-sdk/host#LlmDiscoveredModel` |  |
| `@deepseek-ai/dsh-llm#RetryPolicyConfig` | 形状有变 | `@ftai/plugin-sdk/host#RetryPolicyConfig` | 只有 `normal`：`always` 写不进核对过的会话写法 |
| `@deepseek-ai/dsh-llm#ResolvedRetryPolicy` | 形状有变 | `@ftai/plugin-sdk/host#ResolvedRetryPolicy` | 只有 `normal` |
| `@deepseek-ai/dsh-llm#LlmImageRequestPricing` | 形状有变 | `@ftai/plugin-sdk/host#LlmImageRequestPricing` | 数据（`baseTokens`、`pixelsPerToken`、`maxTokens`），没有 `priceImages` 函数 |
| `@deepseek-ai/dsh-llm#ToolCallId` | 同名同形 | `@ftai/plugin-sdk/host#ToolCallId` | 就是字符串：`ToolCallId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-llm#MessageId` | 同名同形 | `@ftai/plugin-sdk/host#MessageId` | 就是字符串：`MessageId(...)` 包装由 codemod 去掉 |
| `agent/created` | 形状有变 | `agent/created` | 载荷是 `{ agent, source, signal }`，`agent` 是句柄，按 agent 的注册写在 `agent.ctx` 上；`source` 只有 `startup`、`resume`（压缩在原 agent 上替换历史，不建新 agent）。dsh 0.2 之前的载荷只有 `agent`，照那样写的监听者不用改 |
| `agent/session-start` | 不再提供 |  | dsh 0.1.x 的写法，0.2 起并进 `agent/created`：改听 `agent/created`，看载荷的 `source`（`startup`、`resume`） |
| `ctx.agent` | 不再提供 |  | dsh 0.1.x 在 agent 作用域上的当前 agent：改用 `agent/created` 载荷里的 `agent`，它的作用域是 `agent.ctx` |
| `agent/disposed` | 同名同形 | `agent/disposed` | agent 从宿主内存卸下；再用到这个会话时再发一次 `agent/created` |
| `agent/status` | 同名同形 | `agent/status` |  |
| `agent/error` | 形状有变 | `agent/error` | `error` 是 `{ message, code }`：错误来自宿主，没有 JS 的原对象 |
| `agent/inbox/inserted` | 同名同形 | `agent/inbox/inserted` | 由落盘的会话事件派生，异步送达 |
| `agent/inbox/claimed` | 同名同形 | `agent/inbox/claimed` | 由落盘的会话事件派生，异步送达 |
| `agent/inbox/discarded` | 同名同形 | `agent/inbox/discarded` | 由落盘的会话事件派生，异步送达 |
| `agent/pre-step` | 形状有变 | `agent/pre-step` | 结论没有 `startsRequestSeries`；不调用 `next()` 时宿主补跑下游，下游否决则否决，不能绕过归档门禁等核心判定；消息形状不对、超时（60 秒）或插件进程不在时当它没表态；声明了 `failClosed` 的否决，这一轮以 `blocked` 结束。dsh 0.2.2-rc.1 起载荷带 `modelSelection`，这里没有：要这一步的模型，监听 `agent/request`，`next()` 的结果就是这一步的 provider、model 与档位 |
| `agent/request` | 形状有变 | `agent/request` | 结论只认 `provider`、`model`、`reasoningEffort`、`maxTokens`，Agent 的请求不带 `temperature`、`stop`；换到没注册的路由、超时或插件进程不在时这一轮以错误结束 |
| `agent/request-error` | 形状有变 | `agent/request-error` | 只能增加重试，不能取消内置重试：返回 `{ kind: 'retry' }` 立即再请求一次，不计入内置重试的次数，退避由监听者自己等，没有次数上限；超时或插件进程不在时按不重试，交回内置逻辑 |
| `agent/assistant-stream` | 形状有变 | `agent/assistant-stream` | 载荷是 `{ agent, frame }`；`frame` 有 `start`、`chunk`、`end` 三种，`chunk` 帧的 `chunk` 是会话格式 v4 的 `StreamChunk`，另带 `turn`、`step` |
| `agent/turn-stopping` | 同名同形 | `agent/turn-stopping` | 每个监听者最多等 30 秒；失败不影响这一轮结束，只记日志 |
| `ctx.systemPrompt` | 形状有变 | `ctx.systemPrompt` | 名字与写法照 0.12。组装在宿主上：函数形式的取值在每一步组装之前跨进程取好，可以返回 Promise，失败或超时（30 秒）时这一轮以错误结束；`{{变量}}` 只在写了 `interpolate: true` 的段里替换；运行环境段不写 `required` 时不可收起。codemod 给 `section`、`context` 的注册补上 0.12 的默认值（见这两行） |
| `ctx.systemPrompt.section` | 形状有变 | `ctx.systemPrompt` | `text` 可以是字符串或函数。`{{变量}}` 只在写了 `interpolate: true` 的段里替换（0.12 不写就替换）：codemod 给没写这一项的段补上 `interpolate: true`，同 0.12；参数不是对象字面量或带展开时插 TODO，要手工补。`order` 要是整数；重名时插件加载失败（0.12 当场抛错；激活之后才注册的，注册被拒但不算加载失败） |
| `ctx.systemPrompt.getSectionOrder` | 同名同形 | `ctx.systemPrompt` |  |
| `ctx.systemPrompt.getContextOrder` | 同名同形 | `ctx.systemPrompt` |  |
| `ctx.systemPrompt.context` | 形状有变 | `ctx.systemPrompt` | 不写 `required` 时不可收起（0.12 不写就能收起），写 `required: false` 才是可选的；`{{变量}}` 只在写了 `interpolate: true` 的段里替换。codemod 给没写的补上 `interpolate: true` 与 `required: false`，同 0.12；参数不是对象字面量或带展开时插 TODO，要手工补。沙箱与审批说明的名字保留给宿主 |
| `ctx.systemPrompt.suppressRuntimeContext` | 形状有变 | `ctx.systemPrompt` | 只收起写了 `required: false` 的段与宿主标为可选的段（记忆、子 agent 委派）；工作目录、沙箱与审批的说明总在 |
| `ctx.systemPrompt.tools` | 形状有变 | `ctx.systemPrompt` | 给出的名字必须是这个 agent 看得到的工具（`ctx.tools.register` 注册的、没被收起的），否则这一轮以错误结束（0.12 到调用时才报 `UNKNOWN_TOOL`）；同名不去重（同 0.12），要改工具说明用 `system-prompt/assemble` |
| `ctx.systemPrompt.variable` | 同名同形 | `ctx.systemPrompt` | 取值可以返回 Promise；取值失败或超时时这一轮以错误结束。`provider`、`model` 由宿主注册 |
| `ctx.systemPrompt.refreshContext` | 形状有变 | `ctx.systemPrompt` | 返回 Promise，加 `await`：要跨进程 |
| `ctx.systemPrompt.assemble` | 形状有变 | `ctx.systemPrompt` | `context` 只认 `scope`、`signal`，插件自己加的字段不跨进程；结果经过宿主的恢复与核对，不写会话 |
| `system-prompt/assemble` | 形状有变 | `system-prompt/assemble` | 载荷是 JSON，`this` 上没有服务对象；可以改身份段。之后宿主恢复完整段；运行环境段按注册的取值刷新（改文字不生效），只有瀑布加上的段保留，去掉的不可收起的段补回（沙箱与审批的说明总在）；工具只认这个 agent 看得到的，别的名字让这一轮以错误结束。超时（60 秒）、抛错或插件进程不在时当它没表态，用下游的组装；声明了 `failClosed` 的这一轮以错误结束。dsh 0.2.2-rc.1 起载荷是 `PromptPresentation`，没有 `tools`；这里照 0.12 带着 `tools`；返回的对象没有 `tools` 时按没改工具处理（补上 `next()` 给的，没调用 `next()` 时补上收到的）。身份段 `deployment:persona-prefix` 可以改写、去掉（dsh 0.1.x 经组合补丁 `system-prompt` 行的 `config.persona` 换身份，FtAi 没有这一行，改成在这里换）；回复语言规则是单独的一段 `deployment:reply-language`，宿主在瀑布之后把它原样固定回身份段之后，改写、去掉都不生效；插件注册的完整段就是整个系统提示，不带它 |
| `system-prompt/change` | 同名同形 | `system-prompt/change` | 段、运行环境、变量、工具提供者与工具的注册变化时通知，异步发出，监听者看到的已是变化之后的状态 |
| `ctx.sessions` | 形状有变 | `ctx.sessions` | 插件记录改用 SDK 的 `appendPluginRecord()`（异步）；读日志用句柄的 `session.readHeader()`、`readEvents()`、`readSurface()`、`readSeq()`；其余方法见各自一行，同步读取都变成 Promise；导出会话日志改用内部 SDK 的 `ctx.sessionLog.read(sessionId)`（只给一方插件） |
| `ctx.sessions.create` | 形状有变 | `ctx.sessions` | 返回 Promise，只收 id 与 `meta.cwd`：`seed`、`inheritedEventCount` 与血缘字段报错（种子只经 `fork` 带入）。不再是内存里的会话：第一次写入时落盘，之后是普通会话，进会话目录。不发 `agent/created`，要驱动它用 `ctx.agents.resume` |
| `ctx.sessions.prepare` | 形状有变 | `ctx.sessions` | 返回 Promise：校验 id 与 `meta.cwd`，不进内存。`enter` 之前句柄读不到、写不了这个会话（0.12 是能用的离线会话） |
| `ctx.sessions.enter` | 形状有变 | `ctx.sessions` | 返回 Promise，结果是异步的放开函数；放开后下一次核对时（最长约 1 分钟）卸下，不是当场。`session/created` 在这里发 |
| `ctx.sessions.announce` | 形状有变 | `ctx.sessions` | `session/created` 由宿主在 `enter` 时发，插件只监听，监听者不能否决；这里只等它发到监听者手里 |
| `ctx.sessions.flush` | 同名同形 | `ctx.sessions` | 等已发出的 `session/event` 到了监听者手里，再按顺序等 `session/flush` 的监听者（0.12 并行），第一个失败的错误交回。宿主记事件时同步落盘，结果总是 true |
| `ctx.sessions.get` | 形状有变 | `ctx.sessions` | 返回 Promise：宿主内存里的会话，没用到或已卸下时为 undefined |
| `ctx.sessions.list` | 形状有变 | `ctx.sessions` | 返回 Promise：宿主内存里全部的会话，按建立的先后 |
| `ctx.sessions.fork` | 形状有变 | `ctx.sessions` | 返回 Promise，种子只经它带入。新会话落盘、发 `agent/created`、挂到来源所在的工作区。空的来源报 `session/fork-unavailable`（0.12 分出空会话）；错误是宿主的错误码，没有 `SessionForkError` |
| `ctx.sessions.messageProjections` | 同名同形 | `ctx.sessions` | 本进程登记的消息投影，同步 |
| `ctx.sessions.registerMessageProjection` | 形状有变 | `ctx.sessions` | 只解释插件记录（`plugin:...`，`plugin:ftai/` 除外），只改 user、assistant、tool 消息的内容。在插件进程里跑，入参是 JSON 副本，可以返回 Promise；派生时宿主等它，抛错、超时（30 秒）或插件进程不在时这一步失败（插件进程正在起时先等它激活，崩溃后等待重启时直接失败）。写入不经过它（0.12 在追加时就校验）。撤销后记录被忽略，消息回到原文（0.12 拒绝派生） |
| `session/event` | 形状有变 | `session/event` | 参数是 `(session, event)`：会话句柄与会话文件里的 v4 行。不等监听者：监听者改成 async 之后，同一个会话的处理可能交错，要按顺序就自己排队。写之前读到的可能已经过期（`append` 没有条件写入），写之前再核对一次。dsh 0.1.2 及更早的会话格式是 v0（有 `assistant/chunk`、`tool/code-dispatch` 等），这里只有 v4；dsh 0.2.1-rc.2 起的 `job/registered`、`job/settled` 这里不写 |
| `session/created` | 形状有变 | `session/created` | 参数是会话句柄；新建的、读进来查看或续上的都发。只是通知，监听者不能否决 |
| `session/disposed` | 形状有变 | `session/disposed` | 参数是会话句柄；会话从宿主内存卸下（空闲 5 分钟）时发，再用到时再发一次 `session/created` |
| `session/flush` | 形状有变 | `session/flush` | 参数是会话句柄；每批写入后发，排在这批的 `session/event` 之后，监听者按顺序等（0.12 并行），超时 30 秒。写入不等它，失败只记日志；`ctx.sessions.flush` 时再发一次，第一个失败的错误交回调用方 |
| `@deepseek-ai/dsh-session#Session.id` | 同名同形 | `@ftai/plugin-sdk/host#SessionHandle` | 字符串，不是品牌类型 |
| `@deepseek-ai/dsh-session#Session.header` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 句柄的 `header` 只有 `cwd`（工作目录，换目录后跟着变）；完整的会话头用 `await session.readHeader()` |
| `@deepseek-ai/dsh-session#Session.surface` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | `await session.readSurface()`：模型此刻看得到的事件，按顺序 |
| `@deepseek-ai/dsh-session#Session.eventAt` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | `(await session.readEvents({ fromSeq: seq, toSeq: seq }))[0]` |
| `@deepseek-ai/dsh-session#Session.snapshotEvents` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | `await session.readEvents({ fromSeq, toSeq })`：两端都含，0.12 的上界不含 |
| `@deepseek-ai/dsh-session#Session.inheritedEventCount` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 读属性得到 Promise，加 `await` |
| `@deepseek-ai/dsh-session#Session.firstLiveSeq` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 读属性得到 Promise，加 `await`：这次进内存时带来的事件数，卸下再读进来时会变 |
| `@deepseek-ai/dsh-session#Session.firstLifecycleSeq` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 读属性得到 Promise，加 `await` |
| `@deepseek-ai/dsh-session#Session.ownEvents` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`：这个会话自己写下的事件，不含继承的 |
| `@deepseek-ai/dsh-session#Session.isOwnSeq` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await` |
| `@deepseek-ai/dsh-session#Session.seq` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | `await session.readSeq()`：下一个事件的 seq，即日志长度 |
| `@deepseek-ai/dsh-session#Session.append` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`。只收插件记录的类型（`plugin:...`），一律可忽略；核心类型与别的类型报 `session/event-type-not-allowed`，没有 `surfaceOp`：会话格式 v4 冻结，模型可见的内容用消息投影改 |
| `@deepseek-ai/dsh-session#Session.requestHeader` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`：最近一段请求的头（配置与工具清单）；只要这一步的模型时读 `exec.model` |
| `@deepseek-ai/dsh-session#Session.requestContext` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`：最新的 provider、model 与上下文窗口 |
| `@deepseek-ai/dsh-session#Session.toolHistory` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`：每次从日志整份折叠 |
| `@deepseek-ai/dsh-session#Session.deriveMessages` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`：消息投影已生效，日志不变；投影失败时拒绝 |
| `@deepseek-ai/dsh-session#Session.deriveEventMessage` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | 返回 Promise，加 `await`；失败同 `deriveMessages` |
| `ctx.sessionProjections` | 形状有变 | `ctx.sessionProjections` | `register()` 照旧（reducer 在插件进程里运行）；`stateOf()` 与要折叠的读法改为异步，codemod 自动加 `await`；检查点宿主不托管，跨重启由插件自己存；界面读视图用插件自己的 remote。dsh 0.2.2-rc.1 起的 `onEventChanged`、`summaryKeys` 不提供 |
| `ctx.sessionProjections.register` | 同名同形 | `ctx.sessionProjections` | 带 `wire` 的重载照旧，视图只在插件进程里算；`init` 的第二个参数是继承来的事件数。dsh 0.2.2-rc.1 起返回 `Promise<ProjectionHandle>`（`stateOf`、`readerFor`、`dispose`）；这里照 0.12 返回撤销函数，读状态用 `await ctx.sessionProjections.stateOf(session, key)` |
| `ctx.sessionProjections.stateOf` | 形状有变 | `ctx.sessionProjections` | 返回 Promise：`await ctx.sessionProjections.stateOf(session, key)`，所在的监听者改成 async。内置单元只有 `turnBoundary`（同 0.12），别的 0.12 单元（如 `plan`、`goal`、`modelSelection`）由它们的插件提供，没有时是 undefined |
| `ctx.sessionProjections.onChanged` | 同名同形 | `ctx.sessionProjections` | 只通知实时事件引起的变化，整批回放不通知；有订阅时每个有新事件的会话都会折叠一次 |
| `ctx.sessionProjections.snapshot` | 形状有变 | `ctx.sessionProjections` | 返回 Promise，加 `await`：各单元来自同一个游标，`asOfSeq` 是这个进程折叠到的事件，可能落后于还在路上的事件 |
| `ctx.sessionProjections.cachedSnapshot` | 同名同形 | `ctx.sessionProjections` | 同步：只读已折叠的视图，没折叠时为 undefined |
| `ctx.sessionProjections.checkpoint` | 形状有变 | `ctx.sessionProjections` | 返回 Promise，加 `await` |
| `ctx.sessionProjections.restoreFloor` | 同名同形 | `ctx.sessionProjections` |  |
| `ctx.sessionProjections.viewCheckpoint` | 同名同形 | `ctx.sessionProjections` |  |
| `ctx.sessionProjections.restore` | 同名同形 | `ctx.sessionProjections` | 尾部用 `await session.readEvents({ fromSeq })` 取 |
| `ctx.sessionProjections.hydrate` | 形状有变 | `ctx.sessionProjections` | 返回 Promise，加 `await`：恢复后跟着 `session/event` 继续 |
| `ctx.fs` | 形状有变 | `ctx.fs` | 写文件用 `ctx.fs.writeBytes(target, bytes, options)` 或 `ctx.fs.writeText(target, text, options)`，编辑用 `ctx.fs.editText(target, edit, options)`，宿主在改之前跑 `fs/write-intent`、`fs/edit-intent`；没有 `sandboxMode`；读取的 `signal` 中止时抛 `signal.reason`，不是 `FS_ABORTED`；`readText`、`readByteRange`、`listDir` 带上限，见各自一行。dsh 0.2.2-rc.1 起的 `patchText`、`deleteFile`、`moveFile` 与 `fs/delete-intent` 不提供 |
| `ctx.fs.resolve` | 同名同形 | `ctx.fs` |  |
| `ctx.fs.stat` | 同名同形 | `ctx.fs` |  |
| `ctx.fs.readBytes` | 同名同形 | `ctx.fs` | 超过 `maxBytes` 报 `FS_TOO_LARGE` |
| `ctx.fs.processPath` | 同名同形 | `ctx.fs` | 照旧是同步的；只认本进程 `resolve`、`listDir` 或 `fs/*` 扩展点给的目标 |
| `ctx.fs.processPathFromHostPath` | 同名同形 | `ctx.fs` | 插件进程与宿主在同一个文件系统上：绝对路径原样给出（不做 realpath），其余为 undefined |
| `ctx.fs.writeText` | 形状有变 | `ctx.fs` | 参数改为 `(target, content, { execution, expected, signal })`，按 UTF-8 写；不再收 `sandboxPolicy`：带上 `execution` 时宿主按这次工具调用的沙箱围住，不带时按部署默认的模式（同 0.12） |
| `ctx.fs.sandboxMode` | 不再提供 |  | 插件不再自己围沙箱写二进制：改用 `ctx.fs.writeBytes(target, bytes, { execution, expected })`，由宿主写。工具自带的 `sandbox_permissions`、`justification` 与审批换成工具定义的 `sandboxEscalation: true`：宿主加上这两个参数，执行之前经审批定下这一次的模式，`writeBytes` 带着这次调用写入时沿用；要读会话的沙箱模式用 `ctx.sandboxPolicy` |
| `ctx.fs.watch` | 同名同形 | `ctx.fs` | `signal` 随时能停（0.12 只管初始化），调用方的作用域撤销时同样停止；200ms 内的变化合并成一次；系统监听挂不上时不报错，只是收不到变化 |
| `ctx.fs.fileUrl` | 同名同形 | `ctx.fs` | 照旧是同步的；只认本进程 `resolve`、`listDir` 或 `fs/*` 扩展点给的目标 |
| `ctx.fs.contains` | 同名同形 | `ctx.fs` | 照旧是同步的；目标的要求同 `fileUrl` |
| `ctx.fs.lstat` | 同名同形 | `ctx.fs` |  |
| `ctx.fs.readText` | 同名同形 | `ctx.fs` | 超过 10 MiB 报 `FS_TOO_LARGE`，更大的文件用 `streamText` |
| `ctx.fs.streamText` | 同名同形 | `ctx.fs` | 不限大小；一块向宿主要一次，调用方不要下一块时宿主不多读 |
| `ctx.fs.readByteRange` | 同名同形 | `ctx.fs` | `length` 超过 10 MiB 报 `FS_TOO_LARGE` |
| `ctx.fs.listDir` | 同名同形 | `ctx.fs` | 超过 10000 项报 `FS_TOO_LARGE`，不返回截断的清单 |
| `ctx.fs.editText` | 形状有变 | `ctx.fs` | 参数改为 `(target, edit, { execution, expected, signal })`，不再收 `sandboxPolicy`，也不用自己跑 `fs/edit-intent`。带 `execution` 时宿主跑它并用它的结论（这个会话的文件工具要读过这个文件，插件读过不算），沙箱按这次调用，改完发 `fs/observed`；不带时是插件自己的改动，不跑瀑布，按部署默认的模式围住（同 0.12）。`writeBytes` 不同：它只看调用方给的 `expected` |
| `fs/write-intent` | 形状有变 | `fs/write-intent` | `ctx.on` 照旧，`actor` 是工具调用的句柄；不管写没写 `prepend` 都排在最前。写文件工具走它时只能收紧：返回的条件与先读后改都要满足，不调用 `next` 时宿主照样跑下游，条件冲突时这次写入失败；抛 `FsError` 时以它结束；其他错误、超时或插件进程不在时当它没表态，声明了 `failClosed` 的以 `FS_IO_ERROR` 结束。插件不能发起；`ctx.fs.writeBytes`、`writeText` 在写之前也跑它，但只认它的报错，不用它返回的条件与先读后改 |
| `fs/edit-intent` | 形状有变 | `fs/edit-intent` | 同 `fs/write-intent`：只能收紧，失败当它没表态，声明了 `failClosed` 的这次编辑失败。插件不能发起，编辑用 `ctx.fs.editText`，宿主在改之前跑它 |
| `fs/observed` | 形状有变 | `fs/observed` | 只能监听，`actor` 是工具调用的句柄。`ctx.emit` 到不了宿主：插件读过文件不算观察，放宽不了先读后改 |
| `ctx.attachments` | 形状有变 | `ctx.attachments` | `imageHostPath`、`fileHostPath` 变成 Promise，`isAttachmentError` 改用 SDK 导出的函数，其余同名同形 |
| `ctx.attachments.saveImages` | 同名同形 | `ctx.attachments` | `data` 是 `Uint8Array`；失败抛 `AttachmentError`，`isImageAdmissionError` 照旧 |
| `ctx.attachments.isAttachmentError` | 形状有变 | `@ftai/plugin-sdk/host#isAttachmentError` | `import { isAttachmentError } from '@ftai/plugin-sdk/host'`，调用处去掉 `ctx.attachments.` 前缀 |
| `ctx.attachments.imageLimits` | 同名同形 | `ctx.attachments` | 照旧是同步属性：服务提供时从宿主读的快照，宿主里是常量，不会过期 |
| `ctx.attachments.validateImage` | 同名同形 | `ctx.attachments` |  |
| `ctx.attachments.admitPromptContent` | 同名同形 | `ctx.attachments` |  |
| `ctx.attachments.admitEncodedFile` | 同名同形 | `ctx.attachments` |  |
| `ctx.attachments.saveImage` | 同名同形 | `ctx.attachments` |  |
| `ctx.attachments.readImage` | 同名同形 | `ctx.attachments` |  |
| `ctx.attachments.imageHostPath` | 形状有变 | `ctx.attachments` | 返回 Promise，加 `await`：要问宿主 |
| `ctx.attachments.saveFile` | 同名同形 | `ctx.attachments` |  |
| `ctx.attachments.saveFileStream` | 同名同形 | `ctx.attachments` | 每块最多 64 KiB 地发给宿主；中止、失败、两块之间超过 5 分钟没有新块或插件进程退出时暂存的内容删除 |
| `ctx.attachments.readFileStream` | 同名同形 | `ctx.attachments` | 每块最多 64 KiB；摘要不符时迭代以 `ATTACHMENT_CORRUPT` 结束 |
| `ctx.attachments.fileHostPath` | 形状有变 | `ctx.attachments` | 返回 Promise，加 `await`：要问宿主 |
| `ctx.attachments.readImageRequest` | 同名同形 | `ctx.attachments` |  |
| `ctx.commands` | 形状有变 | `ctx.commands` | 宿主的命令表，界面并进输入框的斜杠建议；只有界面用的斜杠命令仍可用界面一半的 `slashCommands`，它与 `/goal`、`/compact`、`/mcp`、`/init` 优先。见下面各行 |
| `ctx.commands.register` | 形状有变 | `ctx.commands` | 定义同 0.12，`input` 不收 `attachments`（写了当场抛错），调用里的 `attachments` 总是空的；`sourceEventSeq` 与 `recordInput` 照旧。写法错误当场抛，同一层里重名由宿主判定：激活期间被拒时插件加载失败，之后的从返回句柄的 `ready` 报。`agent.ctx.commands.register` 只对那个 agent 生效 |
| `ctx.commands.list` | 形状有变 | `ctx.commands` | `list(sessionId)`：收会话 id，不收 agent；返回 Promise，加 `await` |
| `ctx.commands.find` | 形状有变 | `ctx.commands` | `find(sessionId, name)`：收会话 id，只给描述，处理函数过不了进程；返回 Promise，加 `await` |
| `ctx.commands.execute` | 形状有变 | `ctx.commands` | `execute(sessionId, line, signal?)`：收会话 id，没有附件参数。处理函数抛错时以 `COMMAND_FAILED` 拒绝，不是原来的错误对象；`command/done` 的 `text` 没有时记空串 |
| `ctx.commands.registerFileReceiptResolver` | 不再提供 |  | 命令不收附件，也就没有上传凭据要解析 |
| `commands/change` | 同名同形 | `commands/change` |  |
| `ctx.skills` | 形状有变 | `ctx.skills` | 读的是模型看到的同一份，受用户的开关管。见下面各行 |
| `ctx.skills.list` | 形状有变 | `ctx.skills` | 选项只有 `cwd`、`signal`，没有 `scope`（宿主不按 agent 分层）；`source` 是 `repo`、`user`、`pack`、`system` 或注册时给的值，`provider` 是 `filesystem` 或插件名 |
| `ctx.skills.snapshot` | 形状有变 | `ctx.skills` | 同 `list`；有读不了的条目或目录时 `complete` 为 false，读到的照样给出 |
| `ctx.skills.get` | 形状有变 | `ctx.skills` | 同 `list` |
| `ctx.skills.register` | 形状有变 | `ctx.skills` | 定义同 0.12，没有 `provider`（固定是插件名）。进 Skill 目录、用户的开关与管理页，优先级在项目的之后、用户的之前。只能全局注册（`agent.ctx` 上抛错）；插件之间重名是错误（0.12 是后注册的被忽略），激活期间被拒时插件加载失败，之后的从返回句柄的 `ready` 报；没有 `resourceBase` 时模型看不到提供方的名字 |
| `ctx.skills.registerProvider` | 宿主尚未提供 |  | 尚未提供：提供方要动态列出与加载 Skill，每一步组装都要跨进程问它，且第三方的目录与内置的怎么排、能不能盖住还没有定论；要加一个 Skill 用 `register` |
| `skills/change` | 同名同形 | `skills/change` | 开关、安装卸载、能力包、插件注册都通知；磁盘上的改动从这个插件进程第一次读 Skill 起才通知，读过的工作目录才盯 |
| `ctx.shell` | 形状有变 | `ctx.shell` | `resolve(req)`、`execute(spec)` 都是 Promise，`request` 带 `execution`（进行中工具调用的句柄，同 `ctx.fs`）时按这次调用定下的模式，不带时按部署默认的模式（`defaultMode()`，同 0.12），都断网。必须过沙箱：`sandboxPolicy` 不收，写了报 `invalid_params`，`dshEnv`、`stdoutMaxBytes` 同样（完整输出看 `spillPath`）；`onExpiry` 只有 `kill`，上限 10 分钟。不弹审批；命令规则禁止的报 `COMMAND_FORBIDDEN`，没有可用的运行器抛 `SandboxUnavailableError`（Windows 上只有完全访问的调用能跑）。句柄的 `readOutput()`、`kill()` 是 Promise，没有 `observed`；`sandboxMode` 不提供，用 `ctx.sandboxPolicy`。命令随插件撤销停下 |
| `ctx.shell.resolve` | 形状有变 | `ctx.shell` | 返回 Promise，加 `await`；不收 `sandboxPolicy`，带 `execution` 时按这次工具调用定下的模式 |
| `ctx.shell.sandboxMode` | 不再提供 |  | 不提供：读这次调用定下的模式用 `await ctx.sandboxPolicy.resolve({ sessionId, execution })`，不带 `execution` 的默认模式用 `await ctx.sandboxPolicy.defaultMode()` |
| `ctx.sandbox` | 形状有变 | `ctx.sandbox` | `await ctx.sandbox.confine(argv, policy, signal)`，形状同 0.12。模式只收 `read-only`、`workspace-write`，完全访问报 `invalid_params`；没有可用的运行器（Windows 现状）抛 `SandboxUnavailableError`，绝不回退成不围。`enforcement` 总是 `full`，`runnerFailureRules` 只有 `fatalSignatures` |
| `ctx.web` | 形状有变 | `ctx.web` | 只有 `search`、`fetch`，见下面各行；错误类 `WebError` 从 `@ftai/plugin-sdk/host` 引入。dsh 0.2.2-rc.1 起的 `searchReady`、`fetchReady` 不提供 |
| `ctx.web.search` | 同名同形 | `ctx.web` | 用当前登录的 FtAi 账号与额度，同 `web_search` 工具；没有登录时报 `WEB_PROVIDER_CREDENTIAL_MISSING`。服务端单次最多给 10 条，`maxResults` 再大也只有这么多 |
| `ctx.web.fetch` | 同名同形 | `ctx.web` | 同 `web_fetch` 工具的地址校验与上限，正文不排版；非 2xx 也是结果，不抛错（工具把它们记成失败） |
| `ctx.web.registerSearchProvider` | 宿主尚未提供 |  | 尚未提供：插件替换内置搜索 |
| `ctx.web.registerFetchProvider` | 宿主尚未提供 |  | 尚未提供：插件替换内置抓取 |
| `ctx.jobs` | 形状有变 | `ctx.jobs` | 成员见各自一行，跨进程后都返回 Promise。`caller` 同 0.12：归属会话的任务只有那个会话读得到，不给时只看得到不归属会话的。`events` 的 `{ owners: 'scope' }` 在 `agent.ctx` 上是这个 agent 的，否则是全部。没有 `attachController` |
| `ctx.jobs.start` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await`：`run` 在宿主留下 id 之后才调用，不在这次调用里同步跑；`run` 抛错时什么也不留。上限按插件名算，每个插件同时最多 10 个（0.12 按归属的会话），不占会话的名额。`owner` 是会话 id，不存在时报 `agent/session-not-found`。工作跑在插件进程里：插件撤销时任务被取消（最多等 5 秒，等不到按失败结束），插件进程退出时任务按失败结束 |
| `ctx.jobs.list` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await` |
| `ctx.jobs.get` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await` |
| `ctx.jobs.read` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await` |
| `ctx.jobs.readAt` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await` |
| `ctx.jobs.kill` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await`。生产方的 `cancel` 抛错时抛不回发起方：只记日志，任务留在 `stopping` |
| `ctx.jobs.wait` | 同名同形 | `ctx.jobs` |  |
| `ctx.jobs.remove` | 形状有变 | `ctx.jobs` | 返回 Promise，加 `await` |
| `ctx.jobs.events` | 同名同形 | `ctx.jobs` | 订阅随调用者撤销；事件异步送达，不在提交时同步派发 |
| `ctx.jobs.attachController` | 宿主尚未提供 |  | 尚未提供：宿主的 job 工具随 Agent 核心在，`start` 不要求有控制器；0.12 没有控制器时拒绝 `start`，这个接口只为声明「有人能收任务」 |
| `@deepseek-ai/dsh-jobs#JobId` | 同名同形 | `@ftai/plugin-sdk/host#JobId` | 就是字符串：`JobId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-jobs#JobRegistry` | 形状有变 | `@ftai/plugin-sdk/host#JobRegistry` | 接口，不是要继承的类：不能提供第二个实现；方法都返回 Promise |
| `@deepseek-ai/dsh-jobs#JobSpec` | 同名同形 | `@ftai/plugin-sdk/host#JobSpec` |  |
| `@deepseek-ai/dsh-jobs#JobHandle` | 同名同形 | `@ftai/plugin-sdk/host#JobHandle` | 写入照旧是同步的：发出去不等答复，按调用的顺序生效 |
| `@deepseek-ai/dsh-jobs#JobHooks` | 同名同形 | `@ftai/plugin-sdk/host#JobHooks` |  |
| `@deepseek-ai/dsh-jobs#JobOutcome` | 同名同形 | `@ftai/plugin-sdk/host#JobOutcome` |  |
| `@deepseek-ai/dsh-jobs#JobView` | 同名同形 | `@ftai/plugin-sdk/host#JobView` |  |
| `@deepseek-ai/dsh-jobs#JobEvent` | 同名同形 | `@ftai/plugin-sdk/host#JobEvent` |  |
| `@deepseek-ai/dsh-jobs#JobOutputSource` | 同名同形 | `@ftai/plugin-sdk/host#JobOutputSource` | 在插件进程里每 150 毫秒读一次 |
| `ctx.approval` | 形状有变 | `ctx.approval` | 四个成员都有，都是 Promise，见各自一行；拦截工具调用时优先在 `tools/pre-execute` 返回 `{ kind: 'ask' }` |
| `ctx.approval.request` | 形状有变 | `ctx.approval` | `await ctx.approval.request(execution, reason, displayReason)`，`execution` 是进行中工具调用的句柄（同 `ctx.fs`），只能为这次调用申请，不收 agent 与 signal（这一轮取消时结论是 `cancelled`）；结论照旧是四种之一，审批策略 never 与「替我审批」的会话直接拒绝 |
| `ctx.approval.config` | 形状有变 | `ctx.approval` | 从属性改成方法：`await ctx.approval.config()`，得到 `{ policy }` |
| `ctx.approval.overrideOf` | 形状有变 | `ctx.approval` | 返回 Promise，加 `await`；参数是会话 id；没有记录时是 undefined |
| `ctx.approval.setPolicy` | 形状有变 | `ctx.approval` | 返回 Promise，加 `await`；第一个参数是会话 id。相同值不写，子 agent 的会话报 `agent/subagent-session`。写下的事件带调用方插件名；给模型的通知不说是用户改的（0.12 写 `changed by the user`） |
| `approval/request` | 形状有变 | `approval/request` | 载荷的 `agent` 换成 `sessionId`，有 `toolName`、`callId`、`reason`、`displayReason`、`signal`，同 0.12 不带参数原文；`next()` 不能改载荷。「替我审批」与 never 的会话不派发。答 `allowed-once` 等于用户批准这一次，包括提权；记下作答的插件。与 0.12 不同：`next()` 给出拒绝或取消之后改成 `allowed-once` 不算数，照 `next()` 的结论（`next()` 是 `unavailable` 时照样可以作答）。抛错、崩溃、自身用时超过 60 秒（等 `next()` 的时间不算）、返回值不是四种之一时当它没表态，交给下一个（最后是用户的卡片），已经拿到 `next()` 的结论时用它；声明了 `failClosed` 的是 `unavailable`，不转下一个 |
| `ctx.userQuestions` | 形状有变 | `ctx.userQuestions` | 与模型的 `ask_user_question` 同一条路，界面出同样的卡片。见下面各行；错误类 `UserQuestionError` 从 `@ftai/plugin-sdk/host` 引入 |
| `ctx.userQuestions.ask` | 形状有变 | `ctx.userQuestions` | 收 `sessionId`，不收 `agent`；`wait.callId` 不给时宿主生成一个。不在进行中的一轮里也能问：卡片显示在那个会话里，4 分钟没回答按关掉（`ASK_CANCELLED`）；手机端只在进行中的一轮里显示 |
| `ctx.userQuestions.answer` | 形状有变 | `ctx.userQuestions` | `answer(sessionId, callId, answer)`：收会话 id，返回 Promise。回答任何正在等待的提问（0.12 只回答超时后转入后台的），不写会话，界面的卡片撤回；没有在等时为 false |
| `ctx.userQuestions.askTimed` | 宿主尚未提供 |  | 尚未提供：宿主没有移植 timed 模式（0.12 也没有启用），要先加转入后台的提问与补交回答的会话写法；要限时就给 `ask` 传 `signal` |
| `ctx.userQuestions.attachWait` | 宿主尚未提供 |  | 尚未提供：只服务 timed 模式，见 `ctx.userQuestions.askTimed` 一行 |
| `user-questions/request` | 形状有变 | `user-questions/request` | 载荷收 `sessionId`，不收 `agent`；`wait` 总有 `callId`，没有 `timed`。可以替用户作答。不同于 0.12：监听者抛错、超时（60 秒，等 `next()` 的时间不算）或插件进程不在时不算作答，交给下一个，最后到界面的卡片 |
| `ctx.storage` | 形状有变 | `ctx.storage` | 只有 `domain`，同 `ctx.storageDomain`；后端与挂载不开放，见各自一行 |
| `ctx.storage.backend` | 不再提供 |  | 不开放：域的落盘由插件进程定，文件格式同 0.12 的 JSON 后端。用 `ctx.storageDomain` |
| `ctx.storage.mount` | 不再提供 |  | 不开放：只有域这一种数据形式。用 `ctx.storageDomain` |
| `ctx.storage.form` | 不再提供 |  | 不开放：只有域这一种数据形式。用 `ctx.storageDomain` |
| `ctx.storageDomain` | 形状有变 | `ctx.storageDomain` | `open`、`get`、`closeAll` 与域的读写同 0.12：读同步取内存，写落盘后才改内存。按插件隔离：每个插件一个数据目录，同名的域互不相干，碰不到核心的域；0.12 的旧文件不迁移，卸载插件时数据留下。句柄绑在打开它的作用域上，撤销时等写链落盘再关，不用自己 `close`。`facet-unsupported` 不再有 |
| `domain/changed` | 形状有变 | `domain/changed` | 载荷与顺序同 0.12，落盘之后发。只发给拥有这个域的插件自己，不广播；核心的域（0.12 的 `workspace` 等）不发 |
| `ctx.credentials` | 形状有变 | `ctx.credentials` | 方法名、参数与结果同 0.12（本来就是异步的），用法不用改。按插件隔离：记录与 `set`、`unset` 只在这个插件自己的空间里，照 0.12 写的地址存在这个插件名下，看不到别的插件与 FtAi 自己的记录；`resolve`、`describe` 先查自己的空间，再查插件进程的启动环境，别人保管的引用（FtAi 里配的提供方密钥、别的插件存的、0.12 留下的）要用户在界面上允许才读得到，没允许时按没配置返回、不等待。一方插件读别人保管的不要允许。0.12 写下的记录与引用不迁进插件的空间，要重新写（如重新授权）。卸载插件时它的空间与允许清掉。隔离只在接口这一层，挡不住直接读进程内存或存储的插件 |
| `ctx.credentials.resolve` | 形状有变 | `ctx.credentials` | 分层变了：自己的空间、插件进程的启动环境、别人保管的（FtAi 的存储，再是别的插件的空间），0.12 是启动环境在最前。别人保管的没允许时是 undefined，界面提示用户，允许之后下一次调用就读得到；拿不到值的插件照 0.12 按没配置处理即可。来源是 `plugin`、`env`、`keyring` 或 `file` |
| `ctx.credentials.describe` | 形状有变 | `ctx.credentials` | 分层与允许同 `resolve`：没允许的别人保管的引用是 `configured: false`。`writable` 总是 true：写进自己的空间，排在启动环境之前 |
| `ctx.credentials.set` | 形状有变 | `ctx.credentials` | 写进这个插件自己的空间，不写 FtAi 的存储；自己的空间排在启动环境之前，不再因被启动环境遮蔽而拒绝。空值照旧拒绝（用 `unset`） |
| `ctx.credentials.unset` | 同名同形 | `ctx.credentials` | 只删这个插件自己空间里的 |
| `ctx.credentials.readRecord` | 同名同形 | `ctx.credentials` | 只读这个插件自己的记录 |
| `ctx.credentials.describeRecord` | 同名同形 | `ctx.credentials` | 只看这个插件自己的记录 |
| `ctx.credentials.listRecords` | 同名同形 | `ctx.credentials` | 只列这个插件自己的记录，按地址排好；列不出别的插件留下的 |
| `ctx.credentials.modifyRecord` | 形状有变 | `ctx.credentials` | 同 0.12 在锁里读—改—写，写法不用改。`mutate` 跑在插件进程里，期间宿主持着存储的锁，30 秒内要给出结论，否则这次改动失败（`credentials/modify-timeout`），什么也不写；`mutate` 抛错时同样不写。`mutate` 里不能再写这个插件自己的凭据空间（要等同一把锁，直到 30 秒超时；0.12 同样不可重入） |
| `ctx.credentials.deleteRecord` | 同名同形 | `ctx.credentials` | 只删这个插件自己的记录 |
| `credentials/reference-updated` | 形状有变 | `credentials/reference-updated` | 参数同 0.12。只发给读得到这一项的插件：自己空间里的写入只给自己；FtAi 或别的插件存的写入给一方插件与允许过它的插件；用户允许或撤销时给那个插件。只有本宿主里的写入，启动环境的变化观察不到 |
| `credentials/record-updated` | 形状有变 | `credentials/record-updated` | 参数同 0.12（插件写的地址）。只发给写它的插件自己 |
| `@deepseek-ai/dsh-credentials#credentialRef` | 同名同形 | `@ftai/plugin-sdk/host#credentialRef` | 同样校验，不合文法时抛 `TypeError`；返回的就是字符串 |
| `@deepseek-ai/dsh-credentials#credentialKey` | 同名同形 | `@ftai/plugin-sdk/host#credentialKey` | 同样校验，不合文法时抛 `TypeError`；返回的就是字符串 |
| `@deepseek-ai/dsh-credentials#parseCredentialKey` | 同名同形 | `@ftai/plugin-sdk/host#parseCredentialKey` |  |
| `@deepseek-ai/dsh-credentials#isCredentialRefName` | 同名同形 | `@ftai/plugin-sdk/host#isCredentialRefName` |  |
| `@deepseek-ai/dsh-credentials#isCredentialKeySegment` | 同名同形 | `@ftai/plugin-sdk/host#isCredentialKeySegment` |  |
| `@deepseek-ai/dsh-credentials#credentialKeyScope` | 同名同形 | `@ftai/plugin-sdk/host#credentialKeyScope` |  |
| `@deepseek-ai/dsh-credentials#credentialKeyId` | 同名同形 | `@ftai/plugin-sdk/host#credentialKeyId` |  |
| `@deepseek-ai/dsh-credentials#CredentialRef` | 同名同形 | `@ftai/plugin-sdk/host#CredentialRef` | 0.12 的品牌类型，SDK 里就是字符串 |
| `@deepseek-ai/dsh-credentials#CredentialKey` | 同名同形 | `@ftai/plugin-sdk/host#CredentialKey` | 0.12 的品牌类型，SDK 里就是字符串 |
| `@deepseek-ai/dsh-credentials#CredentialRecord` | 同名同形 | `@ftai/plugin-sdk/host#CredentialRecord` |  |
| `@deepseek-ai/dsh-credentials#ApiKeyRecord` | 同名同形 | `@ftai/plugin-sdk/host#ApiKeyRecord` |  |
| `@deepseek-ai/dsh-credentials#GrantRecord` | 同名同形 | `@ftai/plugin-sdk/host#GrantRecord` |  |
| `@deepseek-ai/dsh-credentials#CredentialInfo` | 同名同形 | `@ftai/plugin-sdk/host#CredentialInfo` |  |
| `@deepseek-ai/dsh-credentials#ResolvedCredential` | 同名同形 | `@ftai/plugin-sdk/host#ResolvedCredential` |  |
| `@deepseek-ai/dsh-credentials#CredentialRecordInfo` | 同名同形 | `@ftai/plugin-sdk/host#CredentialRecordInfo` |  |
| `@deepseek-ai/dsh-credentials#CredentialRecordEntry` | 同名同形 | `@ftai/plugin-sdk/host#CredentialRecordEntry` |  |
| `@deepseek-ai/dsh-credentials#CredentialProvider` | 形状有变 | `@ftai/plugin-sdk/host#CredentialProvider` | 只有类型（`ctx.credentials` 的形状），不是可以继承的类：插件不能提供凭据服务，FtAi 的凭据由宿主保管。只拿来标类型的用法不用改 |
| `@deepseek-ai/dsh-credentials#default` | 不再提供 |  | 默认导出是可以继承的 `CredentialProvider` 类，插件不能提供凭据服务。要标类型用 `import type { CredentialProvider } from '@ftai/plugin-sdk/host'` |
| `ctx.settings` | 形状有变 | `ctx.settings` | 第三方插件的配置来源：每个插件一份 JSON 文档，在它的数据目录里，加载时按 `Config` 校验后作为 `apply` 的第二个参数。`ns` 是包名，只能是插件自己：`describe()` 只给自己，写别的 `ns` 报错。可以写全部字段（0.12 只能写 volatile 的）。密钥字段在 JSON Schema 里写 `writeOnly: true`（zod 写 `.meta({ writeOnly: true })`），`Config` 给不出 JSON Schema 时 `redactSecrets` 不给值。界面用插件自己的 remote，没有 `ctx.remote.settings`；设置页照旧写在界面一半的 `settings` |
| `ctx.settings.configure` | 形状有变 | `ctx.settings` | `auto` 的意思变了：默认改了配置就重新加载这个插件（撤销再激活）；`auto: false` 不重新加载，插件听 `settings/document-updated` 读 `describe()` 自己处理。0.12 的 `auto: false` 只是不生成设置页，那样写的插件现在要自己处理配置变化。随 `owner` 撤销，`owner` 要属于这个插件 |
| `ctx.settings.update` | 形状有变 | `ctx.settings` | 合并 `patch`。0.12 只能写 volatile 的字段，这里全部字段都可写（含密钥）；写完默认重新加载这个插件（见 `configure`） |
| `ctx.settings.replace` | 形状有变 | `ctx.settings` | 整份替换：全部字段先回到默认值再并入 `section`，没写的字段（含密钥）也会被重置。0.12 只重置 volatile 的字段，其余保留 |
| `ctx.settings.mutate` | 形状有变 | `ctx.settings` | 按路径改（`SettingsPathOp`）；可写的字段同 `update`：0.12 只能改 volatile 的，这里全部字段都可改 |
| `ctx.settings.register` | 不再提供 |  | dsh 0.1.5 及更早的写法（0.1.7 起换成 `configure`）：配置写成插件的 `Config`，值是 `apply` 的第二个参数，要读当前值用 `ctx.settings.describe()`；设置页写在界面一半的 `settings` |
| `ctx.settings.get` | 不再提供 |  | dsh 0.1.5 及更早的写法（0.1.7 起换成 `configure`）：配置写成插件的 `Config`，值是 `apply` 的第二个参数，要读当前值用 `ctx.settings.describe()`；设置页写在界面一半的 `settings` |
| `ctx.settings.installSection` | 不再提供 |  | dsh 0.1.5 及更早的写法（0.1.7 起换成 `configure`）：配置写成插件的 `Config`，值是 `apply` 的第二个参数，要读当前值用 `ctx.settings.describe()`；设置页写在界面一半的 `settings` |
| `@deepseek-ai/dsh-settings#installSettingsSection` | 不再提供 |  | dsh 0.1.5 及更早的写法（0.1.7 起换成 `configure`）：配置写成插件的 `Config`，值是 `apply` 的第二个参数，要读当前值用 `ctx.settings.describe()`；设置页写在界面一半的 `settings` |
| `settings/document-updated` | 形状有变 | `settings/document-updated` | 参数同 0.12（`ns` 是包名）：配置经 `ctx.settings` 写过，或 `describe()` 发现文档被改过时发。只发给这个插件自己；运行时不监听文件。默认（`auto`）下这两种情形都会重新加载这个插件，`describe()` 发现文档被手改过时也一样 |
| `ctx.goals` | 形状有变 | `ctx.goals` | 方法名与错误类（`GoalError`）同 0.12，全部返回 Promise，第一个参数 `agent` 换成会话 id（`agent.id`）。与界面同一条路径：`create`、`edit`、`resume` 之后会话空闲时随即排下一轮（`create` 不给 `maxGoalRounds` 时 256 轮），`pause` 停下正在跑的这一轮，0.12 的服务不碰轮次。`create` 拒绝子 agent 的会话（`GOAL_AGENT_NOT_LIVE`）；`get` 对不存在的会话是 undefined |
| `ctx.goals.get` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.create` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.edit` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.pause` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.resume` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.complete` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.block` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.clear` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.goals.disarm` | 形状有变 | `ctx.goals` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `goal/changed` | 形状有变 | `goal/changed` | 载荷的 `agent` 换成 `sessionId`，`change` 同 0.12。不分 agent，不能挂在 `agent.ctx` 上，按 `sessionId` 自己过滤；单向通知，不等监听者 |
| `goal/activation-changed` | 同名同形 | `goal/activation-changed` | 载荷同 0.12；单向通知，不等监听者 |
| `ctx.schedule` | 同名同形 | `ctx.schedule` | 方法名、参数与结果同 0.12（本来就是异步的），输入不合规抛 `ScheduleInputError`。可以往任意会话排任务，`catalog` 能看全部会话的任务。`catalog` 的 `status` 比 0.12 多一种 `paused`（用户在界面暂停的）；暂停、恢复、立即运行与转移不在 0.12 的接口里，不开放。dsh 0.2.2-rc.1 起的 `edit`、`run`、`view`、`deleteInactive`、`deliveryLimits` 与 `remote*` 不提供，`update`、`delete` 照 0.12 |
| `schedule/changed` | 同名同形 | `schedule/changed` | 没有载荷，重新读 `ctx.schedule`；一批变化可能合成一次 |
| `ctx.permissionPresets` | 形状有变 | `ctx.permissionPresets` | `names()`、`catalog()`、`defaultPreset()`、`current(sessionId)`、`resolve(name)`、`optionOf(name)`、`set(sessionId, name)`，都是 Promise，`names`、`defaultPreset` 从属性改成方法。预设是 `read-only`、`workspace-write`、`guardian`、`danger-full-access`，`guardian` 不等于 0.12 的 `auto`（工作区可写加审查）。选项的 `name` 就是预设名，没有 `description`，另有 `sandbox`、`approval`；`set` 任意会话都能收紧或切到别的预设；2.3.0 起要在 `ftai.capabilities` 里声明 `permissions.set`，切到完全访问还要声明 `permissions.full-access` 并经用户按插件授权（没授权时问用户），不允许时报 `permission/full-access-not-allowed`、会话不动，会话本来就是完全访问时照常；子 agent 的会话报 `agent/subagent-session`，下一次工具派发起生效。未知的预设报 `permission/unknown-preset`。没有 `registerAuto`：自动审批由宿主的审查者负责 |
| `ctx.permissionPresets.catalog` | 形状有变 | `ctx.permissionPresets` | 返回 Promise，加 `await` |
| `ctx.permissionPresets.resolve` | 形状有变 | `ctx.permissionPresets` | 返回 Promise，加 `await` |
| `ctx.permissionPresets.optionOf` | 形状有变 | `ctx.permissionPresets` | 返回 Promise，加 `await` |
| `ctx.permissionPresets.current` | 形状有变 | `ctx.permissionPresets` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.permissionPresets.set` | 形状有变 | `ctx.permissionPresets` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `permission-presets/catalog-changed` | 同名同形 | `permission-presets/catalog-changed` | 可以监听；预设表是写死的，现在不会触发 |
| `ctx.planMode` | 宿主尚未提供 |  | 尚未提供：读与切换会话的计划模式 |
| `ctx.compaction` | 形状有变 | `ctx.compaction` | `compactNow(sessionId, signal?, sourceCommandId?)`、`compactIfNeeded(sessionId, trigger, signal?)`：第一个参数 `agent` 换成会话 id（`agent.id`），`signal` 可选，结果与 `ManualCompactionError` 同 0.12。中止时抛 `signal.reason`，已经开始的压缩收到取消，在日志里照常收尾；要再压等它放开会话。`compactRegion` 见下一行 |
| `ctx.compaction.compactRegion` | 宿主尚未提供 |  | 没有开放：宿主的压缩范围都由它自己选（`compactNow` 与 `compactIfNeeded`），还没有让调用方指定范围的入口 |
| `compaction/summary-error` | 形状有变 | `compaction/summary-error` | 载荷的 `session` 换成 `sessionId`，`error` 换成 `{ message, code? }`，没有 `signal`；`next()` 返回 Promise。写下改动后返回 true 重试摘要，排在图片卸载之后。每次压缩最多重试 3 次，超时（60 秒）或抛错按不重试 |
| `ctx.mcpResources` | 宿主尚未提供 |  | 尚未提供：插件提供 MCP 资源 |
| `ctx.subagents` | 形状有变 | `ctx.subagents` | 成员见各自一行，跨进程后都返回 Promise，收 agent 句柄的地方收会话 id。与委派工具同一条路径：深度 1、每棵委派树 8 个、审批固定为 never、沙箱照抄父会话，不给插件放宽。提供者固定为 `spawn`、`fork`。dsh 0.2.0 及更早的 `start`、`startContinuable`、`followup`、`registerContinuableSetup` 到 0.12 已换成 `startActivation` 等，这里只有 0.12 的写法 |
| `ctx.subagents.startActivation` | 形状有变 | `ctx.subagents` | `request.parent` 是会话 id，可以是任意会话（包括空闲的），归档的报 `agent/session-archived`。`outputSchema` 不支持，报 `UNSUPPORTED_CAPABILITY`。`toolFilter` 只能在宿主收起的工具之外再收。`persona` 换掉身份段，回复语言规则照旧，不做 `{{变量}}` 替换。结果没有 `structured`、`diagnostic`。`dispose` 随调用方撤销；插件进程崩溃时不停子 agent |
| `ctx.subagents.sendMessage` | 形状有变 | `ctx.subagents` | `sender` 是会话 id |
| `ctx.subagents.interrupt` | 形状有变 | `ctx.subagents` | 返回 Promise，加 `await`；`{ kind: 'ancestor', agent }` 的 `agent` 是会话 id。没有权限时 Promise 拒绝 |
| `ctx.subagents.listChildren` | 同名同形 | `ctx.subagents` | 没有这个会话时报 `agent/session-not-found` |
| `ctx.subagents.listDescendants` | 同名同形 | `ctx.subagents` | `activity` 是子 agent 此刻在不在跑（0.12 是在不在内存里） |
| `ctx.subagents.waitForChildren` | 形状有变 | `ctx.subagents` | `parent` 是会话 id |
| `ctx.subagents.list` | 形状有变 | `ctx.subagents` | 返回 Promise，加 `await`：总是 `spawn`、`fork` |
| `ctx.subagents.registerProvider` | 宿主尚未提供 |  | 尚未提供：宿主的提供者固定为 spawn、fork，暂不接受插件提供者 |
| `ctx.subagents.getProvider` | 宿主尚未提供 |  | 尚未提供：宿主的提供者固定为 spawn、fork，暂不接受插件提供者 |
| `@deepseek-ai/dsh-subagent#SubagentError` | 同名同形 | `@ftai/plugin-sdk/host#SubagentError` | 错误码是大写的那些；会话不存在、已归档是宿主的错误码（`agent/session-not-found`、`agent/session-archived`），原样抛出 |
| `@deepseek-ai/dsh-subagent#SubagentDepthError` | 形状有变 | `@ftai/plugin-sdk/host#SubagentDepthError` | 没有 `attemptedDepth`、`maxDepth`，都在 `message` 里 |
| `@deepseek-ai/dsh-subagent#SubagentRuntime` | 形状有变 | `@ftai/plugin-sdk/host#SubagentRuntime` | 接口，不是要继承的类；方法都返回 Promise |
| `@deepseek-ai/dsh-subagent#SubagentActivationSpec` | 形状有变 | `@ftai/plugin-sdk/host#SubagentActivationSpec` | `request.parent` 是会话 id；没有 `outputSchema` |
| `@deepseek-ai/dsh-subagent#SubagentActivation` | 同名同形 | `@ftai/plugin-sdk/host#SubagentActivation` |  |
| `@deepseek-ai/dsh-subagent#SubagentResult` | 形状有变 | `@ftai/plugin-sdk/host#SubagentResult` | 没有 `structured`、`diagnostic` |
| `@deepseek-ai/dsh-subagent#SubagentInterruptAuthority` | 形状有变 | `@ftai/plugin-sdk/host#SubagentInterruptAuthority` | `agent` 是会话 id |
| `@deepseek-ai/dsh-subagent#SubagentRunInfo` | 同名同形 | `@ftai/plugin-sdk/host#SubagentRunInfo` |  |
| `@deepseek-ai/dsh-subagent#SubagentRunEndInfo` | 同名同形 | `@ftai/plugin-sdk/host#SubagentRunEndInfo` |  |
| `@deepseek-ai/dsh-commands#CommandInvocation` | 同名同形 | `@ftai/plugin-sdk/host#CommandInvocation` |  |
| `@deepseek-ai/dsh-commands#CommandResult` | 同名同形 | `@ftai/plugin-sdk/host#CommandResult` |  |
| `@deepseek-ai/dsh-compaction#ManualCompactionError` | 同名同形 | `@ftai/plugin-sdk/host#ManualCompactionError` |  |
| `@deepseek-ai/dsh-commands/brand#CommandDefinitionId` | 同名同形 | `@ftai/plugin-sdk/host#CommandDefinitionId` | 就是字符串：`CommandDefinitionId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-goal#GoalId` | 同名同形 | `@ftai/plugin-sdk/host#GoalId` | 就是字符串：`GoalId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-schedule#ScheduleId` | 同名同形 | `@ftai/plugin-sdk/host#ScheduleId` | 就是字符串：`ScheduleId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-goal#GoalError` | 同名同形 | `@ftai/plugin-sdk/host#GoalError` |  |
| `@deepseek-ai/dsh-goal#GoalPhase` | 同名同形 | `@ftai/plugin-sdk/host#GoalPhase` |  |
| `@deepseek-ai/dsh-goal#GoalRef` | 同名同形 | `@ftai/plugin-sdk/host#GoalRef` |  |
| `@deepseek-ai/dsh-goal#GoalView` | 同名同形 | `@ftai/plugin-sdk/host#GoalView` |  |
| `@deepseek-ai/dsh-jobs/view#JobChunk` | 同名同形 | `@ftai/plugin-sdk/host#JobChunk` |  |
| `@deepseek-ai/dsh-jobs#JobRead` | 同名同形 | `@ftai/plugin-sdk/host#JobRead` |  |
| `@deepseek-ai/dsh-schedule#AtInput` | 同名同形 | `@ftai/plugin-sdk/host#AtInput` |  |
| `@deepseek-ai/dsh-schedule#CronInput` | 同名同形 | `@ftai/plugin-sdk/host#CronInput` |  |
| `@deepseek-ai/dsh-schedule#DailyInput` | 同名同形 | `@ftai/plugin-sdk/host#DailyInput` |  |
| `@deepseek-ai/dsh-schedule#ScheduleInputError` | 同名同形 | `@ftai/plugin-sdk/host#ScheduleInputError` |  |
| `@deepseek-ai/dsh-schedule#ScheduleTimingChange` | 同名同形 | `@ftai/plugin-sdk/host#ScheduleTimingChange` |  |
| `@deepseek-ai/dsh-schedule#ScheduleToolError` | 同名同形 | `@ftai/plugin-sdk/host#ScheduleToolError` |  |
| `@deepseek-ai/dsh-schedule#WeeklyInput` | 同名同形 | `@ftai/plugin-sdk/host#WeeklyInput` |  |
| `@deepseek-ai/dsh-session-persistence#SessionHandle` | 同名同形 | `@ftai/plugin-sdk/host#SessionHandle` |  |
| `@deepseek-ai/dsh-shell#ShellExecutor` | 同名同形 | `@ftai/plugin-sdk/host#ShellExecutor` |  |
| `@deepseek-ai/dsh-shell#ShellRunResult` | 同名同形 | `@ftai/plugin-sdk/host#ShellRunResult` |  |
| `@deepseek-ai/dsh-skill#SkillSummary` | 同名同形 | `@ftai/plugin-sdk/host#SkillSummary` |  |
| `@deepseek-ai/dsh-subprocess#SubprocessOutputRead` | 同名同形 | `@ftai/plugin-sdk/host#SubprocessOutputRead` |  |
| `@deepseek-ai/dsh-user-questions/types#AskUserQuestionAnswer` | 同名同形 | `@ftai/plugin-sdk/host#AskUserQuestionAnswer` |  |
| `@deepseek-ai/dsh-user-questions/types#AskUserQuestionRequestEvent` | 形状有变 | `@ftai/plugin-sdk/host#AskUserQuestionRequest` | 收 `sessionId`，不收 `agent` |
| `@deepseek-ai/dsh-web#WebFetchBody` | 同名同形 | `@ftai/plugin-sdk/host#WebFetchBody` |  |
| `@deepseek-ai/dsh-web#WebFetchResult` | 同名同形 | `@ftai/plugin-sdk/host#WebFetchResult` |  |
| `@deepseek-ai/dsh-web#WebSearchResult` | 同名同形 | `@ftai/plugin-sdk/host#WebSearchResult` |  |
| `@deepseek-ai/dsh-web#WebSearchSource` | 同名同形 | `@ftai/plugin-sdk/host#WebSearchSource` |  |
| `subagent/provider-added` | 宿主尚未提供 |  | 尚未提供：宿主的提供者固定为 spawn、fork，暂不接受插件提供者 |
| `subagent/provider-removed` | 宿主尚未提供 |  | 尚未提供：宿主的提供者固定为 spawn、fork，暂不接受插件提供者 |
| `subagent/start` | 形状有变 | `subagent/start` | 观察点，异步送达，工具与插件起的都算。`local` 总是 true。只能在插件的 `ctx` 上监听（0.12 能在父 agent 的作用域上只收它的）：载荷没有父会话，要过滤时读子会话头的 `parentSession` |
| `subagent/end` | 形状有变 | `subagent/end` | 观察点，异步送达，同 `subagent/start` |
| `ctx.workingDirectory` | 形状有变 | `ctx.workingDirectory` | `get`、`ensure`、`set` 全部返回 Promise，第一个参数换成会话 id（`agent.id`），可以操作任意会话；`defaultDirectory` 从属性变成方法 `defaultDirectory()`。错误带错误码：`ftai-sessions/not-live`、`ftai-sessions/invalid-directory`。没有 `workingDirectory` 这个会话投影，读目录用 `get` |
| `ctx.workingDirectory.get` | 形状有变 | `ctx.workingDirectory` | 返回 Promise，加 `await`；第一个参数换成会话 id（`agent.id`） |
| `ctx.workspaceRegistry` | 形状有变 | `ctx.workspaceRegistry` | 方法名与错误类同 0.12，全部返回 Promise。工作区是读到那一刻的数据（`id`、`path`、`title`、`sessionIds`、`createdAt`、`updatedAt`），不是活对象，没有 `setTitle`、`attachSession`、`insertSessionBefore`、`detachSession`、`status`。`archivedSessionIds`、`pinnedSessionIds` 从属性变成方法。`initializeDefault` 不开放：默认工作区不由插件决定 |
| `ctx.workspaceRegistry.get` | 形状有变 | `ctx.workspaceRegistry` | 返回 Promise，加 `await`；得到读到那一刻的数据 |
| `ctx.workspaceRegistry.list` | 形状有变 | `ctx.workspaceRegistry` | 返回 Promise，加 `await`；得到读到那一刻的数据 |
| `workspace/session-activity` | 同名同形 | `workspace/session-activity` | 写法同 0.12：`({ sessionId }, next)`，把自己的工作加在 `next()` 的结果前面，非空就拒绝归档。藏不住下游报的工作；超时（60 秒）、抛错或插件进程不在时按它没有报，不挡归档 |
| `workspace/session-stop` | 同名同形 | `workspace/session-stop` | 写法同 0.12：`({ sessionId })`，监听者同时跑，失败或超时（30 秒）只记日志，不撤销归档 |
| `ctx.subprocess` | 形状有变 | `ctx.subprocess` | `spawn`、`resolveExecutable`、`terminalEnvironment` 形状与语义同 0.12：环境清洗、进程组的宽限终止（POSIX；Windows 见 `spawn` 一行的 `taskkill`）、`waitForExit`、`collected`，进程随调用方的作用域撤销被杀掉。不是权限边界，不经沙箱与审批。没有 `spawnTerminal`，见下一行 |
| `ctx.subprocess.spawnTerminal` | 宿主尚未提供 |  | 尚未提供：插件进程没有 node-pty（原生模块要按 Electron 的 ABI 编译、随应用分发），PTY 现在只在宿主的终端插件里；普通子进程用 `ctx.subprocess.spawn` |
| `ctx.subprocess.spawn` | 形状有变 | `ctx.subprocess` | 同 0.12，差别：`stdio.control` 报错（子进程那头的 `openInheritedControlChannel` 也不提供，只有脚本运行时用它）；`stdout: 'inherit'` 接到插件进程的 stderr（stdout 是协议）；环境还去掉 `FTAI_*` 与 `ELECTRON_RUN_AS_NODE`；只有进程组（Windows 是 `taskkill /T`），没有 0.12 的 systemd scope 与 Job 对象，逃出进程组的后代收不到 |
| `ctx.sandboxPolicy` | 形状有变 | `ctx.sandboxPolicy` | 只读：`await ctx.sandboxPolicy.resolve({ sessionId, execution })`（`session` 换成会话 id；`execution` 是进行中工具调用的句柄，同 `ctx.fs`，读这次调用定下的模式）、`overrideOf(sessionId)`、`defaultMode()`、`workspaceRoot()`，都是 Promise。不收调用方传入的模式（`mode` 报 `invalid_params`）；写文件用 `ctx.fs.writeBytes`，跑命令用 `ctx.shell`，宿主围住。dsh 0.2.2-rc.1 起的 `additionalWritableRoots` 不提供 |
| `ctx.sandboxPolicy.resolve` | 形状有变 | `ctx.sandboxPolicy` | 只读：`await ctx.sandboxPolicy.resolve({ sessionId, execution })`（`session` 换成会话 id；`execution` 是进行中工具调用的句柄，同 `ctx.fs`，读这次调用定下的模式）、`overrideOf(sessionId)`、`defaultMode()`、`workspaceRoot()`，都是 Promise。不收调用方传入的模式（`mode` 报 `invalid_params`）；写文件用 `ctx.fs.writeBytes`，跑命令用 `ctx.shell`，宿主围住 |
| `ctx.sandboxPolicy.overrideOf` | 形状有变 | `ctx.sandboxPolicy` | 返回 Promise，加 `await`；参数是会话 id |
| `ctx.workflowEngine` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `workflow/start` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `workflow/phase` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `workflow/log` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `workflow/agent-start` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `workflow/agent-end` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `workflow/end` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `ctx.typert` | 形状有变 | `@ftai/plugin-sdk/host#TypertRemoteService` | 不再注入：服务继承 SDK 的 `TypertRemoteService` 即挂上 remote 命名空间；构建时把 `ftai-plugin-typert` 换成 `ftai-plugin-remote`，包导出 `./remote` 指向 `lib/remote.*`，不再有 `./typert` |
| `ctx.invocation` | 形状有变 | `ctx.invocation` | `@Remote` 方法里（含流式方法）读 `this.ctx.invocation`，同一条异步链路里的 `ctx.invocation` 也是它，调用外是 undefined。`{ request: { namespace, method, args }, service, signal }`：`args` 按位置（0.12 是具名对象），不含最后的 `signal`；没有 `peer`、`uplink` |
| `ctx.loader` | 形状有变 | `ctx.loader` | 只有 `await ctx.loader.list()` 与 `setEnabled(name, on)`：宿主没有条目树，cordis loader 的 `entries`、`create`、`remove`、`update`、`import`、`resolve` 不提供。与插件页同一条路径：必达通道报 `always_on`，其余（别的第三方、绑定了核心插件的行）都能停能开，重启后保持。`setEnabled` 先答复再做，插件可以停自己，结果看 `list()` |
| `exit` | 形状有变 | `exit` | `ctx.on('exit', (signal) => …)`，`signal` 恒为 `SIGTERM`：宿主结束插件进程之前（应用退出、装卸插件换进程）发，之后撤销各插件。监听者最多等 1 秒，撤销最多等 1.5 秒，宿主最多等 3 秒就硬杀；崩溃时送不到。收尾放进 `ctx.effect` 更合适，停用插件时也会跑 |
| `cordis.patch.yml（覆盖与组合其他插件）` | 不再提供 |  | 不读这个文件，`ftai-migrate-plugin` 删掉它。同一个包里再加载插件（`insert`）写 package.json 的 `ftai.plugins`（`entry`、`config`）；覆盖其他插件的行（改配置、`disabled`）不提供；`!!js` 不提供，计算放进插件自己的代码 |
| `dsh 命令行与 profile 入口` | 不再提供 |  | 外部进程按命令行拉起用 `ftai app --profile <名> -- <参数>`（0.12 的 `dsh --profile x <参数>`），插件装在数据目录的 `profiles/<名>/plugins/`，每次拉起一个只装这些插件的进程（docs/rust-host/cli.md 的「外部应用」）。进程的环境是调用方的，模型跑的命令却在后台服务里起、用后台服务的环境（dsh 的 profile 进程就是 agent，命令直接继承调用方的）：要交给命令的变量在 `ctx.agents.create`、`resume` 时给 `env` |
| `插件包 package.json 清单字段` | 形状有变 |  | `ftai-migrate-plugin` 改好：后端入口写 `ftai.host`，前端写 `ftai.client`，契约写 `ftai.contract`；同一个包里再加载的插件手工写 `ftai.plugins`；`dsh.bundle`、`platform`、`inject` 不再要；`icon` 不提供 |
| `ctx.ftaiAccount` | 形状有变 | `ctx.ftaiAccount` | 内部 SDK，只给一方插件：`import type {} from '@ftai/plugin-sdk-internal/host'`；方法都是异步的，见下面各行；`static inject` 或 `ctx.get('ftaiAccount')` 照旧 |
| `ctx.ftaiAccount.request` | 形状有变 | `ctx.ftaiAccount` | 答复 `{ status, body }`（状态码与响应体原文），不是 `Response`：按 `status` 判断，`JSON.parse(body)` 取 JSON；请求体按 JSON 给 `body`，multipart 给 `form`（字段按顺序，文件的字节按 base64），不收 `FormData`；不收 `signal`，不能中途取消，超时缺省 15 秒（`timeoutMs`） |
| `ctx.ftaiAccount.currentUserId` | 形状有变 | `ctx.ftaiAccount` | 异步，自己先等启动时的登录恢复完：`await ctx.ftaiAccount.currentUserId()` |
| `ctx.ftaiAccount.currentUserInternal` | 形状有变 | `ctx.ftaiAccount` | 异步，自己先等启动时的登录恢复完：`await ctx.ftaiAccount.currentUserInternal()` |
| `ctx.ftaiAccount.ftaiConnection` | 不再提供 |  | 令牌不出宿主：登记经 FTAI 服务端转发的 MCP 服务器改用 `ctx.ftaiMcp.provideFtaiServer`，以登录身份发请求用 `ctx.ftaiAccount.request`，自己开长连接用 `ctx.ftaiNetwork.tunnel` |
| `ctx.ftaiAccount.restored` | 不再提供 |  | 去掉 `await account.restored`：`currentUserId()` 与 `request()` 自己等登录恢复完 |
| `ctx.ftaiAccount.watch` | 形状有变 | `ftai-account/subject-changed` | 没有账号状态流：登录主体变了（登录、退出、换人、换公司）宿主发 `ftai-account/subject-changed`，监听它再 `await ctx.ftaiAccount.currentUserInternal()` 等重新取 |
| `ctx.ftaiAccount.wecomUserId` | 不再提供 |  | 宿主不再提供企业微信 id |
| `ctx.ftaiAccount.ocrModel` | 形状有变 | `ctx.ftaiAccount` | 异步，只给路由：`await ctx.ftaiAccount.ocrModel()` 得到 `{ provider, model }`（没有可用的识别模型时为 null），交给 `ctx.llm.stream` 的 `provider`、`model`；0.12 给的是 pi-ai 的 `Model` |
| `ctx.ftaiNetwork` | 形状有变 | `ctx.ftaiNetwork` | 内部 SDK，只给一方插件：`import type {} from '@ftai/plugin-sdk-internal/host'`；只有 `tunnel`，见下一行 |
| `ctx.ftaiNetwork.tunnel` | 形状有变 | `ctx.ftaiNetwork` | 活的 socket 跨不了进程：`await ctx.ftaiNetwork.tunnel(url)` 该走代理时给出本机隧道代理的一次性票 `{ port, target, token }`，向 `127.0.0.1:<port>` 发 `CONNECT <target>`、带 `Proxy-Authorization: Bearer <token>`，收到 200 后在这条连接上握手；直连时为 null |
| `ctx.ftaiMcp` | 形状有变 | `ctx.ftaiMcp` | 内部 SDK，只给一方插件：`import type {} from '@ftai/plugin-sdk-internal/host'`；只有插件登记服务器与调它的工具，见下一行；`static inject` 照旧 |
| `ctx.ftaiMcp.provideServer` | 形状有变 | `ctx.ftaiMcp` | 不再传插件 id（登记归属于调用方插件）：`provideServer(name, config)`，返回撤销函数而不是句柄（登记方撤销时也随之撤销）；句柄的 `callTool(tool, args)` 改为 `await ctx.ftaiMcp.callProvidedTool(name, tool, args)`，不收 `signal`，结论照旧是 MCP 的 CallToolResult；要换配置先撤销再登记。经 FTAI 服务端转发、要带登录头的服务器改用 `provideFtaiServer(name, path, config)`，登录头由宿主带上，插件拿不到令牌 |
| `ctx.ftaiPacks` | 形状有变 | `ctx.ftaiPacks` | 内部 SDK，只给一方插件：`import type {} from '@ftai/plugin-sdk-internal/host'`；只有 `isEnabled`，见下一行；能力包的其余操作只给界面（remote 命名空间 `ftaiPacks`） |
| `ctx.ftaiPacks.isEnabled` | 形状有变 | `ctx.ftaiPacks` | 异步：`await ctx.ftaiPacks.isEnabled(id)`；还没读过能力包时为否，第一次读完会发 `ftai-packs/changed` |
| `ctx.agentPresets` | 形状有变 | `ctx.agentPresets` | 要注册预设时在 `ftai.capabilities` 里声明 `presets.register`。定义用 FtAi 的写法：`persona`、`tools`（同 `agent.ctx.tools.restrict`）与只对这个预设的会话生效的 `plugins`；dsh 的插件行不认，`@deepseek-ai/dsh-persona` 的 prefix 写进 `persona`，官方工具行换成 `tools.allow` 里的 FtAi 工具名，自带的 `.mjs` 行 import 进来放进 `plugins`。`defaultId`、`composedPreset()`、`presetForSession()`、`composeFrom()` 返回 Promise。开始过一轮的会话锁定，`recompose()` 同 `select()`。内置预设只有 `ftai`，认 dsh 内置预设名（`standard`、`ptc` 等）的写法要改成认 `ftai`。不提供 `serviceFor()`、`inspectCompositions()`、`readDocument()`、`acquireScope()`、`compositionInventory()`；默认预设只由用户在设置里改，不经插件的设置 |
| `ctx.sessionPersistence` | 形状有变 | `ctx.sessionPersistence` | 只有读取的部分，要在 `ftai.capabilities` 里声明 `sessions.history`：`list()`、`stat()` 给会话头、`revision` 与 `sizeBytes`（没有 `formatStatus`、`eventCount`，也没有会话文件的路径 `location`，判断变没变用 `revision`）；`open(id, 'read')` 的句柄按 `read(offset, length)` 现读日志。`open(id, 'write')` 与句柄的 `append`、`flush` 以 `session/read-only` 拒绝，`create`、`flush` 不提供：写会话用 `ctx.sessions` 的 `appendPluginRecord()` |
| `ctx.logger` | 同名同形 | `ctx.logger` | cordis 自带的日志，进宿主日志 |
| `ctx.effect` | 同名同形 | `ctx.effect` | cordis 自带 |
| `ctx.on` | 同名同形 | `ctx.on` | cordis 自带；宿主的扩展点经它监听。选项多一个 `failClosed`：监听者失败时按拒绝（0.12 的行为），不写时当它没表态，见各扩展点 |
| `ctx.inject` | 同名同形 | `ctx.inject` | cordis 自带 |
| `ctx.get` | 同名同形 | `ctx.get` | cordis 自带 |
| `ctx.waterfall` | 同名同形 | `ctx.waterfall` | cordis 自带；宿主的扩展点不能从插件发起（如 `fs/write-intent`，见那一行） |
| `ftai-account/user-changed` | 同名同形 | `ftai-account/user-changed` | 内部 SDK，只给一方插件；参数照旧是新的用户 id，退出时为 null |
| `ftai-packs/changed` | 同名同形 | `ftai-packs/changed` | 内部 SDK，只给一方插件；监听者收到的参数是 null |
| `ctx.webServer` | 同名同形 | `ctx.webServer` | 路由在插件进程里分派，对外是宿主协议的端口，只听本机回环；同 0.12，插件的路由不要求令牌。与 0.12 不同，宿主转发之前核对 Host 与 Origin（防 DNS 重绑定与跨站请求）：Host 要是本机回环或用户在设置里加的可信 Host（「功能与插件」页，给经隧道收 webhook 之类），带 Origin 时要与 Host 相同，不对的答 403；不带 Origin 的照收（服务器发来的 webhook、浏览器的普通跳转）。应用的页面经主进程转发相对路径（`fetch('/my-plugin/x')`），宿主加上 `x-ftai-web-client: app`；页面收不到插件设的 Cookie。`/`、`/index.html`、`/ws` 与 `/assets`、`/client` 下是应用自己的，注册时抛错。不压缩答复（0.12 默认也不压缩） |
| `ctx.webServer.register` | 同名同形 | `ctx.webServer` | dsh 0.2.2-rc.1 起还能注册资源路由（`{ kind, path, resource }`，由宿主按资源答复），这里不支持，注册时抛错：路由要带 `handler` |
| `ctx.webServer.registerUpgrade` | 同名同形 | `ctx.webServer` |  |
| `ctx.webServer.registerFallback` | 同名同形 | `ctx.webServer` | dsh 0.2.2-rc.1 起也收资源（`{ resource }`），这里只收处理函数，给资源时注册抛错 |
| `ctx.webServer.port` | 同名同形 | `ctx.webServer` | 对外的端口（宿主协议的端口），每次启动都可能不同，同 0.12 桌面端的 `--port 0`。dsh 0.2.1-rc.4 起类型是 `number \| undefined`；这里监听失败时读取抛错 |
| `ctx.webServer.host` | 同名同形 | `ctx.webServer` | 总是 `127.0.0.1` |
| `ctx.webServer.tapIndex` | 形状有变 | `ctx.webServer` | 同 0.12 桌面端：没有由宿主提供的首页，变换只在插件自己调用 `renderIndex`、`applyIndexTaps` 时套用 |
| `ctx.webServer.applyIndexTaps` | 同名同形 | `ctx.webServer` |  |
| `ctx.webServer.collectIndexInjections` | 同名同形 | `ctx.webServer` | dsh 0.2.2-rc.1 起多一个 `peer` 参数，这里没有 |
| `ctx.webServer.renderIndex` | 同名同形 | `ctx.webServer` | dsh 0.2.2-rc.1 起多一个 `peer` 参数，这里没有 |
| `webserver/index-inject` | 形状有变 | `webserver/index-inject` | 监听照旧，`collectIndexInjections()` 收得到；但这些行不进 FtAi 的页面（0.12 桌面端由页面逐行应用）。要在页面上加脚本或样式，写成界面一半（`ftai.client`），脚本照旧可以由插件的路由提供。dsh 0.2.2-rc.1 起监听者多收一个 `peer`，这里没有 |
| `@deepseek-ai/dsh-host-webserver#renderIndexInjections` | 同名同形 | `@ftai/plugin-sdk/host#renderIndexInjections` |  |
| `@deepseek-ai/dsh-host-webserver#WebRoute` | 同名同形 | `@ftai/plugin-sdk/host#WebRoute` |  |
| `@deepseek-ai/dsh-host-webserver#WebRouteKind` | 同名同形 | `@ftai/plugin-sdk/host#WebRouteKind` |  |
| `@deepseek-ai/dsh-host-webserver#WebUpgradeRoute` | 同名同形 | `@ftai/plugin-sdk/host#WebUpgradeRoute` |  |
| `@deepseek-ai/dsh-host-webserver#IndexInjection` | 同名同形 | `@ftai/plugin-sdk/host#IndexInjection` |  |
| `@deepseek-ai/dsh-host-webserver#IndexInjectionPlacement` | 同名同形 | `@ftai/plugin-sdk/host#IndexInjectionPlacement` |  |
| `@deepseek-ai/dsh-host-webserver#WebServer` | 形状有变 | `@ftai/plugin-sdk/host#WebServer` | 只有接口（类型）：服务由插件进程提供，用 `ctx.webServer`，不能 `new` 或 `instanceof` |
| `@deepseek-ai/dsh-host-webserver#default` | 不再提供 |  | 用 `ctx.webServer`；类型是 `@ftai/plugin-sdk/host` 的 `WebServer` |
| `ctx.connection` | 同名同形 | `ctx.connection` | 宿主一半：`/api` 下的精确路由（`fetch.register`）、放行（`requestRejection`、`admit`）与令牌换浏览器会话，关同 0.12（Host 是本机回环、不跨站、来源相同，再要已登录）。已登录指应用自己的页面（宿主加的 `x-ftai-web-client: app`）或换到的浏览器会话。0.12 界面的 RPC 通道（`rpc`）不提供 |
| `ctx.connection.fetch` | 同名同形 | `ctx.connection` |  |
| `ctx.connection.requestRejection` | 同名同形 | `ctx.connection` |  |
| `ctx.connection.admit` | 同名同形 | `ctx.connection` |  |
| `ctx.connection.authorizeIndex` | 同名同形 | `ctx.connection` | FtAi 没有网页版界面：`/` 鉴权通过之后交给 `ctx.webServer` 的兜底，没有兜底时 404 |
| `ctx.connection.authenticatedUrl` | 形状有变 | `ctx.connection` | 令牌与签名的密钥只在这次启动里：换到的浏览器会话重启后失效（0.12 可以跨重启） |
| `ctx.connection.createSharedFetchHandler` | 同名同形 | `ctx.connection` | 只认 `fetch.register` 登记的精确路由 |
| `ctx.connection.operator` | 形状有变 | `ctx.connection` | 只有 `id`（`operator`）、`ctx` 与 `dispose`。dsh 0.2.1-rc.4 起没有 `operator`，换成 `browserPeer`、`createPeer`、`admitConnection`，这里不提供这三个 |
| `ctx.connection.rpc` | 不再提供 |  | 0.12 界面的 RPC 通道：FtAi 的界面一半调宿主一半写成 remote（`TypertRemoteService`，插件契约「前后端通信」） |
| `connection/request` | 同名同形 | `connection/request` |  |
| `@deepseek-ai/dsh-client-connection#API_PATH` | 同名同形 | `@ftai/plugin-sdk/host#API_PATH` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionFetchRoute` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionFetchRoute` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionFetchMethod` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionFetchMethod` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionFetchHandler` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionFetchHandler` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionRequestBodyMode` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionRequestBodyMode` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionRequestRejection` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionRequestRejection` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionTrustRequest` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionTrustRequest` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionIndexRequest` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionIndexRequest` |  |
| `@deepseek-ai/dsh-client-connection#ConnectionIndexResponse` | 同名同形 | `@ftai/plugin-sdk/host#ConnectionIndexResponse` |  |
| `@deepseek-ai/dsh-client-connection#HostConnectionFetch` | 同名同形 | `@ftai/plugin-sdk/host#HostConnectionFetch` |  |
| `@deepseek-ai/dsh-client-connection#HostConnectionHandle` | 同名同形 | `@ftai/plugin-sdk/host#HostConnection` |  |
| `@deepseek-ai/dsh-client-connection#PeerAdmission` | 同名同形 | `@ftai/plugin-sdk/host#PeerAdmission` |  |
| `@deepseek-ai/dsh-client-connection#PeerScope` | 同名同形 | `@ftai/plugin-sdk/host#PeerScope` |  |
| `@deepseek-ai/dsh-client-connection#clientRequestSchema` | 不再提供 |  | 0.12 界面 RPC 的请求格式，随 `ctx.connection.rpc` 不提供 |
| `ctx.dshHomePath` | 不再提供 |  | 宿主数据目录的根不给插件。插件自己的文件放 `ctx.localInstall.dataDir`（用户的数据，卸载时默认留下）或 `cacheDir`（能重新下载的内容，插件没在运行时宿主可能清空，卸载时删掉），都是同步读的绝对路径，用时自己建；小块数据用 `ctx.storageDomain`，配置用 `ctx.settings`，读会话用 `ctx.sessions` |
| `@deepseek-ai/dsh-home-paths#dshHomePath` | 不再提供 |  | 宿主数据目录的根不给插件。插件自己的文件放 `ctx.localInstall.dataDir`（用户的数据，卸载时默认留下）或 `cacheDir`（能重新下载的内容，插件没在运行时宿主可能清空，卸载时删掉），都是同步读的绝对路径，用时自己建；小块数据用 `ctx.storageDomain`，配置用 `ctx.settings`，读会话用 `ctx.sessions` |
| `@deepseek-ai/dsh-home-paths#dshCachePath` | 不再提供 |  | 宿主数据目录的根不给插件。插件自己的文件放 `ctx.localInstall.dataDir`（用户的数据，卸载时默认留下）或 `cacheDir`（能重新下载的内容，插件没在运行时宿主可能清空，卸载时删掉），都是同步读的绝对路径，用时自己建；小块数据用 `ctx.storageDomain`，配置用 `ctx.settings`，读会话用 `ctx.sessions` |
| `@deepseek-ai/dsh-home-paths#resolveDshHome` | 不再提供 |  | 宿主数据目录的根不给插件。插件自己的文件放 `ctx.localInstall.dataDir`（用户的数据，卸载时默认留下）或 `cacheDir`（能重新下载的内容，插件没在运行时宿主可能清空，卸载时删掉），都是同步读的绝对路径，用时自己建；小块数据用 `ctx.storageDomain`，配置用 `ctx.settings`，读会话用 `ctx.sessions` |
| `@deepseek-ai/dsh-home-paths#defaultDshHome` | 不再提供 |  | 宿主数据目录的根不给插件。插件自己的文件放 `ctx.localInstall.dataDir`（用户的数据，卸载时默认留下）或 `cacheDir`（能重新下载的内容，插件没在运行时宿主可能清空，卸载时删掉），都是同步读的绝对路径，用时自己建；小块数据用 `ctx.storageDomain`，配置用 `ctx.settings`，读会话用 `ctx.sessions` |
| `ctx.sessionQuery` | 形状有变 | `ctx.sessionQuery` | 只有 `listSessions()`、`readSession()`、`readTitle()`、`observeSession()`，要声明 `sessions.history`。`readSession()` 给日志原文，没跑完的最后一轮不补收尾事件；`observeSession()` 只支持 `projectionMode: 'none'`，没有 `projections`（投影用 `ctx.sessionProjections`）。检索、过滤、血缘追踪、`listEvents()`、`readEvent()`、`readSurface()` 不提供：要事件就整本读，模型此刻看到的用会话句柄的 `readSurface()` |
| `ctx.sessionProjectionCache` | 形状有变 | `ctx.sessionProjectionCache` | 与 `ctx.sessionPersistence` 一起提供：`cachedSnapshot(header, keys)`、`coldSnapshot(header, inheritedEventCount, events)` 同 0.12，续折用已注册的 `ctx.sessionProjections`；缓存存在调用方插件自己的缓存目录，不是宿主的表，没有 `write`、`hydratePrepared`、`requireTable`（直接读写 `session_projcache` 表的要去掉）。`cachedPredecessorTitle` 总是 undefined |
| `ctx.remote` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供。插件后端的服务继承 SDK 的 `TypertRemoteService` 即挂上 remote 命名空间；界面一半照旧用 `ctx.remote` |
| `ctx.agentTeams` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.authorization` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.browserUse` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.claudeCodeMods` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.computerUse` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.configEditor` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.cordisInspect` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.credentialsController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.deepseekAccount` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.deepseekLlmApiExtensions` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.directoryPicker` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.directoryPickerController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.dynamicCordisRunner` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.fileReferences` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.hmr` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.inspector` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.jobController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.launchEnvironment` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.launcherSessionQueryPath` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.lsp` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.messageFeedback` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.officeToPdf` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.otel` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.pluginManager` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.pluginPackages` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.profileContext` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.ptcRuntime` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionFeedback` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionFileReferences` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionLogDownload` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionReferenceResolver` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionSkillCatalog` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionTelemetry` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.sessionTitle` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.settingsController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.shellEnv` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.speechController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.speechToText` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.spillStore` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.subagentModelSelection` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.terminalController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.terminals` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.tokenMeter` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.toolResultPruner` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.typertGateway` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.webTerminals` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.webhookRuntime` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.workspaceChanges` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.workspaceController` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.workspaceFiles` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.workspaces` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.productTelemetry` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.ssh` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.timer` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.translator` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.worktrees` | 宿主尚未提供 |  | 没有排期：不在补齐接口的 255 项之内，宿主没有提供 |
| `ctx.chatFileMentions` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.clientModules` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.commandUi` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.configForms` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.conversation` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.documentPreviews` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.feedbackUi` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.fileUpload` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.fileUploads` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.inputTriggers` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.layout` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.locale` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.modelDirectories` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.modules` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.pluginNavigation` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.pluginRegistryProbe` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.productAnalytics` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.resources` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.settingsSchema` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.shortcuts` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.sidebarRight` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.sidebarRightTabs` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.slots` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.theme` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.uiConversation` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.uiRenderer` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.uiSession` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.uiWorkspace` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.userQuestionPanels` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.cotTranslation` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.actionCards` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.apiProxy` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.codeRuntime` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.cuaAccess` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.e2b` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.forge` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.forgeSession` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.headlessStartup` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.invariants` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.liveshareShares` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.pluginMarket` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.pluginRecommendations` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.remoteAccess` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.sessionLogDeepSeek` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.webApp` | 宿主尚未提供 |  | 没有排期：dsh 其他版本里的服务（0.12 没有），宿主没有提供 |
| `ctx.appShell` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.contextMenus` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.conversationEvents` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.conversationViews` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.fileActions` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.fileDrag` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.forgePanel` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.pluginChanges` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `ctx.settingsScope` | 宿主尚未提供 |  | 没有排期：0.12 界面一侧的服务。插件界面一半用 `@ftai/plugin-sdk/app` 与 `/features`；插件后端给界面的接口写成 remote（插件契约「前后端通信」） |
| `@deepseek-ai/cordis#Context` | 同名同形 | `cordis#Context` | 上游 cordis；模块扩充的目标随之改为 `cordis` |
| `ctx.root` | 形状有变 |  | cordis 4.0.0-rc.12 的 `ctx` 上没有 `root` 属性，读取会抛错：改用 `ctx[Context.root]`（`Context` 要按值从 `cordis` 引入，不能是 `import type`） |
| `@deepseek-ai/dsh-tools#defineTool` | 同名同形 | `@ftai/plugin-sdk/host#defineTool` | 参数与结果的类型照旧由 `parameters`、`output.schema` 推出；`output.render` 只给文本块与图片块（`ToolContent`，图片放 `ctx.attachments.saveImages` 得到的引用） |
| `@deepseek-ai/dsh-tools#ToolDefinition` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 不再有 `projectContent`、`presentationMeta`、`deferLoading`；`isConcurrencySafe`、`finalizeContent`、`presentCall`、`presentResult` 跨进程调用，都可以是异步的，宿主等它们有上限 |
| `@deepseek-ai/dsh-tools#ToolDefinition.output` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 必填，只有 `schema` 与 `render`；结果按 `schema` 校验，失败记作 `INVALID_TOOL_OUTPUT`；`presentationMeta` 不再有，用 `presentResult` |
| `@deepseek-ai/dsh-tools#ToolDefinition.execute` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 第二个参数是调用的句柄 `ToolRunContext`，见它的各行 |
| `@deepseek-ai/dsh-tools#ToolDefinition.projectContent` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 并入 `output.render(args, value)`，回退分支改为返回占位文本块 |
| `@deepseek-ai/dsh-tools#ToolDefinition.finalizeContent` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 覆盖拒绝、超时、取消的结果。可以是异步的；抛错或超时（30 秒，这一轮已取消时 2 秒）时结果换成固定的失败文本，不回退到原文 |
| `@deepseek-ai/dsh-tools#ToolDefinition.timeoutMs` | 同名同形 | `@ftai/plugin-sdk/host#ToolDefinition` | 到时记作 `TOOL_TIMEOUT`，`exec.signal` 随之触发；`tools/execute` 的监听者也算在内。宿主丢掉这次调用，不等工具体结束 |
| `@deepseek-ai/dsh-tools#ToolDefinition.isConcurrencySafe` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 常量或函数都行。函数形式每次按参数跨进程问一次，超时（5 秒）、抛错、崩溃或不是 `true` 都按独占 |
| `@deepseek-ai/dsh-tools#ToolDefinition.presentCall` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 执行时调用一次，结论记成插件记录，回放不再调用；最多等 2 秒，等不到或抛错时按默认卡片。界面现在只用 `title`，其余卡片按通用卡片显示 |
| `@deepseek-ai/dsh-tools#ToolDefinition.presentResult` | 形状有变 | `@ftai/plugin-sdk/host#ToolDefinition` | 同 `presentCall`。界面现在只用 `title`、通用卡片的 `content` 与终端卡片的 `output` |
| `@deepseek-ai/dsh-tools#ToolExecution` | 形状有变 | `@ftai/plugin-sdk/host#ToolExecution` | 工具调用的句柄：`token`、`callId`、`name`、`arguments`、`agent`、`signal`；这一步用的模型在 `exec.model`（`{ provider, model }`），不再读 `agent.session.requestHeader().config` |
| `@deepseek-ai/dsh-tools#ToolRunContext` | 形状有变 | `@ftai/plugin-sdk/host#ToolRunContext` | 同 SDK 的 `ToolExecution`；缺的成员见 `ToolRunContext.*` 各行 |
| `@deepseek-ai/dsh-tools#ToolRunContext.token` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` | 字符串，不是 symbol 品牌 |
| `@deepseek-ai/dsh-tools#ToolRunContext.callId` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` | 字符串，不是品牌类型 |
| `@deepseek-ai/dsh-tools#ToolRunContext.name` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` |  |
| `@deepseek-ai/dsh-tools#ToolRunContext.arguments` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` |  |
| `@deepseek-ai/dsh-tools#ToolRunContext.agent` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` | 总是有，不用判空；是 agent 的句柄 |
| `@deepseek-ai/dsh-tools#ToolRunContext.signal` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` |  |
| `@deepseek-ai/dsh-tools#ToolRunContext.deferContext` | 形状有变 | `@ftai/plugin-sdk/host#ToolRunContext` | `source.kind` 不能是 `user`（抛错）；其余的来源写进会话时统一成 `{ kind: 'tool-jobs', form: 'notice', summary }`（会话格式冻结），原来的 `kind` 留在摘要里；图片与文件要在附件存储里 |
| `@deepseek-ai/dsh-tools#ToolRunContext.concludeTurn` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` | 同 0.12：这次调用成功时，这一批结果都记下之后结束这一轮，同一条回复里的其他调用照常跑完 |
| `@deepseek-ai/dsh-tools#ToolRunContext.rootCallId` | 同名同形 | `@ftai/plugin-sdk/host#ToolRunContext` | 模型发起的调用等于 `callId`，经 `ctx.tools.execute` 嵌套的调用是传的值 |
| `@deepseek-ai/dsh-tools#ToolExecutionResult` | 形状有变 | `@ftai/plugin-sdk/host#ToolExecutionResult` | `value` 是可选的（核心工具没有）；`content` 只有文本与图片 |
| `@deepseek-ai/dsh-tools#ToolExecutionSuccess` | 形状有变 | `@ftai/plugin-sdk/host#ToolExecutionSuccess` | 同 `ToolExecutionResult` |
| `@deepseek-ai/dsh-tools#ToolExecutionFailure` | 同名同形 | `@ftai/plugin-sdk/host#ToolExecutionFailure` |  |
| `@deepseek-ai/dsh-tools#ToolFailure` | 同名同形 | `@ftai/plugin-sdk/host#ToolFailure` |  |
| `@deepseek-ai/dsh-tools#PostToolDecision` | 同名同形 | `@ftai/plugin-sdk/host#PostToolDecision` |  |
| `@deepseek-ai/dsh-tools#ToolGuard` | 同名同形 | `@ftai/plugin-sdk/host#ToolGuard` | 多了异步的写法 |
| `@deepseek-ai/dsh-tools#ToolExecutionInput` | 形状有变 | `@ftai/plugin-sdk/host#ToolExecutionInput` | `agent` 必填；没有 `parent`、`schema`（脚本运行时尚未提供） |
| `@deepseek-ai/dsh-tools#ToolExecutionMode` | 同名同形 | `@ftai/plugin-sdk/host#ToolExecutionMode` |  |
| `@deepseek-ai/dsh-tools#ToolDispatchExecution` | 同名同形 | `@ftai/plugin-sdk/host#ToolDispatchExecution` |  |
| `@deepseek-ai/dsh-tools#ToolCallView` | 同名同形 | `@ftai/plugin-sdk/host#ToolCallView` |  |
| `@deepseek-ai/dsh-tools#ToolResultView` | 同名同形 | `@ftai/plugin-sdk/host#ToolResultView` |  |
| `@deepseek-ai/dsh-tools#ToolRunContext.schema` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `@deepseek-ai/dsh-tools#ToolRunContext.parent` | 宿主尚未提供 |  | 尚未提供：脚本运行时（Code mode、`run_code`） |
| `@deepseek-ai/dsh-session#appendPluginRecord` | 形状有变 | `@ftai/plugin-sdk/host#appendPluginRecord` | 返回 Promise（记录的 seq），加 `await`；兑现时本进程的会话投影已经读到它 |
| `@deepseek-ai/dsh-session#pluginRecordOf` | 同名同形 | `@ftai/plugin-sdk/host#pluginRecordOf` |  |
| `@deepseek-ai/dsh-session/types#SessionEvent` | 同名同形 | `@ftai/plugin-sdk/host#SessionEvent` | 会话文件里的 v4 行，按 `type` 收窄 `data` |
| `@deepseek-ai/dsh-session/types#SessionEventMap` | 同名同形 | `@ftai/plugin-sdk/host#SessionEventMap` |  |
| `@deepseek-ai/dsh-session/types#SessionEventType` | 同名同形 | `@ftai/plugin-sdk/host#SessionEventType` |  |
| `@deepseek-ai/dsh-session/types#PluginRecordType` | 同名同形 | `@ftai/plugin-sdk/host#PluginRecordType` |  |
| `@deepseek-ai/dsh-session/types#TurnEndReason` | 同名同形 | `@ftai/plugin-sdk/host#TurnEndReason` |  |
| `@deepseek-ai/dsh-session/types#TurnEndReasonMap` | 同名同形 | `@ftai/plugin-sdk/host#TurnEndReasonMap` |  |
| `assistant/chunk` | 形状有变 | `agent/assistant-stream` | 会话格式 v4 没有这种事件，`session/event` 收不到：边生成边读用 `agent/assistant-stream` 的 `chunk` 帧；落盘的结果看 `assistant/message` |
| `@deepseek-ai/dsh-llm#TokenUsage` | 同名同形 | `@ftai/plugin-sdk/host#TokenUsage` |  |
| `@deepseek-ai/dsh-llm#LlmFailure` | 同名同形 | `@ftai/plugin-sdk/host#LlmFailure` |  |
| `@deepseek-ai/dsh-llm#ReasoningEffortId` | 同名同形 | `@ftai/plugin-sdk/host#ReasoningEffortId` | 就是字符串：`ReasoningEffortId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-llm#SystemMessage` | 同名同形 | `@ftai/plugin-sdk/host#SystemMessage` |  |
| `@deepseek-ai/dsh-llm#AssistantMessage` | 同名同形 | `@ftai/plugin-sdk/host#AssistantMessage` |  |
| `@deepseek-ai/dsh-llm#ToolResultMessage` | 同名同形 | `@ftai/plugin-sdk/host#ToolResultMessage` |  |
| `@deepseek-ai/dsh-llm#AssistantStreamRecord` | 同名同形 | `@ftai/plugin-sdk/host#AssistantStreamRecord` |  |
| `@deepseek-ai/dsh-agent#installModelSelection` | 不再提供 |  | 一个 agent 的模型由 `ctx.agents.create`、`resume` 的 `agentOptions` 定，去掉这个调用；中途要换用 `agent/request` |
| `@deepseek-ai/dsh-agent#ModelSelectionRef` | 不再提供 |  | 用 `agentOptions`，见 `installModelSelection` 一行 |
| `@deepseek-ai/dsh-agent#ModelSelection` | 不再提供 |  | 用 `AgentOptions`，见 `installModelSelection` 一行 |
| `@deepseek-ai/dsh-cmdline#parseCmdline` | 同名同形 | `@ftai/plugin-sdk/host#parseCmdline` | 插件带自己的 commander。外部进程按命令行拉起用 `ftai app --profile <名> -- <参数>`（0.12 的 `dsh --profile x <参数>`） |
| `@deepseek-ai/dsh-cmdline#exitOnStdinEnd` | 同名同形 | `@ftai/plugin-sdk/host#exitOnStdinEnd` | `ftai app` 把它的 stdin、stdout 接给插件，`process.stdin`、`process.stdout` 照用；`console.log` 走 stderr，不混进应用的协议 |
| `ctx.cmdlineArgs` | 同名同形 | `ctx.cmdlineArgs` | 应用自己启动时是空列表。外部进程按命令行拉起用 `ftai app --profile <名> -- <参数>`（0.12 的 `dsh --profile x <参数>`） |
| `ctx.appExit` | 形状有变 | `ctx.appExit` | 只有 `ftai app` 起的才退出；在用户的应用里只记日志，不关应用 |
| `ctx.appReady` | 形状有变 | `ctx.appReady` | `ftai app` 起时要全部插件加载起来才跑；用户的应用里一个第三方插件失败不影响别的插件，照样跑 |
| `@deepseek-ai/dsh-session/types#SessionId` | 同名同形 | `@ftai/plugin-sdk/host#SessionId` | 就是字符串：`SessionId(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-session/types#SessionHeader` | 形状有变 | `@ftai/plugin-sdk/host#SessionHeader` | 投影的 `init` 与句柄的 `header` 只有 `cwd`；完整的会话头是 `SessionLogHeader`，用 `await session.readHeader()` 读 |
| `@deepseek-ai/dsh-session/types#PluginRecordMap` | 同名同形 | `@ftai/plugin-sdk/host#PluginRecordMap` | 模块扩充的目标改为 `@ftai/plugin-sdk/host` |
| `@deepseek-ai/dsh-session-projection/types#SessionProjectionMap` | 同名同形 | `@ftai/plugin-sdk/host#SessionProjectionMap` | 模块扩充的目标改为 `@ftai/plugin-sdk/host`；视图经插件自己的 remote 交给界面 |
| `@deepseek-ai/dsh-session-projection/types#SessionProjectionStateMap` | 同名同形 | `@ftai/plugin-sdk/host#SessionProjectionStateMap` | 模块扩充的目标改为 `@ftai/plugin-sdk/host` |
| `@deepseek-ai/dsh-session-log-export#flushLiveSessionLog` | 不再提供 |  | 去掉：宿主的会话写入同步落盘，`ctx.sessionLog.read()` 读到的已包含刚发生的事件 |
| `@deepseek-ai/dsh-session-log-export#readSessionLogText` | 形状有变 | `ctx.sessionLog` | 内部 SDK，只给一方插件：`await ctx.sessionLog.read(sessionId)`，参数是会话 id 字符串，没有这个会话时为 null（不是 undefined） |
| `@deepseek-ai/dsh-typert-protocol#TypertRemoteService` | 同名同形 | `@ftai/plugin-sdk/host#TypertRemoteService` | 服务名就是 remote 命名空间；服务类要从包的入口导出（`ftai-plugin-remote` 引用它生成前端的类型） |
| `@deepseek-ai/dsh-typert-protocol#Remote` | 同名同形 | `@ftai/plugin-sdk/host#Remote` | `@Remote`、`@Remote('名字')`、`@Remote({ mode: 'stream' })` 照旧；宿主另传最后一个参数 `signal`。dsh 0.2.1-rc.4 起的 `@Remote({ name, mode })` 照旧，`name` 是调用名；`resources` 不支持，写了生成 remote 产物（`ftai-plugin-remote`）与加载时都报错 |
| `@deepseek-ai/dsh-typert-protocol#RemoteError` | 同名同形 | `@ftai/plugin-sdk/host#RemoteError` | 错误码登记在 `@ftai/plugin-sdk/host` 的 `RemoteErrorDetailsMap`；插件前端的结果类型（`@ftai/plugin-sdk/remote`）沿用同一张表，不用另行扩充 |
| `@deepseek-ai/dsh-typert-protocol#RemoteScope` | 不再提供 |  | 与会话相关的方法直接收 `sessionId` 字符串 |
| `@deepseek-ai/dsh-llm#BlockAssembler` | 形状有变 | `@ftai/plugin-sdk/host#BlockAssembler` | 拼法同 0.12（单测逐项比对）；`message()` 给的是可以放回 `messages` 的回复，没有 `id` |
| `@deepseek-ai/dsh-llm#ContentBlock` | 形状有变 | `@ftai/plugin-sdk/host#ContentBlock` | 只有文本、推理、图片、文件与工具调用块（没有工具增减块）；图片块没有 `offloaded` |
| `@deepseek-ai/dsh-llm#GenerateOptions` | 形状有变 | `@ftai/plugin-sdk/host#GenerateOptions` | 没有 `toolHistory`（路由都按完整声明发）；`messages` 没有 developer；工具声明没有 `deferLoading`。`llm/stream` 的监听者收的是 `LlmStreamOptions`，不要标成这个类型 |
| `@deepseek-ai/dsh-llm#StreamChunk` | 形状有变 | `@ftai/plugin-sdk/host#StreamChunk` | 同会话格式 v4 的 `StreamChunk`；`agent/assistant-stream` 的一帧是 `StreamFrame`，其中的 `chunk` 也是它（类型是 JSON 对象），没有监听者与适配器时 `finish` 不带 `replayState` |
| `@deepseek-ai/dsh-fs#FsError` | 同名同形 | `@ftai/plugin-sdk/host#FsError` | 错误码同 0.12（`FS_TOO_LARGE` 等），`instanceof FsError` 照旧 |
| `@deepseek-ai/dsh-fs#FsTarget` | 同名同形 | `@ftai/plugin-sdk/host#FsTarget` | `targetKey` 是普通字符串，不是品牌类型 |
| `@deepseek-ai/dsh-attachment#ImageAttachmentRef` | 同名同形 | `@ftai/plugin-sdk/host#ImageAttachmentRef` | `attachmentId` 是普通字符串，不是品牌类型 |
| `@deepseek-ai/dsh-sandbox#SandboxExecutionPolicy` | 同名同形 | `@ftai/plugin-sdk/host#SandboxExecutionPolicy` | `ctx.sandboxPolicy.resolve()` 的结果；要写文件仍用 `ctx.fs.writeBytes`，由宿主围住 |
| `@deepseek-ai/dsh-sandbox#SandboxMode` | 同名同形 | `@ftai/plugin-sdk/host#SandboxMode` |  |
| `@deepseek-ai/dsh-sandbox#SANDBOX_UNAVAILABLE` | 同名同形 | `@ftai/plugin-sdk/host#SANDBOX_UNAVAILABLE` |  |
| `@deepseek-ai/dsh-sandbox#SandboxUnavailableError` | 形状有变 | `@ftai/plugin-sdk/host#SandboxUnavailableError` | 由宿主抛出；构造参数是说明文字，不是 `(mode, detail)` |
| `@deepseek-ai/dsh-sandbox#ESCALATION_TARGETS` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox#approveEscalation` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox#escalationHintMarker` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox#sandboxDenialMarker` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox#sandboxPermissionsDescription` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox#validateEscalationArgs` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox#writableRoots` | 不再提供 |  | 插件不自己围沙箱：写二进制用 `ctx.fs.writeBytes`，宿主按这次工具调用所在会话的沙箱围住，越界时报 `FS_SANDBOX_DENIED`，说明就是给模型看的；工具要为写入申请提权（`sandbox_permissions`）时在定义里写 `sandboxEscalation: true`（见 `ctx.tools` 一行） |
| `@deepseek-ai/dsh-sandbox-policy#SandboxPolicyService` | 形状有变 | `@ftai/plugin-sdk/host#SandboxPolicyService` | 只读：`await ctx.sandboxPolicy.resolve({ sessionId, execution })`（`session` 换成会话 id；`execution` 是进行中工具调用的句柄，同 `ctx.fs`，读这次调用定下的模式）、`overrideOf(sessionId)`、`defaultMode()`、`workspaceRoot()`，都是 Promise。不收调用方传入的模式（`mode` 报 `invalid_params`）；写文件用 `ctx.fs.writeBytes`，跑命令用 `ctx.shell`，宿主围住 |
| `@deepseek-ai/schemastery#default` | 同名同形 | `@deepseek-ai/schemastery#default` | import 不用改：插件自己没装这个包时，插件进程用自带的一份（3.18.5，同 0.12.5 的 3.18.5-alpha.1 一代）。cordis 经 standard schema 的 `~standard` 校验 `Config`。第三方插件的配置来自它的配置文档（`ctx.settings`），文档不存在时按 `{}` 校验：没有默认值的字段要先写进文档，否则加载失败；`ctx.settings.describe()` 的 `schema` 是 JSON Schema，schemastery 写的 `Config` 投不出，不给这个字段 |
| `@deepseek-ai/dsh-llm#LlmError` | 同名同形 | `@ftai/plugin-sdk/host#LlmError` |  |
| `@deepseek-ai/dsh-llm#RequestMessage` | 形状有变 | `@ftai/plugin-sdk/host#RequestMessage` | `source` 可能没有：协议层用不到的请求消息不带它 |
| `@deepseek-ai/cordis#FiberState` | 形状有变 | `@ftai/plugin-sdk/host#FiberState` | 从 `@ftai/plugin-sdk/host` 引入：上游是 `const enum`，`verbatimModuleSyntax` 下直接用报 TS2748 |
| `loader/volatile-update` | 形状有变 | `settings/document-updated` | schemastery 的 `.volatile()` 字段照旧可以 `.get()`，但配置改了就整个插件重新加载、不就地换值，也不发这个事件。不想重新加载：`ctx.settings.configure({ auto: false })`，在 `settings/document-updated` 里 `ctx.settings.describe()` 读新值 |
| `@deepseek-ai/dsh-llm#ImageBlock` | 同名同形 | `@ftai/plugin-sdk/host#ImageBlock` |  |
| `@deepseek-ai/dsh-llm#FinishReason` | 同名同形 | `@ftai/plugin-sdk/host#FinishReason` |  |
| `@deepseek-ai/dsh-llm#ToolSchema` | 同名同形 | `@ftai/plugin-sdk/host#ToolSchema` |  |
| `@deepseek-ai/dsh-llm#LlmModelInfo` | 同名同形 | `@ftai/plugin-sdk/host#LlmModelInfo` |  |
| `@deepseek-ai/dsh-llm#LlmResolvedModelInfo` | 同名同形 | `@ftai/plugin-sdk/host#LlmResolvedModelInfo` |  |
| `@deepseek-ai/dsh-llm#MessageSource` | 同名同形 | `@ftai/plugin-sdk/host#MessageSource` |  |
| `@deepseek-ai/dsh-llm#MessageSourceMap` | 同名同形 | `@ftai/plugin-sdk/host#MessageSourceMap` |  |
| `@deepseek-ai/dsh-llm#ContextFormed` | 同名同形 | `@ftai/plugin-sdk/host#ContextFormed` |  |
| `@deepseek-ai/dsh-llm#Message` | 同名同形 | `@ftai/plugin-sdk/host#SessionMessage` |  |
| `@deepseek-ai/dsh-tools#GenericCallView` | 同名同形 | `@ftai/plugin-sdk/host#GenericCallView` |  |
| `@deepseek-ai/dsh-tools#DiffCallView` | 同名同形 | `@ftai/plugin-sdk/host#DiffCallView` |  |
| `@deepseek-ai/dsh-tools#DiffResultView` | 同名同形 | `@ftai/plugin-sdk/host#DiffResultView` |  |
| `@deepseek-ai/dsh-tools#FileDiff` | 同名同形 | `@ftai/plugin-sdk/host#FileDiff` |  |
| `@deepseek-ai/dsh-tools#ReadResultView` | 同名同形 | `@ftai/plugin-sdk/host#ReadResultView` |  |
| `@deepseek-ai/dsh-tools#SearchResultView` | 同名同形 | `@ftai/plugin-sdk/host#SearchResultView` |  |
| `@deepseek-ai/dsh-tools#SearchFileMatches` | 同名同形 | `@ftai/plugin-sdk/host#SearchFileMatches` |  |
| `@deepseek-ai/dsh-tools#SearchLineMatch` | 同名同形 | `@ftai/plugin-sdk/host#SearchLineMatch` |  |
| `@deepseek-ai/dsh-tools#WebSearchResultView` | 同名同形 | `@ftai/plugin-sdk/host#WebSearchResultView` |  |
| `@deepseek-ai/dsh-tools#WebFetchResultView` | 同名同形 | `@ftai/plugin-sdk/host#WebFetchResultView` |  |
| `@deepseek-ai/dsh-tools#WebSource` | 同名同形 | `@ftai/plugin-sdk/host#WebSource` |  |
| `@deepseek-ai/dsh-tools#PreToolDecision` | 同名同形 | `@ftai/plugin-sdk/host#PreToolDecision` |  |
| `@deepseek-ai/dsh-util-values#JsonValue` | 同名同形 | `@ftai/plugin-sdk/host#JsonValue` |  |
| `@deepseek-ai/dsh-session#UserMessage` | 同名同形 | `@ftai/plugin-sdk/host#UserMessage` |  |
| `@deepseek-ai/dsh-session#SessionMessageProjection` | 同名同形 | `@ftai/plugin-sdk/host#SessionMessageProjection` |  |
| `@deepseek-ai/dsh-session#Session` | 形状有变 | `@ftai/plugin-sdk/host#SessionHandle` | `SessionHandle`：读取都是异步的（`readHeader`、`readEvents`、`readSeq`、`readSurface`），写入只收 `plugin:*`（见各 `Session.*` 行） |
| `@deepseek-ai/dsh-session#SessionSeq` | 同名同形 | `@ftai/plugin-sdk/host#SessionSeq` | 就是数字：`SessionSeq(...)` 包装由 codemod 去掉 |
| `@deepseek-ai/dsh-session#OptionalSessionSeq` | 同名同形 | `@ftai/plugin-sdk/host#OptionalSessionSeq` |  |
| `@deepseek-ai/dsh-attachment#ImageMediaType` | 同名同形 | `@ftai/plugin-sdk/host#ImageMediaType` |  |
| `@deepseek-ai/dsh-attachment#ImageRequestTarget` | 同名同形 | `@ftai/plugin-sdk/host#ImageRequestTarget` |  |
| `@deepseek-ai/dsh-attachment#RequestImageAttachment` | 同名同形 | `@ftai/plugin-sdk/host#RequestImageAttachment` |  |
| `@deepseek-ai/dsh-attachment#FileAttachmentRef` | 同名同形 | `@ftai/plugin-sdk/host#FileAttachmentRef` |  |
| `@deepseek-ai/dsh-attachment#AttachmentError` | 同名同形 | `@ftai/plugin-sdk/host#AttachmentError` |  |
| `@deepseek-ai/dsh-session-projection#ProjectionDefinition` | 同名同形 | `@ftai/plugin-sdk/host#ProjectionDefinition` |  |
| `@deepseek-ai/dsh-session-projection#ProjectionSnapshot` | 同名同形 | `@ftai/plugin-sdk/host#ProjectionSnapshot` |  |
| `@deepseek-ai/dsh-session-projection#ProjectionCheckpoint` | 同名同形 | `@ftai/plugin-sdk/host#ProjectionCheckpoint` |  |
| `@deepseek-ai/dsh-fs#FsInfo` | 同名同形 | `@ftai/plugin-sdk/host#FsInfo` |  |
| `@deepseek-ai/dsh-fs#FsPathInfo` | 同名同形 | `@ftai/plugin-sdk/host#FsPathInfo` |  |
| `@deepseek-ai/dsh-fs#FsDirEntry` | 同名同形 | `@ftai/plugin-sdk/host#FsDirEntry` |  |
| `@deepseek-ai/dsh-fs#FsObservation` | 同名同形 | `@ftai/plugin-sdk/host#FsObservation` |  |
| `@deepseek-ai/dsh-fs#FsWriteIntent` | 同名同形 | `@ftai/plugin-sdk/host#FsWriteIntent` |  |
| `@deepseek-ai/dsh-fs#FsVersion` | 同名同形 | `@ftai/plugin-sdk/host#FsVersion` |  |
| `@deepseek-ai/dsh-agent#TurnBoundaryProjection` | 同名同形 | `@ftai/plugin-sdk/host#TurnBoundaryProjection` |  |
| `@deepseek-ai/dsh-storage#StorageError` | 同名同形 | `@ftai/plugin-sdk/host#StorageError` | 只有 `version-mismatch`、`malformed-medium`、`closed`：后端与挂载不开放 |
| `@deepseek-ai/dsh-storage-domain#defineDomain` | 同名同形 | `@ftai/plugin-sdk/host#defineDomain` | 名字只在插件自己的目录里生效，不用避开核心的域 |
| `@deepseek-ai/dsh-storage-domain#domainTable` | 同名同形 | `@ftai/plugin-sdk/host#domainTable` | 记录的 schema 同 0.12 写 zod；SDK 不依赖 zod，形状有 `parse`、`safeParse` 即可 |
| `@deepseek-ai/dsh-storage-domain#DomainError` | 同名同形 | `@ftai/plugin-sdk/host#DomainError` | `facet-unsupported` 不再有 |
| `@deepseek-ai/dsh-storage-domain#Domain` | 同名同形 | `@ftai/plugin-sdk/host#Domain` |  |
| `@deepseek-ai/dsh-storage-domain#DomainSpec` | 同名同形 | `@ftai/plugin-sdk/host#DomainSpec` |  |
| `@deepseek-ai/dsh-storage-domain#DomainChanged` | 同名同形 | `@ftai/plugin-sdk/host#DomainChanged` |  |
| `@deepseek-ai/dsh-storage-domain#KvTable` | 同名同形 | `@ftai/plugin-sdk/host#KvTable` |  |
| `@deepseek-ai/dsh-storage-domain#DomainGlobal` | 同名同形 | `@ftai/plugin-sdk/host#DomainGlobal` |  |
| `@deepseek-ai/dsh-settings#SettingsConflictError` | 同名同形 | `@ftai/plugin-sdk/host#SettingsConflictError` |  |
| `@deepseek-ai/dsh-settings#SettingsDescriptor` | 同名同形 | `@ftai/plugin-sdk/host#SettingsDescriptor` | `schema` 是 JSON Schema（0.12 是 schemastery 的 JSON），`autoGenerate` 同 `configure` 的 `auto` |
| `@deepseek-ai/dsh-settings#SettingsPathOp` | 同名同形 | `@ftai/plugin-sdk/host#SettingsPathOp` |  |
| `@deepseek-ai/dsh-settings#redactSecrets` | 不再提供 |  | 用 `ctx.settings.describe({ redactSecrets: true })` |
| `@deepseek-ai/dsh-subprocess#SubprocessHandle` | 形状有变 | `@ftai/plugin-sdk/host#SubprocessHandle` | 没有 `control` |
| `@deepseek-ai/dsh-subprocess#SubprocessSpawnSpec` | 同名同形 | `@ftai/plugin-sdk/host#SubprocessSpawnSpec` |  |
| `@deepseek-ai/dsh-subprocess#SubprocessOutcome` | 同名同形 | `@ftai/plugin-sdk/host#SubprocessOutcome` |  |
| `@deepseek-ai/dsh-subprocess#SubprocessCollect` | 同名同形 | `@ftai/plugin-sdk/host#SubprocessCollect` |  |
| `@deepseek-ai/dsh-subprocess#SubprocessExecutableNotFoundError` | 同名同形 | `@ftai/plugin-sdk/host#SubprocessExecutableNotFoundError` |  |
| `@deepseek-ai/dsh-subprocess#scrubbedParentEnv` | 不再提供 |  | `ctx.subprocess.spawn` 自己清洗环境；自己用 `child_process` 起的进程自己处理 |
| `@deepseek-ai/dsh-subprocess/control#openInheritedControlChannel` | 不再提供 |  | 没有控制通道，见 `ctx.subprocess.spawn` 一行 |
| `@deepseek-ai/dsh-typert-protocol#RemoteInvocation` | 形状有变 | `@ftai/plugin-sdk/host#RemoteCallInvocation` | 改名 `RemoteCallInvocation`，codemod 连引用一起改（`RemoteInvocation` 是宿主协议上的载荷）；形状见 `ctx.invocation` 一行 |

<!-- END GENERATED porting-table -->
