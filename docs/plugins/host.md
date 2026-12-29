---
description: 编写插件后端：入口与依赖、给模型提供工具、补充系统提示词、在工具执行前把关、代答审批与切换权限、保存会话状态、读写文件、调用模型和编写单元测试。
---

# 插件后端

插件后端决定 Agent 能做什么。它可以为模型增加工具、补充系统提示词，在工具执行前进行检查，在会话中保存状态，也可以调用模型或者接入新的模型服务。

本页以一个天气插件为例，依次介绍这些能力，对应插件契约 2.5.0。这个插件的包名是 `@acme/weather`，插件 id 是 `acme-weather`，生成项目时用 `--id` 指定。本页之外，插件后端还可以创建会话并驱动 Agent、注册 Agent 预设、读取历史会话、修改工具结果、改写系统提示词和模型输出、注册后端斜杠命令和 Skill、在沙箱中执行命令、保存自己的数据和配置，完整的清单见[宿主服务与扩展点](./reference/host-services.md)。

> [!TIP]
> **敏感接口要先声明**
>
> 从契约 2.3.0 起，拦截工具调用、代答审批、切换对话的权限等敏感接口，要在 `package.json` 的 `ftai.capabilities` 中声明后才能使用。本页在用到它们的地方都会注明，完整的说明见[能力声明与授权](./capabilities.md)。

## 运行环境

用户安装的所有插件，后端都运行在同一个 Node.js 进程中，这个进程称为插件进程。FtAi 自带的插件在另一个进程中，两边互不影响，也不能直接取用对方提供的服务。Agent 和会话由 FtAi 的核心部分管理，这部分称为宿主，插件进程通过进程间协议与它通信。这种结构决定了后端代码的三个特点：

