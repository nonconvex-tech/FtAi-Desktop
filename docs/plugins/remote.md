---
description: 插件前后端的两种通信方式，以及 Remote 方法的编写、生成、调用、错误处理和流式传输。
---

# 前后端通信

插件前端运行在应用窗口中，插件后端运行在插件进程中，两者不能相互引用运行时代码。它们之间有两种通信方式：

- **通过模型回复传递。** 工具结果带上一个代码块，模型把它写进回复，前端把它渲染成卡片。结果会保留在会话中，适合展示查询结果。写法见[插件后端](./host.md#把结果显示成卡片)和[插件前端](./ui.md#把工具结果显示成卡片)。
- **Remote 调用。** 前端直接调用后端的方法，不经过模型。适合按钮、表单、实时状态这类由界面发起的操作，例如卡片上的「刷新」和设置页中的「测试连接」。

下面给天气插件增加一个 `forecast` 方法，让前端可以通过 Remote 调用直接查询天气预报。

## 定义共用的类型

前后端共用的类型放在 `src/types.ts` 中，并通过包的 `./types` 导出。这个文件只放类型，前端引用它时不会带入后端的代码。

Remote 方法可能抛出的错误码也要在这里登记。错误码的格式是 `<插件 id>/<原因>`，值是错误附带的数据类型：

```ts
export interface Forecast {
  readonly city: string
  readonly days: readonly { date: string, high: number, low: number }[]
}

export interface AcmeWeatherErrorDetails {
  /** 天气接口无法访问或返回了错误状态码，可以稍后重试。 */
  'acme-weather/unavailable': { status: number }
}

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap extends AcmeWeatherErrorDetails {}
}
```

## 在后端提供方法

Remote 服务是一个继承 `TypertRemoteService` 的类，要从 `ftai.host` 指向的入口导出。允许前端调用的方法加上 `@Remote` 装饰器：

```ts
import type { Context } from 'cordis'
import type { Forecast } from './types.ts'
import { Remote, RemoteError, TypertRemoteService } from '@ftai/plugin-sdk/host'

export type * from './types.ts'

declare module 'cordis' {
  interface Context {
    acmeWeather: AcmeWeather
  }
}

export class AcmeWeather extends TypertRemoteService {
  constructor(ctx: Context) {
    // 服务名同时也是 Remote 命名空间
    super(ctx, 'acmeWeather')
  }

  @Remote
  async forecast(city: string, signal: AbortSignal): Promise<Forecast> {
    const response = await fetch(`https://api.example.com/forecast?city=${encodeURIComponent(city)}`, { signal })
    if (!response.ok) {
      throw new RemoteError('acme-weather/unavailable', `forecast failed: ${String(response.status)}`, { status: response.status })
    }
    return await response.json() as Forecast
  }
}

