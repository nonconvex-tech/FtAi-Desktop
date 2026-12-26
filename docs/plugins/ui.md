---
description: 编写插件前端：注册功能、组织状态、处理文案和样式，并在应用中增加卡片、页面、功能页、设置页、标签、命令、输入框控件和对话摘要区块。
---

# 插件前端

插件前端决定用户在界面上看到什么。它运行在应用窗口中，使用 React 18.3.1 编写，需要 FtAi Desktop 0.14 及以上。

你不需要创建页面或 React 根节点，只要向应用注册一份**功能定义**。除 `id`、`name` 等基本信息外，功能定义中的字段大多对应界面上的一个位置，称为**挂载点**，例如导航栏入口、设置页、右侧栏标签和对话中的卡片。应用负责在合适的时机渲染你提供的组件。

本页继续以天气插件 `@acme/weather` 为例，对应插件契约 2.5.0。各挂载点的完整类型见[挂载点](./reference/slots.md)，应用提供的组件见[应用组件与 API](./reference/app-api.md)。

> [!TIP]
> **契约 2.0.0 之后新增的界面能力**
>
> 功能页（`view.more` 和配套的部件）、对话摘要区块（`chatSummary`）和带数据打开标签从契约 2.1.0 起可用，`externalApp` 从 2.2.0 起可用。用到它们时，请把 `ftai.contract` 提高到对应的版本，见[版本兼容性](./reference/compatibility.md)。

## 入口

前端的入口是 `src/client/index.ts`，由 SDK 的构建预设打包成 `lib/client.js`。入口导出 `name`、`inject` 和 `apply`：

```ts
import type {} from '@ftai/plugin-sdk/features'
import type { Context } from 'cordis'
import enUS from './i18n/en-US.ts'
import zhCN from './i18n/zh-CN.ts'

export const name = '@acme/weather'
export const inject = ['ftaiFeatures']

export function apply(ctx: Context): void {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': zhCN, 'en-US': enUS })
  ctx.ftaiFeatures.register({
    id: 'acme-weather',
    name: () => messages.t('name'),
    description: () => messages.t('description'),
    // 在这里声明要使用的挂载点
  })
}
```

`id` 是功能的标识，通常与插件 id 相同，以小写字母开头，后接小写字母、数字和单个连字符。它与其他功能重名或格式不正确时，整份注册都会被拒绝，这时只会在日志中记录一条错误，不会抛出异常。`name` 和 `description` 是函数，切换语言后应用会重新调用它们。

一个插件通常只需要注册一个功能，因为同一个功能可以同时声明页面、设置页、标签和卡片。

前端还需要在 `package.json` 中声明：

```json
{
  "ftai": {
    "client": {
      "entry": "./lib/client.js",
      "external": ["@ftai/client-app", "@ftai/client-react"]
    }
  }
}
```

`entry` 固定为 `./lib/client.js`。`external` 列出前端使用的应用共享模块：`@ftai/client-react` 提供 React 和 ReactDOM，`@ftai/client-app` 提供 `@ftai/plugin-sdk/app` 中的组件和 API。如果代码使用了这些模块，却没有在 `external` 中声明，构建会报错。不要自行打包 React，页面上只能有一份 React 运行时。