- **读取宿主状态的操作是异步的。** 例如 `stateOf()` 和 `appendPluginRecord()` 都返回 Promise，需要 `await`。
- **事件中的对象是句柄。** 监听器收到的 Agent、会话和工具调用只提供 id 和少量字段，不能用来修改对话内容。同一个 id 总是对应同一个对象，因此可以用作 `WeakMap` 的键。
- **插件进程没有沙箱。** 后端可以使用 Node.js 的内置模块（`child_process.fork()` 除外，见[版本兼容性](./reference/compatibility.md#300未发布)），但直接使用 `node:child_process` 或 `fetch` 的操作不经过会话的沙箱，也不受用户所选权限模式的约束，这些操作的后果由插件负责。需要按会话的沙箱执行命令时，请使用 `ctx.shell`。

安装、升级或卸载任何一个插件时，FtAi 都会重启插件进程。重启期间，用户安装的插件注册的内容都会短暂失效，正在执行的工具调用会失败，但宿主继续运行，进行中的对话也不会中断。插件进程崩溃时，FtAi 同样会重启它并重新加载插件。

## 入口

后端的入口是 `src/index.ts`，编译后得到 `lib/index.js`，由 `package.json` 的 `ftai.host` 指明。后端的写法遵循 Cordis 插件框架，最简单的形式是导出 `apply` 函数：

```ts
import type {} from '@ftai/plugin-sdk/host'
import type { Context } from 'cordis'

export const name = '@acme/weather'
export const inject = ['tools']

export function apply(ctx: Context): void {
  // 在这里注册工具、提示词和监听器
}
```

插件启动时，FtAi 调用 `apply` 并传入插件的上下文 `ctx`。第一行的 `import type {}` 不产生运行时代码，作用是让 `ctx.tools`、`ctx.fs` 等服务带上类型。如果文件已经从 `@ftai/plugin-sdk/host` 引用了其他内容，就不需要这一行。

如果插件要向前端提供 [Remote 服务](./remote.md)，入口需要导出一个继承 `TypertRemoteService` 的类。这时依赖要写成类的静态字段：

```ts
import type { Context } from 'cordis'
import { TypertRemoteService } from '@ftai/plugin-sdk/host'

export class AcmeWeather extends TypertRemoteService {
  static inject = ['tools']

  constructor(ctx: Context) {
    super(ctx, 'acmeWeather')
    // 在这里注册工具、提示词和监听器
  }
}

export default AcmeWeather
```

> [!WARNING]
> **不要混用两种写法**
>
> FtAi 优先读取模块的默认导出。只要存在默认导出，具名导出的 `name`、`inject` 和 `apply` 都会被忽略。

`cordis` 和 `@ftai/plugin-sdk` 只写在 `devDependencies` 中，不能打包进产物，运行时会使用 FtAi 自带的那一份。后端用到的其他第三方库写在 `dependencies` 中，详见 [package.json](./reference/manifest.md#依赖)。

> [!TIP]
> **写过 DeepSeek Harness 插件？**
>
> 后端的写法与 DeepSeek Harness 相近，但有几处关键的不同：宿主接口全部来自 `@ftai/plugin-sdk/host`，FtAi 不读取 `cordis.patch.yml`，插件的配置来自它自己的配置文档（`ctx.settings`），读取宿主状态都是异步的，事件中的对象都是句柄。详见 [DeepSeek Harness 插件的兼容与迁移](./deepseek-harness.md)。

### 声明依赖的服务

`inject` 列出插件要使用的服务。这些服务全部就绪后，插件才会启动；其中任何一个消失时，插件随之停止，等服务恢复后再重新启动。可用的服务见[服务清单](./reference/host-services.md#服务清单)。

如果只有部分功能需要某个服务，可以不把它写进 `inject`，改用 `ctx.inject()`。回调中的 `inner` 是一个子上下文：服务可用时回调才会执行，服务消失时，回调中注册的内容会自动注销。

```ts
ctx.inject(['llm'], (inner) => {
  inner.llm.registerRoute(route, credentials)
})
```

> [!WARNING]
> **写错服务名时不会报错**
>
> `inject` 中出现不存在的服务名时，FtAi 会认为它可能由其他插件提供，于是插件一直处于等待状态，也不会报错。提供 Remote 服务不需要注入任何服务，不要写 `pluginRemote`，否则插件会一直等待。使用会话投影时应写 `sessionProjections`，`sessions` 是另一个服务。

### 清理资源

用户随时可能停用、卸载或升级插件。通过 `ctx` 完成的注册都会在这时自动注销，包括 `ctx.on()`、`ctx.tools.register()`、`ctx.systemPrompt.section()`、`ctx.sessionProjections.register()` 和 `ctx.llm.registerRoute()`，你不需要保存它们返回的函数。

定时器、网络连接这类 FtAi 无法感知的资源，要放进 `ctx.effect()` 并返回清理函数。第二个参数是资源的名称，便于调试：

```ts
ctx.effect(() => {
  const timer = setInterval(refreshCache, 60_000)
  return () => clearInterval(timer)
}, 'acme-weather: refresh cache')
```

清理函数可以是异步的。插件停用或卸载时，宿主最多等待 20 秒让它完成，例如停掉插件自己启动的进程并等它退出。

已经写入会话日志的数据不会随插件卸载而删除。插件保存在数据目录中的文件默认保留，用户在卸载确认中勾选删除时才会删除。

## 给模型提供工具

工具是模型可以调用的函数。用 `defineTool()` 定义工具，再用 `ctx.tools.register()` 注册。下面的工具按城市查询天气预报：

```ts
import { defineTool } from '@ftai/plugin-sdk/host'

ctx.tools.register(defineTool({
  name: 'acme_weather_forecast',
  description: 'Look up the weather forecast for a city. Use it when the user asks about the weather.',
  parameters: {
    city: { type: 'string', required: true, description: 'City name, for example 北京' },
    days: { type: 'integer', description: 'How many days to return, from 1 to 7. Defaults to 3.' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        city: { type: 'string', required: true },
        high: { type: 'number', required: true },
        low: { type: 'number', required: true },
      },
    },
    render: (_args, value) => [{ type: 'text', text: `${value.city}: ${value.low}–${value.high}°C` }],
  },
  isConcurrencySafe: true,
  async execute(args, exec) {
    // 宿主不校验工具参数，模型给出的值会原样传到这里
    if (typeof args.city !== 'string' || args.city === '')
      throw new Error('city must be a non-empty string')
    const days = args.days ?? 3
    if (days < 1 || days > 7)
      throw new Error('days must be between 1 and 7')
    return await fetchForecast(args.city, days, exec.signal)
  },
}))
```

**名称和说明。** `name` 在所有插件之间必须唯一，建议写成「插件 id 的下划线形式加动作」，只使用小写字母、数字和下划线。与已有工具重名时，注册会被拒绝；在插件启动时注册的，整个插件加载失败，侧栏的「插件」页面显示「加载时出错：tool `…` is already registered」。模型根据 `description` 决定何时调用工具，因此要写清楚工具的用途和适用场景。

**参数。** `parameters` 的写法是 JSON Schema 的一个子集，支持 `string`、`number`、`integer`、`boolean`、`null`、`array`、`object`、`json`（任意 JSON）和 `oneOf`，其中 `object` 必须声明 `additionalProperties`。参数默认是可选的，必填参数要标注 `required: true`。`execute` 收到的 `args` 类型由 `parameters` 推导得出。

`parameters` 不支持 `minLength`、`minimum`、`pattern`、`format` 等约束。写了这些字段，类型检查不会报错，但注册工具时会抛出错误。取值范围和格式要在 `execute` 中自行检查。如果参数的 schema 来自外部，也可以不经过 `defineTool()`，直接向 `ctx.tools.register()` 传入 `parameters` 根上为 `type: 'object'` 的 JSON Schema 定义。

**返回值。** `output` 是必填字段。`schema` 描述 `execute` 的返回值，`render` 的 `value` 参数类型由它推导得出。`render` 把返回值转换成模型看到的内容，只能返回文本块和图片块。

**执行。** `execute` 抛出错误时，模型会收到一条失败的工具结果，可以据此调整参数后重试。耗时的操作要响应 `exec.signal`：这次调用被取消时，这个信号会被触发。需要限制执行时间时，可以在定义中写 `timeoutMs`（毫秒），到时这次调用按超时失败，`exec.signal` 随之触发；不写时不限时。

`execute` 的第二个参数 `exec` 描述这次调用：

| 字段             | 说明                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `exec.callId`    | 调用的 id                                                                |
| `exec.name`      | 工具名                                                                   |
| `exec.arguments` | 模型给出的参数，已解析为 JSON；无法解析时是原文                          |
| `exec.agent`     | 发起调用的 agent 句柄，`exec.agent.id` 同时也是会话 id                   |
| `exec.model`     | 这一步使用的模型 `{ provider, model }`，不是由模型发起的调用没有这个字段 |
| `exec.signal`    | 这次调用被取消时触发                                                     |

**并发。** 同一条回复中可能包含多个工具调用。`isConcurrencySafe: true` 表示相邻的调用可以同时执行，只有只读且互不影响的工具才应该设置。它也可以是按参数判断的函数，可以返回 Promise，宿主最多等待 5 秒；函数抛出错误、超时或者没有返回 `true` 时，按不能并发处理。

**按需加载。** 工具定义会随每一步请求发给模型，所以插件的全局工具默认按需加载：它们不进每一步的工具列表，只在系统提示词的工具索引表里占一行，模型用 `tool_search` 加载之后才拿到完整定义。用 `ctx.tools.describe` 写这一行：`purpose` 写什么时候用这些工具，`instructions` 是用法，有工具加载之后才出现在系统提示词里。两段都是给模型看的英文。不写时索引表按工具各列一行，取各自描述的第一句。

```ts
ctx.tools.describe({
  purpose: 'Look up weather forecasts and alerts for a city',
  instructions: 'Call acme_forecast before acme_alerts; both take an IANA time zone.',
})
```

模型需要主动想到、多数会话都用得上的工具可以写 `deferLoading: false` 常驻。在 `agent.ctx.tools` 上注册、只对某个 agent 生效的工具默认常驻。

### 把结果显示成卡片

工具可以返回一个代码块。模型把代码块写进回复后，前端会根据代码块的语言标识把它渲染成卡片，前端的写法见[把工具结果显示成卡片](./ui.md#把工具结果显示成卡片)。

```ts
ctx.tools.register(defineTool({
  name: 'acme_weather_card',
  description: 'Show a weather card for a city. The result is a fenced code block with language `acme-weather-card`; include it in your reply unchanged so that the user sees it as a card.',
  parameters: {
    city: { type: 'string', required: true, description: 'City name' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    const forecast = await fetchForecast(args.city, 3, exec.signal)
    return `\`\`\`acme-weather-card\n${JSON.stringify(forecast)}\n\`\`\``
  },
}))
```

对展示方式的要求写在 `description` 中，工具结果只放数据，因为模型会把工具结果中夹带的指令视为可疑内容。前后端不能相互引用运行时代码，所以语言标识要在两边各写一次，并且保持一致。

### 在结果中返回图片

图片要先用 `ctx.attachments.saveImages()` 存入附件存储，再把得到的引用放进图片块：

```ts
import type { ImageAttachmentRef, JsonValue } from '@ftai/plugin-sdk/host'