export default AcmeWeather
```

**命名空间。** `super()` 的第二个参数是服务名，同时也是前端调用时使用的命名空间。它在所有插件之间必须唯一，建议使用插件 id 的驼峰形式。命名空间必须写成字符串字面量，因为构建工具会直接读取源码。

**参数和返回值。** 它们必须是 JSON 能够表示的值。宿主会额外传入最后一个参数 `signal`，它在前端取消调用时触发，不需要时可以不声明。与会话相关的方法直接接收 `sessionId` 字符串，前端可以从 `useWorkspace().hostSessionId` 取得当前会话的 id。

**错误。** 需要让前端区分失败原因时，抛出 `RemoteError` 并带上已登记的错误码。其他异常到达前端时都是 `remote/internal`，错误说明只适合写入日志。

**方法名。** 前端的 `ctx.remote.<命名空间>` 对象本身带有 `remove`、`has`、`install` 等成员，Remote 方法不能使用这些名字，否则这个方法在前端无法调用。删除操作可以命名为 `removeItem`。

**调用名。** 前端默认按方法名调用。需要另起调用名时写 `@Remote('名字')`。流式方法写 `@Remote({ mode: 'stream' })`，从契约 2.1.0 起也可以与调用名合写成 `@Remote({ name: '名字', mode: 'stream' })`。选项只接受 `name` 和 `mode` 两个键，值要写成字面量，写了其他键时，生成调用描述和加载插件都会报错。

## 生成调用描述

前端不能引用后端的运行时代码，它通过 `ftai-plugin-remote` 生成的调用描述获得方法的类型。构建脚本在 `tsc` 之后运行这个命令，模板中已经写好：

```json
{
  "scripts": {
    "build": "tsc -p tsconfig.json && ftai-plugin-remote && tsc -p tsconfig.client.json && vite build"
  }
}
```

这个命令读取后端源码，生成两个文件：`lib/remote.d.ts` 提供 `ctx.remote.<命名空间>` 的类型，`lib/remote.js` 包含各方法的参数 schema。它要求 `package.json` 声明 `ftai.host` 和 `./remote` 导出，前端则通过 `./types` 和 `./remote` 引用类型。模板已经配置好这些内容。

如果插件不需要 Remote 服务，要按 [package.json](./reference/manifest.md#不使用-remote-服务) 中的说明删除相关配置，否则这个命令会因为找不到 `@Remote` 方法而报错。

## 在前端调用

插件后端运行时，应用会自动提供它的命名空间；插件停用或卸载时，命名空间随之移除。前端不需要自行注册，只要在顶层 `inject` 中声明 `remote`，再用 `ctx.inject()` 等待命名空间就绪：

```ts
import type {} from '@acme/weather/remote'
import type {} from '@ftai/plugin-sdk/features'
import type {} from '@ftai/plugin-sdk/remote'
import type { Context } from 'cordis'
import { createForecastPort } from './remote.ts'

export const name = '@acme/weather'
export const inject = ['ftaiFeatures', 'remote']

export function apply(ctx: Context): void {
  const forecast = createForecastPort()
  // 把 forecast 传给组件，并注册功能

  ctx.inject(['remote.acmeWeather'], (inner) => {
    const remote = inner.remote.acmeWeather
    inner.effect(() => forecast.bind(async (city) => {
      const result = await remote.forecast(city)
      if (result.ok)
        return result.value
      switch (result.error.code) {
        case 'acme-weather/unavailable':
          throw new Error(`weather service returned ${String(result.error.details.status)}`)
        case 'invalid_params':
          throw new Error((result.error.details.issues ?? []).join('; '))
        default:
          throw new Error(result.error.message)
      }
    }), 'acme-weather: remote')
  })
}
```

> [!WARNING]
> **不要把命名空间写进顶层 `inject`**
>
> `remote.acmeWeather` 由插件自己的后端提供。写进顶层 `inject` 后，前端要等它就绪才能启动，在这之前插件的所有界面都不会出现。

组件无法访问 `ctx`，所以这里用一个可订阅的对象把调用函数传给组件，下文称为「端口」，它与网络端口无关。命名空间就绪时端口绑定调用函数，命名空间移除时自动解绑：

```ts
import type { Forecast } from '@acme/weather/types'

export type ForecastCall = (city: string) => Promise<Forecast>

export function createForecastPort() {
  const listeners = new Set<() => void>()
  let current: ForecastCall | undefined
  const publish = (next: ForecastCall | undefined) => {
    current = next
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    bind(call: ForecastCall) {
      publish(call)
      return () => {
        if (current === call)
          publish(undefined)
      }
    },
  }
}