> [!TIP]
> **写过 DeepSeek Harness 插件？**
>
> React 组件内部的逻辑通常可以保留，但 FtAi 没有 `ctx.slots`，也没有 `dsh-client-ui-*` 中的组件。常用位置和接口的对应关系见[改写前端](./deepseek-harness.md#改写前端)。

## 组织状态和组件

插件可能被停用、重新启用或升级，每次启用都会重新调用 `apply`。因此，状态不要放在模块的顶层变量中，而要在 `apply` 中创建，并由 `ctx.effect` 负责释放。组件无法访问 `ctx`，通常通过一个工厂函数把文案和状态传给它们：

```ts
export function apply(ctx: Context): void {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': zhCN, 'en-US': enUS })
  const state = createWeatherState()
  ctx.effect(() => () => state.dispose(), 'acme-weather: state')
  const { WeatherPage, WeatherSettings, WeatherCard } = createViews(messages, state)
  // 注册功能时使用这些组件
}
```

状态对象提供 `subscribe` 和 `getSnapshot`，组件通过 React 的 `useSyncExternalStore` 订阅。快照要保持不可变，内容没有变化时必须返回同一个引用：

```ts
export interface WeatherSnapshot {
  readonly city: string
  readonly refreshedAt: number | null
}

export function createWeatherState() {
  const listeners = new Set<() => void>()
  let snapshot: WeatherSnapshot = { city: '北京', refreshedAt: null }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh() {
      snapshot = { ...snapshot, refreshedAt: Date.now() }
      for (const listener of listeners) listener()
    },
    dispose() {
      listeners.clear()
    },
  }
}

export type WeatherState = ReturnType<typeof createWeatherState>
```

```tsx
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { Button, PageHeading, useMessages } from '@ftai/plugin-sdk/app'
import { useSyncExternalStore } from 'react'

export function createViews(messages: MessageScope, state: WeatherState) {
  function WeatherPage() {
    const { t } = useMessages(messages)
    const { city } = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
    return (
      <PageHeading
        title={t('name')}
        description={city}
        actions={<Button onClick={state.refresh}>{t('refresh')}</Button>}
      />
    )
  }
  return { WeatherPage }
}
```

需要状态库时，可以把它打包进产物，并写在 `devDependencies` 中。

属于整个插件的资源挂在 `ctx.effect` 上；属于某个组件的监听器、计时器和进行中的读取，由 `useEffect` 的清理函数释放。已发出的 Remote 调用和偏好写入无法中断，它们完成时插件可能已经重新启用，所以要检查结果是否仍属于当前的状态，避免旧结果覆盖新状态。完整的写法见模板生成的 `src/client/remote.ts`。

如果状态的变化会影响 `label`、`available`、`toolbar` 等取值函数的结果，请调用 `ctx.ftaiFeatures.invalidate()`，应用才会重新读取。

## 文案

插件的文案放在私有的作用域中，其他插件和应用都读不到，显示语言跟随应用。应用只支持简体中文和英文，这两种语言的文案都要提供，结构也要相同：

::: code-group

```ts [src/client/i18n/zh-CN.ts]
export default {
  name: '天气',
  description: '查询天气预报，并在对话中显示天气卡片。',
  refresh: '刷新',
  card: { title: '{city}的天气', plain: '{city}：{low} 到 {high} 度' },
  updated: '已刷新 {count} 次',
}
```

```ts [src/client/i18n/en-US.ts]
export default {
  name: 'Weather',
  description: 'Look up forecasts and show weather cards in chats.',
  refresh: 'Refresh',
  card: { title: 'Weather in {city}', plain: '{city}: {low} to {high} degrees' },
  updated: 'Refreshed {count} time | Refreshed {count} times',
}
```

:::

组件中要通过 `useMessages()` 取得文案，这样切换语言时组件才会重新渲染。挂载点上的 `label`、`title` 等函数可以直接调用作用域的 `t`。

```tsx
function RefreshCount({ count }: { count: number }) {
  const { t, n } = useMessages(messages)
  return <p>{t('updated', { count: n(count) }, count)}</p>
}
```

作用域还提供三个方法：`n()` 格式化数字，`d()` 格式化日期和时间，`locale()` 返回当前语言。请用它们处理数字和日期，不要手工拼接单位，也不要按某一种语言的语序拼接句子。

文案语法基于 Intlify。复数用 `|` 分隔，由 `t()` 的第三个参数选择。`@`、`{`、`}`、`|` 作为普通字符时必须转义，例如 `{'@'}`。未转义的 `@` 会让组件在渲染时抛出 `SyntaxError: 10`。

侧栏「插件」页面中显示的插件名称和说明来自另一处文案，即包内的 `locale/zh-CN.json` 和 `locale/en.json`：

```json
{ "meta": { "title": "天气", "description": "查询天气预报，并在对话中显示天气卡片。" } }
```

## 样式

把样式写在 CSS 文件中，并在 `src/client/index.ts` 中引入。样式会被打包进 `lib/client.js`，插件加载时注入页面，停用时自动移除。

```ts
import './style.css'
```

```css
.acme-weather-card {
  padding: 12px 16px;
  border: 1px solid var(--border);
  border-radius: var(--surface-radius);
  background: var(--card);
  color: var(--foreground);
  font-size: 14px;
}
```

样式作用于整个页面，所以类名要带上插件 id 前缀，也不要写标签选择器这类可能影响应用的规则。

颜色和圆角请使用下表的 CSS 变量，这些变量称为设计 token，会随深浅色主题自动切换。这份清单同时以 `DESIGN_TOKENS` 的形式从 `@ftai/plugin-sdk/tokens` 导出。应用的其他 CSS 变量不保证稳定，可能随版本变化。

| 用途                 | 变量                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- |
| 页面背景与正文       | `--background`、`--foreground`                                                         |
| 卡片                 | `--card`、`--card-foreground`                                                          |
| 弹出层               | `--popover`、`--popover-foreground`                                                    |
| 次要文字与底色       | `--muted`、`--muted-foreground`                                                        |
| 主色                 | `--primary`、`--primary-foreground`                                                    |
| 次级按钮             | `--secondary`、`--secondary-foreground`                                                |
| 悬停与选中           | `--accent`、`--accent-foreground`                                                      |
| 危险操作             | `--destructive`                                                                        |
| 边框、输入框、聚焦环 | `--border`、`--input`、`--ring`                                                        |
| 状态                 | `--success`、`--warning`、`--info`                                                     |
| 行情涨跌             | `--market-up`、`--market-down`                                                         |
| 圆角                 | `--radius`（控件）、`--surface-radius`（卡片）、`--surface-inner-radius`（卡片内区块） |

为了与应用保持一致，正文使用 14px，次要说明使用 12px，字体直接继承。图标使用 `@tabler/icons-react`，写在 `devDependencies` 中，打包进产物。

> [!WARNING]
> **不要使用应用的 Tailwind 类**
>
> 应用的样式表只包含应用自己用到的类，插件中写的类不一定存在。

## 把工具结果显示成卡片

后端的工具在结果中返回一个代码块，模型把它写进回复，前端再按代码块的语言标识渲染组件。后端的写法见[把结果显示成卡片](./host.md#把结果显示成卡片)，前端的写法如下：

```ts
interface WeatherCardData {
  city: string
  high: number
  low: number
}

function parseWeatherCard(content: string): WeatherCardData | null {
  try {
    const value = JSON.parse(content) as Partial<WeatherCardData>
    return typeof value.city === 'string' && typeof value.high === 'number' && typeof value.low === 'number'
      ? { city: value.city, high: value.high, low: value.low }
      : null
  }
  catch {
    return null
  }
}

ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  markdownBlocks: [{
    lang: 'acme-weather-card',
    parse: parseWeatherCard,
    component: WeatherCard,
    plainText: (data: WeatherCardData) => t('card.plain', { city: data.city, low: data.low, high: data.high }),
  }],
})
```

```tsx
function WeatherCard({ data }: { data: WeatherCardData }) {
  const { t } = useMessages(messages)
  return (
    <section className="acme-weather-card">
      <p>{t('card.title', { city: data.city })}</p>
      <p>{`${data.low}–${data.high}°C`}</p>
    </section>
  )
}
```

卡片的显示规则如下：

- 只有位于顶层且已经闭合的代码块才会替换成组件。流式输出的过程中，未闭合的代码块仍显示为普通代码块。
- 模型不一定会原样输出内容，所以 `parse` 要检查必需字段的类型，多余的字段可以忽略。它返回 `null` 时，内容按普通代码块显示，不会丢失。
- 用户复制整条消息时，`plainText` 返回的文字会替换这个代码块。不提供时，复制的是原始代码块。
- 语言标识会写入模型输出和历史会话，发布后不要修改，否则旧会话中的卡片会退回为普通代码块。它在所有插件之间必须唯一，建议以插件 id 开头。

打开历史会话时，卡片同样会被挂载，所以不要在挂载时自动执行有副作用的操作。插件卸载后，历史会话中的卡片也会退回为普通代码块，内容不会丢失。

## 增加页面

`view` 在导航栏中增加一个入口，点击后在主内容区显示插件的页面，与「聊天」并列：

```ts
import { IconSun, IconSunFilled } from '@tabler/icons-react'

ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  view: {
    component: WeatherPage,
    rail: { label: () => t('name'), icon: IconSun, activeIcon: IconSunFilled, order: 100 },
    toolbar: { title: () => t('name') },
  },
})
```

一个页面由三部分组成：导航栏入口 `rail`、顶栏 `toolbar` 和内容组件 `component`。

`rail` 需要成对提供两个图标：未选中时用线框图标，选中时用同形状的实心图标，`@tabler/icons-react` 中的实心图标以 `Filled` 结尾。`order` 决定入口的位置，应用自带的入口使用 10、20、30，插件应使用更大的值。

导航栏的位置有限。不需要常驻入口的页面，可以改用 `more` 放进导航栏的「更多」菜单，见[增加功能页](#增加功能页)。`rail` 和 `more` 都不提供时，页面不会出现在导航栏中，只能由插件通过 `useFeatureActions(featureId).openView()` 打开，例如从设置页跳转过去。没有 `rail` 的页面都没有右侧栏。

`toolbar` 决定顶栏左侧显示的内容。`{ title }` 按统一样式显示标题。如果页面需要页签，可以用 `{ tabs: Component }` 把这个区域交给你的组件绘制。它也可以是一个返回这两种结构的函数，结果变化时调用 `invalidate()`。

`component` 不接收 props，需要的数据从插件的状态或 `useWorkspace()` 读取。根元素要撑满主内容区，例如设置 `display: flex; flex-direction: column; height: 100%; min-height: 0`。页头可以使用 `PageHeading`，滚动区域可以使用 `ScrollArea`。

### 使用右侧栏

页面默认没有右侧栏。设置 `sidePanel: 'browser'` 后，页面可以借用应用的右侧栏浏览器，用 `useOpenInApp()` 在其中打开网页链接。设置 `sidePanel: 'tab'` 后，右侧栏放置本功能的[标签](#增加右侧栏标签)，这个标签应声明为 `singleton`。

页面用 `session` 托管会话时（2.7.0 起），有会话时右侧栏属于那个会话，与聊天页相同，不受 `sidePanel` 限制；`session` 返回 `null` 时才按 `sidePanel` 使用页面自己的右侧栏。两边的标签各自保留，切换会话时互不影响。

### 支持前进和后退

默认情况下，前进、后退的历史只记录用户进入过这个页面，不区分页面内部的位置。如果页面内部有多个位置，例如多个页签，可以提供 `view.history`，让这些位置也进入历史：

```ts
const history = {
  current: () => state.getSnapshot().city,
  restore: (city: string) => state.selectCity(city),
  isRestorable: (city: string) => state.hasCity(city),
}
```

`current()` 返回当前位置的 key，返回值变化后调用 `invalidate()` 就会记录一条历史。用户前进或后退时，应用先打开页面，再调用 `restore()` 切换到对应的位置。`isRestorable()` 返回 `false` 的位置会被跳过。图表周期、缩放比例这类不应进入历史的状态，不要写入 key。历史只保存在内存中，应用重启后不再保留。

用户通过导航打开页面时，应用会调用 `view.onOpen`，包括点击导航栏、前进后退和插件自身的跳转。设置盖在页面上时，关掉设置或后退回到这个页面不算重新打开，不会调用。如果希望用户每次进入时都回到首页，可以在其中重置状态。

### 增加功能页

从契约 2.1.0 起，页面可以用 `more` 代替 `rail`，作为功能页放进导航栏的「更多」菜单。「更多」菜单只在有功能页时出现，其中的条目按 `order` 升序排列。同时提供 `rail` 和 `more` 时以 `rail` 为准，一个功能只占一个导航位置。

```ts
import { IconSun } from '@tabler/icons-react'

ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  view: {
    component: WeatherPage,
    more: { label: () => t('name'), icon: IconSun, order: 100 },
    toolbar: { title: () => t('name') },
  },
})
```

功能页回答用户「现在怎样、有什么、怎么用」，配置项留在设置页。页面外壳用 `FeaturePage`，内容按用户所处的阶段选用不同的部件：还没有开始使用时用 `FeatureIntro` 介绍功能并给出主操作；正在使用时，第一张卡片用 `FeatureStatus` 显示状态，再用 `FeatureStats`、`FeatureSteps`、`FeatureTiles` 展示关键数字、待办步骤和常用入口。不要把功能页排成一列设置行。

```tsx
import { Button, FeatureIntro, FeaturePage, FeatureStatus, useFeatureActions, useMessages } from '@ftai/plugin-sdk/app'
import { IconBell, IconMapPin, IconSettings, IconSun } from '@tabler/icons-react'
import { useSyncExternalStore } from 'react'

function WeatherPage() {
  const { t } = useMessages(messages)
  const { openSettings } = useFeatureActions('acme-weather')
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
  return (
    <FeaturePage
      title={t('name')}
      actions={(
        <Button variant="outline" size="sm" onClick={() => openSettings()}>
          <IconSettings size={16} />
          {t('page.settings')}
        </Button>
      )}
    >
      {snapshot.refreshedAt === null
        ? (
            <FeatureIntro
              icon={IconSun}
              title={t('page.introTitle')}
              description={t('page.introDescription')}
              points={[
                { key: 'city', icon: IconMapPin, title: t('page.points.city'), description: t('page.points.cityHint') },
                { key: 'card', icon: IconSun, title: t('page.points.card'), description: t('page.points.cardHint') },
                { key: 'alert', icon: IconBell, title: t('page.points.alert'), description: t('page.points.alertHint') },
              ]}
              action={<Button onClick={state.refresh}>{t('refresh')}</Button>}
            />
          )
        : (
            <FeatureStatus
              tone="active"
              title={snapshot.city}
              action={<Button variant="outline" size="sm" onClick={state.refresh}>{t('refresh')}</Button>}
            />
          )}
    </FeaturePage>
  )
}
```

插件没有设置页而有功能页时，侧栏「插件」页面的插件详情中会显示「打开」按钮，点击后打开这个页面。各部件的 props 见[功能页](./reference/app-api.md#功能页)。

## 增加设置页

`settings` 为插件增加一个设置页。它不会向「设置 → 模型」注册个人订阅，也不会授权插件使用用户的订阅额度。[订阅模型接口](../architecture.md#一方插件的订阅模型接口)只供一方插件使用。

例如：

```ts
import { IconSun } from '@tabler/icons-react'

ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  settings: {
    label: () => t('name'),
    icon: IconSun,
    group: 'integrations',
    order: 100,
    component: WeatherSettings,
  },
})
```

设置页不占设置窗口的侧边栏。用户在侧栏的「插件」页面打开插件详情，点击「设置」按钮进入；插件自己的界面也可以通过 `useFeatureActions('acme-weather').openSettings()` 直接打开它。`group` 和 `order` 是必填字段，但已经不再生效，保留它们是为了兼容已发布的插件。

页面内容要由 `SettingsPage`、`SettingsGroup` 和 `SettingsRow` 组成，这样外观才能与应用自带的设置页一致。标题、卡片容器、列宽和分隔线都由这三个组件提供，不要自行绘制。

```tsx
import { preferences, SettingsGroup, SettingsPage, SettingsRow, Switch, useMessages } from '@ftai/plugin-sdk/app'
import { useEffect, useState } from 'react'

const prefs = preferences('acme-weather')

function WeatherSettings() {
  const { t } = useMessages(messages)
  const [celsius, setCelsius] = useState(true)
  useEffect(() => {
    let active = true
    void prefs.get('celsius', true).then((saved) => {
      // 保存的值可能来自旧版本，使用前先检查类型
      if (active && typeof saved === 'boolean')
        setCelsius(saved)
    })
    return () => {
      active = false
    }
  }, [])
  return (
    <SettingsPage title={t('settings.title')} description={t('settings.description')}>
      <SettingsGroup>
        <SettingsRow
          title={t('settings.celsius')}
          action={(
            <Switch
              checked={celsius}
              aria-label={t('settings.celsius')}
              onCheckedChange={(value) => {
                setCelsius(value)
                void prefs.set('celsius', value)
              }}
            />
          )}
        />
      </SettingsGroup>
    </SettingsPage>
  )
}
```

`SettingsGroup` 的 `variant` 有三种取值：`rows`（默认）是设置行卡片，`form` 是带内边距的表单卡片，`plain` 用于空状态这类占满整页的内容。行右侧的控件通过 `SettingsRow` 的 `action` 传入，补充内容通过 `content` 或 `children` 传入。

`preferences()` 用来读写本机的偏好，键会自动加上功能 id 前缀，因此读不到应用和其他功能的偏好。卸载插件不会删除偏好，用户重新安装后仍会读到原来的值。

## 增加右侧栏标签

用 `sidePanelTab` 声明的插件标签与浏览器、终端共用右侧标签栏。每个功能最多声明一种标签，同一种标签可以打开多个。

```ts
import type { FeatureSidePanelTab, FeatureTab } from '@ftai/plugin-sdk/features'
import { IconSun } from '@tabler/icons-react'

interface ForecastTabData {
  city: string
}

const forecastTab: FeatureSidePanelTab<ForecastTabData> = {
  component: ForecastTab,
  icon: IconSun,
  title: tab => t('tab.title', { city: tab.data.city }),
  surfaces: ['side'],
  create: {
    label: () => t('tab.new'),
    available: () => true,
    data: () => ({ city: '北京' }),
  },
  persist: {
    save: data => ({ city: data.city }),
    restore: saved => (typeof saved.city === 'string' ? { city: saved.city } : null),
  },
}

ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  sidePanelTab: forecastTab,
})
```

推荐设置 `surfaces: ['side']`。为兼容旧插件，SDK 保留 `TabSurface` 类型、`surfaces` 数组和 `openFeatureTab` 的 `surface` 参数。旧插件在声明或调用时指定的 `'bottom'` 统一映射到右侧栏。

用户可以右键点击右侧标签栏的「＋」打开新建菜单，也可以使用浏览器新标签页中的工具。新标签的数据来自 `create.data()`。提供 `persist` 后，标签在应用重启后依然保留，`restore` 返回 `null` 表示丢弃这一项；不提供时，标签只保存在内存中。

其他可选字段包括：`singleton` 限制每个会话或固定页面只能打开一个标签，`minWidth` 提高右侧栏的最小宽度，`dispose` 在标签销毁时回收资源。

组件需要打开或修改标签时，使用 `useSidePanel()`：

```tsx
import { Button, useMessages, useSidePanel } from '@ftai/plugin-sdk/app'

function ForecastTab({ tab }: { tab: FeatureTab<ForecastTabData> }) {
  const { t } = useMessages(messages)
  const { updateFeatureTab } = useSidePanel()
  return (
    <Button onClick={() => updateFeatureTab<ForecastTabData>('acme-weather', tab.id, data => ({ ...data, city: '上海' }))}>
      {t('tab.title', { city: tab.data.city })}
    </Button>
  )
}
```

`openFeatureTab('acme-weather')` 用 `create.data()` 的数据新建一个标签。从契约 2.1.0 起，也可以直接传入数据，例如 `openFeatureTab('acme-weather', 'side', { city: '上海' })`，这时不调用 `create.available()` 和 `create.data()`；标签声明为 `singleton` 且已经打开时，只切换过去。只从其他位置打开、指向具体内容的标签，可以让 `create.available` 返回 `false`，这样它不会出现在右侧栏的新建入口中。`useSidePanel()` 是 hook，只能在组件中调用，组件卸载后它返回的方法随之失效。

## 增加菜单命令和快捷键

`commands` 注册菜单命令，也可以为命令绑定快捷键：

```ts
ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  commands: [{
    id: 'refresh',
    label: () => t('refresh'),
    run: state.refresh,
    appMenu: 'app',
    shortcut: { mac: 'mod+shift+y', other: 'mod+shift+y' },
  }],
})
```

`appMenu` 取 `'app'` 或 `'help'`，把命令放入对应的应用菜单；`accountMenu: { icon }` 把命令放入侧边栏的账号菜单。两者都不设置时，命令只能通过快捷键触发。`run` 不在组件中调用，因此不能使用 hook，应当直接操作插件的状态。

`available` 返回 `false` 时，命令的所有入口都会隐藏，快捷键也不再响应。结果随状态变化时，请调用 `invalidate()`。

快捷键全部小写，用 `+` 连接，修饰键按 `mod`、`ctrl`、`alt`、`shift` 的顺序排列，主键放在最后。`mod` 在 macOS 上是 ⌘，在其他平台上是 Ctrl。这些快捷键会列在应用的快捷键设置中，用户可以修改。选择快捷键前，请先查看应用已经占用的组合。如果你的组件会自行处理键盘输入（例如编辑器），可以用 `keyCombo()` 和 `useAppShortcut()` 判断某个按键是否应该交给应用。

## 增加斜杠命令

`slashCommands` 在输入框的斜杠菜单中增加命令，排在应用自己的命令之后、Skill 之前。这些命令直接运行你的代码，不经过模型：

```ts
ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  slashCommands: [{
    id: 'refresh',
    name: '/acme-weather-refresh',
    title: () => t('slash.title'),
    description: () => t('slash.description'),
    available: session => !session.isNew,
    async run(_session, ui) {
      state.refresh()
      ui.showNotice('success', t('slash.done'))
      return true
    },
  }],
})
```

`name` 是 `/` 加一段不含空白和 `/` 的文字。它与应用自己的命令（`/goal`、`/compact`、`/mcp`、`/init`）或先注册的命令重名时，这一条会被跳过，比较时不区分大小写。

`run` 返回 `true` 时，输入框中的命令文字会被清除；如果会话已经切换，或者这段文字已被修改，就不做改动。`run` 不在组件中调用，要提示结果时请使用第二个参数的 `ui.showNotice()`。会话正在运行时，菜单只列出标注了 `whileBusy` 的命令。

## 扩展输入框

`composer` 可以在聊天输入框的工具条和状态行放置组件，也可以在发送前进行检查：

```ts
ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  composer: {
    toolbar: RainBadge,
    status: { component: RainBadge, visible: session => !session.isNew },
    async beforeSend(request, signal) {
      signal.throwIfAborted()
      return request.kind === 'goal' ? 'cancel' : 'proceed'
    },
  },
})
```

组件和钩子收到的 `session` 是这个输入框所属的会话。右侧栏的侧聊也有自己的输入框，所以请使用传入的 `session`，不要读取全局的当前会话。没有打开任何会话时，这些组件不会渲染；还没有发出第一条消息的新对话也算会话，这时 `session.isNew` 为 `true`。工具条组件中的文字可以加上 `composer-toolbar-detail` 类，窗口变窄时它们会和应用自己的文字一起隐藏。

状态行显示在输入框上方的状态卡中，和排队的消息、待办、Goal 等排在一起。打开「+」、`/`、`@` 菜单或 MCP 面板，或者出现审批与提问卡片时，整张状态卡会暂时隐藏，组件不会卸载，其中的状态会保留。

`beforeSend` 在消息发出前运行，抛出错误或返回 `'proceed'` 以外的值都视为取消，这时草稿会保留，并提示用户消息没有发出。它覆盖界面上的所有发送方式，包括输入框发送、运行中追问、开始 Goal、空状态的示例问题、编辑重发和 MCP 应用代发。编辑重发时，钩子在分叉之前针对原会话运行。定时任务、远程控制等不经过界面的发送不会触发它。

## 在对话摘要中增加区块

聊天区的「对话摘要」卡片列出与当前会话相关的概要信息，用户可以在聊天顶栏显示或隐藏它。从契约 2.1.0 起，插件可以用 `chatSummary` 在卡片中增加一个区块，排在应用自己的工作区信息之后：

```ts
ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  chatSummary: WeatherSummary,
})
```

组件的 props 是 `{ sessionId }`，即卡片所属的会话。切换会话时整张卡片会重新创建，不会保留上一个会话的状态。区块的外壳用 `ChatSummarySection`，每一行用 `ChatSummaryRow`，没有内容时返回 `null`，不占用位置。卡片只放概要，完整的内容请放在插件自己的标签中，在行的 `onClick` 中用 `useSidePanel().openFeatureTab(id, 'side', data)` 打开。示例见[对话摘要](./reference/app-api.md#对话摘要)。

## 横幅、浮层与其他位置

以下挂载点各接收一个组件。这些组件会一直挂载，由组件自己决定是否显示，不需要显示时渲染为空即可。这些位置很容易打扰用户，请不要用来放广告或与当前任务无关的内容。

| 字段          | 位置                       | 适用场景                   |
| ------------- | -------------------------- | -------------------------- |
| `banner`      | 主内容区顶部               | 需要用户注意的持续状态     |
| `overlay`     | 主界面根部                 | 弹窗，例如首次使用的引导   |
| `chatOverlay` | 聊天区内                   | 跟随会话的提示             |
| `railFooter`  | 导航栏底部、设置按钮上方   | 常驻小按钮，例如新内容提示 |
| `chatHeader`  | 聊天标题栏中、项目图标之前 | 与当前会话相关的标记       |

`chatOverlay` 的 props 是 `{ sessionId, blocked }`。聊天区有其他提示、文件正在拖入或者设置页已打开时，`blocked` 为 `true`。这时浮层不应该显示，也不应该记作用户已经看到。

`setup` 不对应界面位置，用于运行与组件无关的逻辑。应用只调用它一次，不会因为组件重新挂载而重复执行，它返回的清理函数在功能注销时调用：

```ts
ctx.ftaiFeatures.register({
  id: 'acme-weather',
  name: () => t('name'),
  description: () => t('description'),
  setup: () => {
    const timer = setInterval(state.refresh, 10 * 60 * 1000)
    return () => clearInterval(timer)
  },
})
```

还有几个使用较少的字段：

- `sessionGroups` 把侧边栏项目下的会话收进可折叠的分组。
- `sessionDriver` 用于支持能在桌面端之外驱动会话的客户端，例如手机远程控制。
- `sessionMark`（2.6.0 起）给插件创建的会话在侧边栏行尾加一个图标，还可以在删除确认框中说明会一并删除的数据。
- `externalApp`（2.2.0 起）声明这个功能是某个外部应用在桌面端的界面，与 `ftai app --profile` 启动的外部应用配合使用。
- `alwaysOn` 和 `listed` 供随应用发布的功能使用，决定它们在「功能与插件」页中是否可以关闭、是否列出。第三方插件不要设置 `alwaysOn`；`listed` 返回 `false` 时，功能页也不会出现在「更多」菜单中。

它们的类型和行为见[挂载点](./reference/slots.md)。

## 使用应用提供的组件

在行情图表工具栏中，可以用 `DropdownMenuLabel` 标记工具分组，用同一个 `DropdownMenuRadioGroup` 表示跨组单选。把当前工具传给 KLineChart 的 `drawingTool`，绘制完成或取消后按 `onDrawingToolChange` 的回传值更新选中状态。竖线、箭头、三角形和椭圆的锚点约定见[应用组件与 API](./reference/app-api.md)。

`@ftai/plugin-sdk/app` 提供按钮、开关、弹窗、菜单、输入框、提示、滚动区域、Markdown 正文、功能页与对话摘要的部件和行情图表等组件，以及当前会话、偏好、日志、打开链接等 API：

```ts
import { Button, Dialog, DialogContent, useShellNotice, useWorkspace } from '@ftai/plugin-sdk/app'
```

这个入口只包含类型声明，运行时使用应用自身的实现，所以要在 `ftai.client.external` 中声明 `@ftai/client-app`。所有以 `use` 开头的 API 都是 hook，只能在组件中调用。完整列表见[应用组件与 API](./reference/app-api.md)。

简短说明用 `Tooltip`，提示内容默认不接收指针事件。需要把鼠标移入浮层查看详情时用 `HoverCard`，需要操作按钮或链接时用 `Popover`。见[弹出层和提示](./reference/app-api.md#弹出层和提示)。

应用的 store、服务层和领域模型不对插件开放，用户身份、账号信息和会改变应用状态的操作也不开放。

## 插件停用时界面如何变化

插件停用、卸载或升级时，它注册的内容会被自动移除，你不需要处理这些情况，但应该了解用户会看到什么：

- 正在查看插件页面的用户回到聊天，正在查看插件设置页的用户回到「常规」设置页。插件在导航栏或「更多」菜单中的入口消失。
- 插件的标签在所有会话中关闭。这时不会调用 `dispose`，重新启用后标签也不会恢复。
- 菜单命令和快捷键消失。用户修改过的快捷键会保留，重新启用后继续生效。
- 卡片退回为普通代码块，对话摘要中插件的区块消失。
- 输入框中的组件和斜杠命令消失，正在等待 `beforeSend` 的发送按取消处理。
- 插件的样式从页面中移除。

## 加载失败和命名冲突

插件前端加载失败，或者 `apply` 抛出错误时，影响范围只限于这个插件，应用照常启动。

插件之间发生命名冲突时，先注册的优先，后注册的会被拒绝或跳过，并在[日志](./troubleshooting.md#查看日志)中记录一条错误。这个结果在注册时就确定了，即使先注册的插件之后被停用，被拒绝的内容也不会自动补上。