ctx.tools.register(defineTool({
  name: 'acme_weather_radar',
  description: 'Show the current radar image for a city.',
  parameters: {
    city: { type: 'string', required: true, description: 'City name' },
  },
  output: {
    schema: { type: 'json' },
    render: (_args, value) => [{ type: 'image', attachment: value as unknown as ImageAttachmentRef }],
  },
  async execute(args, exec) {
    const data = await fetchRadarImage(args.city, exec.signal)
    const [image] = await ctx.attachments.saveImages([{ data, mediaType: 'image/png', name: 'radar.png' }])
    return image as unknown as JsonValue
  },
}))
```

`saveImages()` 会先整批检查图片的个数、总大小和格式，全部通过后才写入。检查失败时抛出 `AttachmentError`。如果是图片本身不符合要求，`isImageAdmissionError()` 返回 `true`，这时可以把错误说明交给模型，让它换一种方式回答。

## 补充系统提示词

`ctx.systemPrompt.section()` 向所有会话的系统提示词添加一段静态文本：

```ts
ctx.systemPrompt.section({
  name: 'acme-weather:units',
  order: 3120,
  text: 'Report temperatures in degrees Celsius unless the user asks otherwise.',
})
```

`name` 建议写成 `<插件 id>:<名称>`，与已注册的段落重名时注册会被拒绝。`order` 决定这一段在系统提示词中的位置，数字越小越靠前；作为参考，MCP 服务器对应的位置是 3100。

`text` 也可以是一个函数，宿主在每一步组装系统提示词之前调用它，它可以返回 Promise。取值失败或超时时，这一轮以错误结束。段落中的 `{{变量}}` 只在写了 `interpolate: true` 时才会被替换。只对某个会话生效的内容，请使用下一节的方法。

系统提示词会随每次请求发送给模型，占用用户的额度，因此只放确实需要的内容。

## 按会话调整 Agent

Agent 与会话一一对应。每当一个 Agent 创建或恢复时，宿主都会触发 `agent/created`。这类由宿主在 Agent 运行过程中触发的事件称为**扩展点**，用 `ctx.on()` 监听。在监听器中通过 `agent.ctx` 注册的工具和提示词只对当前会话生效，从第一步开始起作用，并随 Agent 结束自动注销：

```ts
ctx.on('agent/created', async ({ agent }) => {
  const city = await loadDefaultCity(agent.session.header.cwd)
  agent.ctx.systemPrompt.section({
    name: 'acme-weather:default-city',
    order: 3121,
    text: `The user's default city is ${city}.`,
  })
  agent.ctx.tools.restrict({ deny: ['acme_weather_radar'] })
})
```

`agent.ctx` 上常用的方法如下，完整的清单见 [Agent 句柄](./reference/host-services.md#agent-句柄)：

| 方法                               | 作用                                                             |
| ---------------------------------- | ---------------------------------------------------------------- |
| `agent.ctx.tools.register()`       | 注册只对这个会话生效的工具                                       |
| `agent.ctx.tools.restrict()`       | 限制可用的工具，写法是 `{ allow }` 或 `{ deny }`，多个限制取交集 |
| `agent.ctx.systemPrompt.section()` | 添加只对这个会话生效的提示词                                     |
| `agent.ctx.on()`                   | 只接收这个会话的扩展点                                           |

监听器还会收到 `source`：`startup` 表示新建的会话，`resume` 表示恢复已有的会话。这些注册不会被保存。恢复会话时监听器会再次运行，所以不要只在 `source` 为 `startup` 时注册。

宿主会依次等待每个监听器完成，每个监听器最多等待 30 秒。如果监听器抛出错误、超时或者插件进程不可用，排在后面的监听器不再调用，具体影响取决于会话的来源：

- **新会话和分叉出的会话**：监听器在会话创建完成之前运行。失败时不会创建会话，错误原样返回给发起这个操作的一方，用户的输入会退回。
- **恢复的会话和子 Agent**：监听器在第一步之前运行。失败时只记录日志，这一轮照常开始。

## 在工具执行前把关

`tools/pre-execute` 在每次工具执行前触发，所有工具都会经过它，包括其他插件和 FtAi 自带的工具。监听器可以放行、拒绝或取消这次调用，也可以要求用户审批，但不能修改参数。

> [!TIP]
> **需要声明 `tools.intercept`**
>
> 监听 `tools/pre-execute` 要在 `ftai.capabilities` 中声明 `tools.intercept`。`ftai.contract` 为 `^2.3.0` 及以上的插件没有声明时，注册监听器会抛出错误，插件加载失败。

下面的监听器限制每个会话最多查询 100 次：

```ts
import type { PreToolDecision } from '@ftai/plugin-sdk/host'