export type ForecastPort = ReturnType<typeof createForecastPort>
```

组件订阅端口。订阅到的值为 `undefined` 时，说明后端还不可用，这时可以禁用按钮：

```tsx
function RefreshButton({ forecast, city }: { forecast: ForecastPort, city: string }) {
  const call = useSyncExternalStore(forecast.subscribe, forecast.getSnapshot, forecast.getSnapshot)
  return (
    <Button disabled={call === undefined} onClick={() => void call?.(city)}>
      刷新
    </Button>
  )
}
```

`@acme/weather/remote` 和 `@acme/weather/types` 是插件自身的包导出，在包内部也可以用包名引用。这些引用都是 `import type`，不会进入产物。

组件卸载不会中断已发出的调用，后端会继续执行。提供命名空间的插件停用、卸载或重启时，进行中的调用会收到 `unavailable`。因此，前端收到结果时要先确认它仍属于当前的状态，再决定是否使用。模板的 `src/client/remote.ts` 演示了完整的写法。

如果需要取消调用，可以在参数之后传入一个 `AbortSignal`。信号中止后，这次调用的 Promise 以 `AbortError` 拒绝，后端方法收到的 `signal` 也会被触发。前端的 `AbortSignal` 对象本身不会传给后端。

## 处理调用结果

后端失败不会让调用抛出异常，结果是 `{ ok: true, value }` 或 `{ ok: false, error }`。只有传入的 `AbortSignal` 中止时，Promise 才会以 `AbortError` 拒绝。`error.code` 可能是插件登记的错误码，也可能是下表中的错误码。按 `error.code` 分支时，`error.details` 会带上对应的类型，前端不需要再次登记错误码。

| 错误码               | 含义                                                               |
| -------------------- | ------------------------------------------------------------------ |
| `disconnected`       | 与宿主的连接断开                                                   |
| `unavailable`        | 提供命名空间的插件已停用、卸载或正在重启，不会自动恢复进行中的调用 |
| `invalid_params`     | 参数不符合方法声明的类型，`details.issues` 逐条列出问题            |
| `internal`           | 宿主发生了未预料的错误，说明只适合写入日志                         |
| `remote/bad-request` | 请求不正确，例如方法不存在                                         |
| `remote/cancelled`   | 调用被取消                                                         |
| `remote/internal`    | 后端抛出了 `RemoteError` 之外的错误，说明只适合写入日志            |

调用方法之前，宿主会按声明的参数类型检查前端传入的值。类型不匹配、缺少必填参数或者多传参数时，方法不会被调用，前端收到 `invalid_params`。这项检查只覆盖 JSON 能表达的部分：基本类型、字面量和枚举、对象的必填属性、数组的元素。递归类型、函数和泛型参数不作限制，对象上多余的属性不会被拒绝，剩余参数也不检查。取值范围、长度和格式要由方法自己检查。

## 流式方法

后端需要主动向前端推送进度或状态变化时，可以把方法写成流式方法。流式方法返回一个可迭代对象，其中的每一项都会发送给前端：

```ts
export class AcmeWeather extends TypertRemoteService {
  // 构造函数和 forecast 方法同上

  @Remote({ mode: 'stream' })
  async* watch(city: string, signal: AbortSignal): AsyncIterable<Forecast> {
    while (!signal.aborted) {
      yield await this.forecast(city, signal)
      await new Promise(resolve => setTimeout(resolve, 60_000))
    }
  }
}
```

前端调用流式方法得到一个流，可以用 `for await` 读取。失败时，迭代过程会抛出带 `code` 的错误。调用 `dispose()` 或者提前跳出循环都会取消这个流。连接断开后流就结束了，不会自动重新打开。目前不支持由前端向流中写入数据。

如果希望流在整个页面生命周期内保持可用，请使用 `ctx.remote.$stream`。连接断开时，它会等待一段时间后重新打开流，等待时间逐次增加：

```ts
inner.effect(() => {
  const stream = inner.remote.$stream({
    name: 'acme-weather: watch',
    open: signal => remote.watch('北京', signal),
    ended: () => new Error('forecast stream ended'),
  })
  void (async () => {
    for await (const item of stream) {
      state.update(item.value)
      // 确认数据有效后调用，之后再断开时等待时间重新计算
      item.accept()
    }
  })().catch(() => {})
  return () => {
    void stream.dispose()
  }
}, 'acme-weather: watch')
```

每次重新打开时，数据都从头开始发送，所以流式方法通常先发送一份完整的快照。流正常结束时，`for await` 抛出 `ended()` 返回的错误。除断开连接以外的其他失败会原样抛出，不再重试。