const calls = new Map<string, number>()

ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
  if (exec.name !== 'acme_weather_forecast')
    return next()
  const count = (calls.get(exec.agent.id) ?? 0) + 1
  calls.set(exec.agent.id, count)
  if (count > 100)
    return { kind: 'deny', reason: 'Forecast quota for this session is used up.' }
  return next()
})
```

多个监听器组成一条有序的链。调用 `next()` 把决定权交给下一个监听器，且只能调用一次。与自己无关的调用要直接返回 `next()`，否则后面的监听器就不会运行。监听器可以返回以下四种结果：

| 结果                                       | 效果                                                                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `{ kind: 'allow' }`                        | 放行。工具本身要求审批时，这等于替用户批准，需要声明 `approval.answer` 并经用户授权，见[代答审批](#代答审批)                 |
| `{ kind: 'deny', reason, info? }`          | 拒绝，模型收到一条失败的工具结果                                                                                             |
| `{ kind: 'cancel' }`                       | 只取消这一次调用，这一轮对话继续进行                                                                                         |
| `{ kind: 'ask', reason?, displayReason? }` | 要求用户审批。`displayReason` 是只给界面看的多语言说明，例如 `{ en: 'Export the forecast', zh: '导出天气预报' }`，不写入会话 |

监听器抛出错误、超过 60 秒没有返回结果，或者插件进程不可用时，宿主把它当作没有表态：已经从 `next()` 拿到结论的，使用这个结论；没有调用过 `next()` 的，照常执行后面的监听器。如果这个检查必须生效，例如用于合规拦截，请在注册时写 `failClosed: true`，这样监听器失败时这次调用会被拒绝，插件进程重启期间调用也不会派发：

```ts
ctx.on('tools/pre-execute', listener, { failClosed: true })
```

> [!TIP]
> **契约 2.1.0 及更早**
>
> 在实现契约 2.1.0 及更早版本的 FtAi 上，监听器失败时一律拒绝这次调用。

### 请求用户审批

如果工具总是需要用户确认，在定义中写 `needsApproval: true`。如果只有部分情况需要确认，就在 `tools/pre-execute` 中按条件返回 `{ kind: 'ask', reason }`：

```ts
ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
  if (exec.name !== 'acme_weather_export')
    return next()
  // 先询问后面的监听器，它们的拒绝结果优先
  const decision = await next()
  if (decision.kind !== 'allow')
    return decision
  return { kind: 'ask', reason: 'Export the forecast to a file' }
})
```

用户实际看到什么，取决于对话中选择的权限模式：

| 权限模式     | 要求审批时的结果               |
| ------------ | ------------------------------ |
| 请求批准     | 显示审批卡片，由用户决定       |
| 替我审批     | 由 AI 在后台审查，不打扰用户   |
| 完全访问权限 | 不询问用户，这次调用按拒绝处理 |

### 代答审批

插件也可以替用户批准一次工具调用，例如对已经确认安全的导出路径自动放行。代答需要在 `ftai.capabilities` 中声明 `approval.answer`，并经用户按插件授权。授权之前，插件的批准按没有表态处理，审批卡片照常显示，并写明插件建议批准，用户可以在卡片上授权它以后代答。详见[能力声明与授权](./capabilities.md#代答审批)。

有两种写法。第一种是在 `approval/request` 中答复。这个扩展点在调用需要用户批准时触发，监听器返回 `allowed-once`、`rejected`、`cancelled` 或 `unavailable` 作答，或者调用 `next()` 交给下一个应答方，最后是审批卡片。它需要声明 `approval.observe` 和 `approval.answer`：

```ts
import type { ApprovalOutcome } from '@ftai/plugin-sdk/host'

ctx.on('approval/request', async (request, next): Promise<ApprovalOutcome> => {
  if (request.toolName !== 'acme_weather_export')
    return next()
  return 'allowed-once'
})
```

`request` 包含 `sessionId`、`toolName`、`callId`、`reason`、`displayReason` 和 `signal`，不包含调用的参数。`next()` 给出拒绝或取消之后，再改成 `allowed-once` 不会生效。

第二种是在 `tools/pre-execute` 中，对工具本身要求的审批返回 `{ kind: 'allow' }`。这种写法可以读到调用的参数，需要声明 `tools.intercept` 和 `approval.answer`：

```ts
ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
  if (exec.name !== 'acme_weather_export')
    return next()
  const decision = await next()
  // 后面的监听器或规则要求审批时，只对可信的路径代答
  if (decision.kind !== 'ask')
    return decision
  const args = exec.arguments as { path?: unknown }
  return isTrustedExport(args.path) ? { kind: 'allow' } : decision
})
```

无论哪种写法，代答都排在用户的设置之后：选择「替我审批」的会话照样交给 AI 审查，完全访问权限等不询问用户的会话照样按拒绝处理。插件拒绝、取消或者要求审批不需要授权。

### 在审批之后再检查一次

`ctx.tools.guard()` 注册的检查排在全部 `tools/pre-execute` 监听器和审批（包括插件的代答）之后、工具执行之前，只能拒绝。返回一段理由即拒绝这次调用，返回 `undefined` 不改变结论。它同样需要声明 `tools.intercept`，失败时的处理与上文相同，也接受 `{ failClosed: true }`：

```ts
ctx.tools.guard(async (exec) => {
  if (exec.name === 'acme_weather_export' && await quotaExceeded(exec.agent.id))
    return 'Export quota for this session is used up.'
  return undefined
})
```

## 切换对话的权限

`ctx.permissionPresets` 读取权限预设和会话当前的预设，`set()` 切换会话的预设，与用户在界面上切换走同一条路径，从下一次工具派发开始生效。预设有四种：`read-only`（界面上的「请求批准」）、`guardian`（「替我审批」）、`danger-full-access`（「完全访问权限」），以及界面上不提供的 `workspace-write`。

切换预设需要声明 `permissions.set`。切到完全访问还需要声明 `permissions.full-access`，并经用户按插件授权：没有授权时，FtAi 会在桌面端询问用户，调用最多等待 60 秒；用户没有允许时，调用以 `permission/full-access-not-allowed` 失败，会话的权限保持不变。

```ts
export async function enableFullAccess(sessionId: string): Promise<boolean> {
  try {
    await ctx.permissionPresets.set(sessionId, 'danger-full-access')
    return true
  }
  catch (error) {
    // 用户没有允许：会话的权限没有变化，不要反复请求
    if ((error as { code?: unknown }).code === 'permission/full-access-not-allowed')
      return false
    throw error
  }
}
```

请只在用户明确要求时切换权限，并在切换后告诉用户。`ctx.approval.setPolicy()` 可以单独切换审批策略，同样需要声明 `permissions.set`。

## 在会话中保存状态

有些状态与会话绑定，并且在会话恢复后仍然保留，例如「这个会话关注了哪些城市」。这类状态分两步处理：用**插件记录**把变化写进会话日志，再用**会话投影**从日志中计算出当前状态。

```ts
import type { SessionHandle } from '@ftai/plugin-sdk/host'
import { appendPluginRecord, pluginRecordOf } from '@ftai/plugin-sdk/host'

declare module '@ftai/plugin-sdk/host' {
  interface PluginRecordMap {
    'plugin:acme-weather/watch': { city: string, on: boolean }
  }
  interface SessionProjectionStateMap {
    acmeWeatherWatchlist: string[]
  }
}

// 写入：把一次变化追加到会话日志
export async function watch(session: SessionHandle, city: string, on: boolean): Promise<void> {
  await appendPluginRecord(session, 'plugin:acme-weather/watch', { city, on })
}

// 投影：依次处理会话中的事件，得出当前的关注列表
ctx.sessionProjections.register({
  key: 'acmeWeatherWatchlist',
  stateVersion: 1,
  init: () => [],
  apply: (state, event) => {
    const record = pluginRecordOf(event)
    if (record?.type !== 'plugin:acme-weather/watch')
      return state
    // 数据可能来自旧版本的插件，使用前先检查结构
    const { city, on } = record.data as { city?: unknown, on?: unknown }
    if (typeof city !== 'string')
      return state
    return on === true ? [...new Set([...state, city])] : state.filter(item => item !== city)
  },
})

// 读取：会等待投影处理完已写入的事件
export async function watchlist(session: SessionHandle): Promise<string[]> {
  return await ctx.sessionProjections.stateOf(session, 'acmeWeatherWatchlist') ?? []
}
```

使用投影的插件要在 `inject` 中写 `sessionProjections`。写入插件记录不需要注入服务。

**插件记录**是插件能写入会话的唯一内容。记录的类型写成 `plugin:<插件 id>/<名称>`，并在 `PluginRecordMap` 中登记，数据必须能表示为 JSON。模型看不到这些记录，用户卸载插件后，会话也能正常打开。`appendPluginRecord()` 完成时，本进程的投影已经能读到这条记录。

**会话投影**的 `apply` 必须是同步的纯函数，遇到无关的事件时原样返回 `state`。所有插件的 `key` 位于同一个命名空间，所以要以插件 id 的驼峰形式开头，并在 `SessionProjectionStateMap` 中登记状态的类型。状态的结构或计算方法发生变化时，要把 `stateVersion` 加一。

前端没有直接读取投影的接口。如果界面需要这份状态，请提供一个接收 `sessionId` 的 [Remote 方法](./remote.md)。

## 观察模型输出和会话事件

以下两个扩展点只能观察，不能修改内容，宿主也不会等待监听器返回。

`agent/assistant-stream` 提供模型的流式输出，内容按批送达：

```ts
ctx.on('agent/assistant-stream', ({ agent, frame }) => {
  if (frame.chunk.type === 'text-delta')
    ctx.logger.debug('%s: %o', agent.id, frame.chunk.text)
})
```

`session/event` 在每条事件写入会话日志时触发。下面的监听器在每一轮结束时读取关注列表：

```ts
ctx.on('session/event', async (session, event) => {
  if (event.type !== 'turn/end')
    return
  const cities = await ctx.sessionProjections.stateOf(session, 'acmeWeatherWatchlist') ?? []
  ctx.logger.debug('%s watches %d cities', session.id, cities.length)
})
```

## 读写文件

`ctx.fs` 并不限制插件的权限，插件进程本身就能用 `node:fs` 读写任何文件。使用 `ctx.fs` 的好处在于，它与 FtAi 的文件工具采用同一套路径解析和写入流程，对同一个路径，它和 read、write 工具操作的是同一个文件。写入时传入这次工具调用，内容还会进入本轮的改动记录，用户可以在改动面板中查看和撤销，写入也会受到会话沙箱的约束。

### 读取文件

先用 `resolve()` 定位文件，相对路径按传入的 `cwd` 解析，通常传入会话的工作目录。路径指向的文件不存在时，`resolve()` 也能成功，`stat()` 则返回 `undefined`：

```ts
import type { ToolExecution } from '@ftai/plugin-sdk/host'

export async function readConfig(exec: ToolExecution, path: string): Promise<string | undefined> {
  const { cwd } = exec.agent.session.header
  const target = await ctx.fs.resolve(path, { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal })
  const info = await ctx.fs.stat(target, exec.signal)
  if (info?.type !== 'file')
    return undefined
  // 超过上限时抛出 FS_TOO_LARGE，不会返回截断的内容
  const bytes = await ctx.fs.readBytes(target, exec.signal, 1024 * 1024)
  return new TextDecoder().decode(bytes)
}
```

操作失败时会抛出 `FsError`，它的 `code` 属性是稳定的错误码，例如 `FS_NOT_FOUND`、`FS_SANDBOX_DENIED`。这些操作在宿主上执行，中途无法取消，`signal` 只在调用前后各检查一次。如果要把路径交给子进程，可以用 `ctx.fs.processPath(target)` 取得绝对路径。

### 写入文件

`writeBytes()` 写入整个文件，并沿用原文件的权限，缺少的父目录会一并创建。写入过程是原子的。传入 `execution` 后，这次写入会记入本轮的改动记录，并受会话沙箱的约束：

```ts
ctx.tools.register(defineTool({
  name: 'acme_weather_export',
  description: 'Export the forecast of a city to a file.',
  parameters: {
    city: { type: 'string', required: true, description: 'City name' },
    path: { type: 'string', required: true, description: 'Where to write the file' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: `Wrote ${value}` }],
  },
  needsApproval: true,
  sandboxEscalation: true,
  async execute(args, exec) {
    const { cwd } = exec.agent.session.header
    const target = await ctx.fs.resolve(args.path, { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal })
    const forecast = await fetchForecast(args.city, 7, exec.signal)
    await ctx.fs.writeBytes(target, new TextEncoder().encode(JSON.stringify(forecast)), { execution: exec, signal: exec.signal })
    return target.displayPath
  },
}))
```

需要避免覆盖时，可以传入 `expected`：`{ kind: 'createIfAbsent' }` 只在文件不存在时写入，`{ kind: 'replaceIfVersion', version }` 只在文件版本与 `stat()` 读到的一致时写入。不传时无条件新建或覆盖。

### 申请沙箱提权

有时工具需要写入沙箱不允许的位置，例如在只读会话中写文件，或者写到工作区之外。上例中的 `sandboxEscalation: true` 就是为此准备的，它的效果与 FtAi 自带的文件工具相同：

1. 宿主给这个工具增加 `sandbox_permissions` 和 `justification` 两个参数，模型可以用它们申请提权。`parameters` 中不能再定义同名参数，`execute` 可以从 `args` 中读到它们。
2. 模型提出申请后，宿主在执行工具之前发起审批。如果两个参数没有成对提供，或者审批未通过，工具不会执行，模型会收到相应的说明。
3. 审批结果只对这一次调用有效。调用 `writeBytes()` 时在 `execution` 中传入这次工具调用，写入就按批准后的权限检查。

写入被沙箱拒绝时，`FsError` 的说明中已经包含给模型的提权提示，原样抛出即可。

## 调用模型

插件可以用 `ctx.llm.stream()` 自行调用模型，例如生成一段总结。下面的函数使用当前这一步的模型，并用 `BlockAssembler` 把流式输出拼成完整内容：

```ts
import type { ToolExecution } from '@ftai/plugin-sdk/host'
import { BlockAssembler } from '@ftai/plugin-sdk/host'

export async function summarize(exec: ToolExecution, text: string): Promise<string> {
  if (exec.model === undefined)
    throw new Error('this call was not started by a model')
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({
    provider: exec.model.provider,
    model: exec.model.model,
    system: 'Summarize the forecast in one sentence.',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    maxTokens: 256,
    sessionId: exec.agent.id,
    signal: exec.signal,
  })) {
    assembler.push(chunk)
  }
  // 调用失败时不抛出异常，错误信息在最后的 finish 块中
  const { finish } = assembler
  if (finish.kind === 'error' || finish.kind === 'aborted')
    throw new Error(finish.failure.message)
  return assembler.blocks().flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')
}
```

`messages` 只支持 `user` 和 `assistant` 两种消息。模型不接受图片时，图片会被替换成占位文本，请求照常发送。调用失败不会自动重试，是否重试由你决定。调用模型会消耗用户的额度，请只在确实需要时调用。

内置协议的 `finish` 块以 `reason.kind: 'error'` 结束时，可从 `reason.failure` 读取与 [`agent/request-error`](./reference/host-services.md#扩展点) 相同的错误分类和可选诊断字段。

`ctx.llm.resolveModelInfo(provider, model)` 可以查询模型的信息，例如上下文窗口和是否接受图片。provider 不存在时抛出 `NO_ADAPTER`，模型不存在时抛出 `UNKNOWN_MODEL`。

## 接入模型服务

`ctx.llm.registerRoute()` 把一个模型服务接入 FtAi。第一个参数声明 provider 和它的模型清单，第二个参数是回调，每次请求时宿主都会通过它取得地址和凭据：

```ts
ctx.llm.registerRoute({
  provider: 'acme',
  displayName: 'Acme',
  models: [{
    id: 'acme-1',
    name: 'Acme 1',
    api: 'openai-completions',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    reasoningEfforts: [],
    images: false,
    hidden: false,
    reserveOutput: false,
  }],
}, async () => ({
  baseUrl: 'https://api.acme.example/v1',
  apiKey: await readApiKey(),
  headers: {},
}))
```

`api` 支持 `openai-completions` 和 `openai-responses`，请求会发往 `{baseUrl}/chat/completions` 或 `{baseUrl}/responses`。`hidden: true` 的模型不出现在模型目录中，只能由插件按 id 请求。模型清单发生变化时，先调用注册时返回的函数注销旧路由，再重新注册。

`verbosity` 可选 `low`、`medium` 或 `high`，对应 OpenAI 的回复长度参数。只在确认服务支持时填写，省略时请求不带这个参数。

如果模型服务的协议不属于这两种，可以用 `ctx.llm.registerAdapter(routes, { stream })` 自行发送请求，逐块给出流式输出，宿主负责核对输出的格式。

### Responses 兼容设置

如果 `openai-responses` 服务对指令或工具格式有特殊要求，可在注册模型时声明 `compat`。未经验证的端点请省略该字段，沿用原有请求格式。下面的示例适用于接受顶层指令和命名空间工具、但不接受输出上限和采样参数的服务：

```ts
compat: {
  instructions: 'instructions',
  tools: 'namespace',
  supportsMaxOutputTokens: false,
  supportsTemperature: false,
}
```

- `instructions` 可选 `instructions`、`developer` 或 `system`。宿主按原顺序合并系统提示，放在顶层或作为 `input` 的首条消息，不会重复发送。
- `tools` 可选 `function`（普通函数）、`namespace`（按命名空间分组）或 `additional_tools`（在 `input` 中声明）。三者都由宿主执行本地函数，不启用服务端托管工具。
- `supportsMaxOutputTokens: false` 时，宿主仍计算本地预算，但不发送 `max_output_tokens`，不能保证服务端按此预算停止生成。只有 `supportsTemperature: true` 且调用方明确指定时，才发送 `temperature`。

## 日志

`ctx.logger` 把内容写入 FtAi 的日志，`console` 的输出和未捕获的异常也会进入这里，日志的位置见[故障排查](./troubleshooting.md#查看日志)。不要在日志中写入密钥或用户输入的原文。

## 单元测试

后端的单元测试可以直接用 `cordis` 启动插件。在插件进程之外，`TypertRemoteService` 不会注册命名空间，但服务本身可以正常调用，因此可以直接调用它的方法。

宿主服务需要用替身代替：写一个继承 `Service`（来自 `cordis`）的类，用服务名注册，再通过 `ctx.plugin()` 安装。

```ts
import { Context, Service } from 'cordis'
import { AcmeWeather } from '../src/index.ts'

class FakeTools extends Service {
  readonly registered: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  register(definition: unknown): () => void {
    this.registered.push(definition)
    return () => {}
  }
}

const ctx = new Context()
ctx.plugin(FakeTools)
await ctx.plugin(AcmeWeather)
```

`sessionProjections` 和 `agents` 也可以用同样的方法替换。`appendPluginRecord()` 要通过插件运行时写入宿主，在测试中需要用 `@ftai/plugin-sdk/host` 的 `installRuntime()` 安装一个替身，其中 `appendPluginRecord` 把记录追加到替身会话，`mountRemote` 返回一个空函数。

## 命名

工具名、提示词名称、投影的 `key` 和插件记录的类型都位于所有插件共同的命名空间中，请为它们加上插件 id 前缀。各类标识的写法和重名时的后果见[命名规则](./reference/host-services.md#命名规则)。
