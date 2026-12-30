---
description: 插件前端可以从 @ftai/plugin-sdk/app 使用的 React 组件、功能页与对话摘要的部件、行情图表，以及读取应用状态和执行应用操作的 API。
---

# 应用组件与 API

插件前端通过 `@ftai/plugin-sdk/app` 使用应用提供的组件和 API，全部是具名导出：

```ts
import { Button, SettingsPage, useWorkspace } from '@ftai/plugin-sdk/app'
```

这个入口只包含类型声明。构建预设会把它转为请求 `@ftai/client-app`，运行时使用应用自身的实现，所以 `ftai.client.external` 中要声明 `@ftai/client-app`。在单元测试中，这些导出并不存在，需要自行提供替身，例如使用 `vi.mock`。

名称以 `use` 开头的导出是 hook，只能在组件中调用。组件卸载后，hook 返回的方法随之失效。

本页对应插件契约 2.5.0。表格只列出组件特有的 props，组件还接受相应原生元素的属性，例如 `className`、`aria-label`。完整的类型见 SDK 的 `lib/app.d.ts`。

标注了「2.1.0 起」的导出是契约 2.0.0 之后加入的，使用它们时请把 `ftai.contract` 提高到 `^2.1.0` 或更高。在实现更早契约的 FtAi 上，这些导出不存在。

## 按钮和表单

| 组件       | props                                                                                                                                                                                                  | 说明                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `Button`   | `variant?`：`default`、`destructive`、`outline`、`secondary`、`ghost`、`link`<br>`size?`：`xs`（24px）、`sm`（28px）、`md`（32px，默认）、`lg`（36px）、`xl`（44px，只用于整窗引导、登录、授权页的全宽主操作），图标按钮 `icon-xs`、`icon-sm`、`icon`、`icon-lg`<br>`asChild?` | 默认 `type="button"`。按钮里图标的尺寸由 `size` 决定。`asChild` 把按钮样式交给唯一的子元素 |
| `Switch`   | `checked`、`onCheckedChange(value)`、`size?`：`md`（默认）、`sm` | 受控开关。`sm` 用于菜单和工具条里的行内开关 |
| `Checkbox` | `checked`（`true`、`false` 或 `'indeterminate'`）、`onCheckedChange(value)` | 受控复选框。`label` 用 `htmlFor` 指向它的 `id` 即可点击切换 |
| `Input`    | 原生 `input` 属性，如 `value`、`onChange`、`defaultValue`；`size?`：`md`（32px，默认）、`sm`（28px） | 单行输入框，高度与按钮同档。出错时设 `aria-invalid` |
| `Textarea` | 原生 `textarea` 属性                                                                                                                                                                                   | 多行输入框                                                 |

## 状态与提示

| 组件        | props | 说明 |
| ----------- | ----- | ---- |
| `Badge`     | `tone?`：`neutral`（默认）、`info`、`success`、`warning`、`danger` | 小标签、状态胶囊和计数。颜色只给需要用户留意的状态 |
| `StatusDot` | `tone?`（同上）、`label?` | 6px 状态圆点。有 `label` 时朗读，否则对读屏隐藏 |
| `Spinner`   | `size?`：`sm`（14px，默认）、`md`（16px）、`label?` | 加载转圈，颜色跟随文字 |
| `Notice`    | `tone?`：`info`（默认）、`success`、`warning`、`danger`；`title`、`children?`、`action?` | 行内结果与错误提示。`title` 是一句话结论，`children` 是灰色补充说明，`action` 放右侧操作 |
| `EmptyState` | `icon?`、`title`、`description?`、`action?`、`fill?`、`tone?` | 列表、页面、搜索没有内容时显示。图标传元素，尺寸和颜色由组件决定。`fill` 撑满所在区域并居中；`tone="destructive"` 用于内容打不开，`tone="intro"` 用于还没开始用的功能的首屏介绍 |
| `Progress`  | `value?`（0–1）、`tone?`：`primary`（默认）、`warning`、`danger`；`label` | 进度条。不给 `value` 表示进行中但总量未知；用量类指标可传 `role="meter"` |
| `Skeleton`  | 原生 `div` 属性 | 加载占位条，尺寸由调用方给 |

## 弹窗

| 组件                | props                                                 | 说明                                                                 |
| ------------------- | ----------------------------------------------------- | -------------------------------------------------------------------- |
| `Dialog`            | `open?`、`onOpenChange?(open)`                        | 弹窗的外层容器                                                       |
| `DialogContent`     | `size?`：`sm`（384px）、`md`（448px，默认）、`lg`（576px）；`hideClose?`、`onOpenAutoFocus?`、`onCloseAutoFocus?` | 内容区，管理焦点。宽度用 `size`，不写 `max-w-*`。`hideClose` 隐藏关闭按钮，例如提交过程中不允许关闭 |
| `DialogHeader`      | `icon?` 和原生 `div` 属性                             | 头部，放置标题和说明。`icon` 是标题左侧的图标，尺寸由组件决定，颜色写在图标上 |
| `DialogTitle`       | 原生 `h2` 属性                                        | 标题，用于无障碍关联                                                 |
| `DialogDescription` | 原生 `p` 属性                                         | 说明，屏幕阅读器也会朗读                                             |
| `DialogFooter`      | 原生 `div` 属性                                       | 底部按钮区                                                           |

用户按 Esc、点击遮罩层或关闭按钮时，`Dialog` 通过 `onOpenChange` 通知关闭。确认框也用这些组件组合：

```tsx
<Dialog open={open} onOpenChange={setOpen}>
  <DialogContent>
    <DialogHeader>
      <DialogTitle>{t('dialog.title')}</DialogTitle>
      <DialogDescription>{t('dialog.description')}</DialogDescription>
    </DialogHeader>
    <DialogFooter>
      <Button variant="outline" onClick={() => setOpen(false)}>{t('cancel')}</Button>
      <Button onClick={save}>{t('save')}</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
```

## 弹出层和提示

| 组件             | props                                                                                                                                    | 说明                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `Popover`        | `open?`、`onOpenChange?(open)`                                                                                                           | 弹出层的外层容器                              |
| `PopoverTrigger` | `asChild?`                                                                                                                               | 打开弹出层的按钮                              |
| `PopoverAnchor`  | `asChild?`                                                                                                                               | 独立的定位锚点，不必是可点击的按钮            |
| `PopoverContent`   | `side?`、`align?`、`sideOffset?`（默认 8）、`collisionPadding?`（默认 8）、`onOpenAutoFocus?`、`onCloseAutoFocus?`、`onInteractOutside?` | 内容区                                        |
| `HoverCard`        | `open?`、`defaultOpen?`、`onOpenChange?(open)`、`openDelay?`、`closeDelay?`                                                              | 悬停详情浮卡的外层容器                        |
| `HoverCardTrigger` | `asChild?`                                                                                                                               | 悬停或聚焦触发区域                            |
| `HoverCardContent` | `side?`、`align?`、`sideOffset?`（默认 6）、`alignOffset?`、`collisionPadding?`（默认 8）、`solid?`（实心底，盖在列表和卡片上时用） | 悬停详情浮卡内容区                            |
| `Tooltip`        | 无                                                                                                                                       | 悬停提示的外层容器，应用已提供所需的 Provider |
| `TooltipTrigger` | `asChild?`                                                                                                                               | 触发区域                                      |
| `TooltipContent` | `side?`                                                                                                                                  | 提示内容默认不接收指针事件；交互放在触发器上 |

```tsx
<Tooltip>
  <TooltipTrigger asChild>
    <Button size="icon-sm" variant="ghost" aria-label={t('refresh')} onClick={refresh}>
      <IconRefresh size={16} />
    </Button>
  </TooltipTrigger>
  <TooltipContent>{t('refresh')}</TooltipContent>
</Tooltip>
```

## 菜单

| 组件                      | props                                                                    | 说明                                                                       |
| ------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `DropdownMenu`            | `open?`、`onOpenChange?(open)`                                           | 下拉菜单的外层容器                                                         |
| `DropdownMenuTrigger`     | `asChild?`                                                               | 打开菜单的元素                                                             |
| `DropdownMenuContent`     | `side?`、`align?`、`onCloseAutoFocus?`                                   | 菜单内容。菜单项已经把焦点移到别处（如打开了输入框）时，收起后不会抢回触发处 |
| `DropdownMenuItem`        | `disabled?`、`variant?`：`default`、`warning`、`destructive`、`onSelect?(event)` | 菜单项，`onSelect` 可以阻止默认的关闭。删除、移除用 `destructive`，需要留意的项用 `warning`，不要自己写颜色 |
| `DropdownMenuLabel`       | `children`、`className?`                                                  | 菜单分组标题，键盘导航会跳过标题                                           |
| `DropdownMenuRadioGroup`  | `value?`、`onValueChange?(value)`                                        | 一组单选项                                                                 |
| `DropdownMenuRadioItem`   | `value`、`disabled?`、`onSelect?(event)`                                 | 单选项，选中时右侧显示对勾                                                  |
| `DropdownMenuCheckboxItem` | `checked?`、`onCheckedChange?(checked)`、`disabled?`、`onSelect?(event)` | 勾选项，选中时右侧显示对勾                                                  |
| `DropdownMenuSeparator`   | `className?`                                                             | 分隔线                                                                     |
| `ContextMenu`             | `onOpenChange?(open)`、`modal?`                                          | 右键菜单的外层容器。列表可以设置 `modal={false}`，允许直接右键换目标       |
| `ContextMenuTrigger`      | `asChild?`、`disabled?`                                                  | 响应右键和键盘的区域                                                       |
| `ContextMenuContent`      | `onCloseAutoFocus?`                                                      | 菜单内容。菜单项已经把焦点移到别处（如打开了输入框）时，收起后不会抢回触发处 |
| `ContextMenuItem`         | `disabled?`、`variant?`（同 `DropdownMenuItem`）、`onSelect?(event)` | 菜单项，图标放在文字之前                                                   |
| `ContextMenuCheckboxItem` | `checked?`、`onCheckedChange?(checked)`、`disabled?`、`onSelect?(event)` | 勾选项。在 `onSelect` 中调用 `preventDefault()` 后菜单不关闭，可以连续勾选 |
| `ContextMenuSeparator`    | 无                                                                       | 分隔线                                                                     |
| `ContextMenuSub`          | `open?`、`onOpenChange?(open)`                                           | 子菜单的外层容器                                                           |
| `ContextMenuSubTrigger`   | `disabled?`                                                              | 打开子菜单的一项，右侧自带箭头                                             |
| `ContextMenuSubContent`   | 原生 `div` 属性                                                          | 子菜单内容                                                                 |

## 页面结构

| 组件              | props                                                                                          | 说明                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `SettingsPage`    | `title`、`description?`、`back?`、`onBack?`、`titleSuffix?`、`action?`、`toolbar?`、`footer?`  | 设置页的外层容器，包含页头和纵向排列的分组                                                                                      |
| `SettingsGroup`   | `title?`、`description?`、`variant?`、`titlePrefix?`、`titleSuffix?`、`action?`                | 设置页中的一个分组。`variant` 取 `rows`（默认）、`form` 或 `plain`                                                              |
| `SettingsRow`     | `title`、`description?`、`truncateTitle?`、`titleSuffix?`、`action?`、`content?`、`attention?`、`className?` | 分组中的一行。`action` 是行右侧的控件，`attention` 给要用户处理的行铺警示底色，补充内容通过 `content` 或 `children` 传入                                                |
| `PageHeading`     | `title`、`description?`、`titleSuffix?`、`actions?`                                            | 页面标题区                                                                                                                      |
| `ScrollArea`      | `viewportClassName?`、`viewportRef?`、`onScroll?`、`scrollbars?`                               | 覆盖式滚动区域。`scrollbars` 取 `vertical`（默认）、`horizontal` 或 `both`，没有滚动条的方向不滚动                              |
| `MarkdownView`    | `source`、`allowRemoteImages?`、`className?`                                                   | 显示一段 Markdown，与聊天正文使用同一套渲染和净化逻辑，但不执行插件的自定义代码块。`allowRemoteImages` 只应在内容来源可信时开启 |
| `ColResizeHandle` | `tooltip?`、`highlight?`、`disabled?`、`edge?`，以及指针事件                                   | 调整列宽的拖拽手柄                                                                                                              |

`ColResizeHandle` 要与 `useColResize()` 配合使用：

```ts
const { startResize, resize, finishResize } = useColResize({
  width: () => state.getSnapshot().width,
  min: () => 200,
  max: () => 600,
  // 拖拽过程中调用，参数已经过最小值和最大值的限制
  onResize: width => state.setWidth(width),
  // 每次拖拽结束时调用，可以在这里保存宽度
  onFinish: () => void state.saveWidth(),
})
```

把手柄的 `onPointerDown`、`onPointerMove`、`onPointerUp`、`onPointerCancel` 分别交给 `startResize`、`resize`、`finishResize`、`finishResize`。组件卸载时，这个 hook 会释放指针捕获和监听。选项中还有可选的 `edge()` 和 `onStart()`。

## 功能页

以下组件用于搭建放进「更多」菜单的[功能页](../ui.md#增加功能页)，从契约 2.1.0 起提供。功能页回答「现在怎样、有什么、怎么用」，内容按用户所处的阶段选用不同的部件组合，不要排成一列设置行；配置项留在设置页。

| 组件              | props                                                            | 说明                                                                                                   |
| ----------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `FeaturePage`     | `title`、`description?`、`titleSuffix?`、`actions?`、`onBack?`、`onScroll?` | 功能页的外层容器，整页滚动，列宽与设置页相同。`actions` 放在页头右侧，例如设置入口。页内的二级页传 `onBack`，标题左侧显示返回键。`ref` 指向滚动容器 |
| `FeatureIntro`    | `icon`、`title`、`description`、`points`、`action`               | 用户还没有开始使用功能时的首屏：图标、标题、说明、三个要点和一个主操作                                 |
| `FeatureStatus`   | `tone`、`title`、`detail?`、`action?`                            | 功能使用中的第一张卡片，显示状态、说明和操作，`children` 是同一张卡片中下方的内容                      |
| `FeatureStats`    | `items`                                                          | 卡片中并排的几个关键数字                                                                               |
| `FeatureSteps`    | `steps`                                                          | 用户需要按顺序完成的几个步骤，每一步的行尾可以放按钮                                                   |
| `FeatureTiles`    | `items`                                                          | 并排的几个块，可以是可点击的入口，也可以是用法说明                                                     |
| `FeatureBadge`    | `icon`                                                           | 功能页卡头的图标，直接显示图标，不垫底色块                                                                                     |
| `FeatureMonogram` | `name`                                                           | 用名字的首字作头像，用于人、会话、团队和账户。名字开头括号中的前缀不计入                               |

各组件的数据结构如下，`icon` 的类型都是 `FeatureIcon`，可以直接使用 `@tabler/icons-react` 的图标：

| 字段                       | 结构                                             | 说明                                                                              |
| -------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `FeatureIntro` 的 `points` | `{ key, icon, title, description }[]`            | 要点列表                                                                          |
| `FeatureStatus` 的 `tone`  | `'active' \| 'idle' \| 'attention'`              | 分别表示正常运行、已停止和需要用户处理                                            |
| `FeatureStats` 的 `items`  | `{ key, value, label, onClick? }[]`              | `value` 是已经按语言格式化的文字。提供 `onClick` 的数字可以点击，跳到它代表的内容 |
| `FeatureSteps` 的 `steps`  | `{ key, title, hint?, action? }[]`               | `action` 是行尾的控件                                                             |
| `FeatureTiles` 的 `items`  | `{ key, icon, title, description?, onClick? }[]` | 提供 `onClick` 的块可以点击，不提供的只作说明                                     |

## 对话摘要

以下两个组件用于绘制 [`chatSummary`](./slots.md#chatsummary) 区块，从契约 2.1.0 起提供。下面的区块列出当前会话关注的城市，点击一行时在右侧栏打开这个城市的标签：

| 组件                 | props                                          | 说明                                                                                                                                 |
| -------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `ChatSummarySection` | `title`、`count?`、`action?`                   | 摘要卡片中的一个区块，`children` 是其中的行。`count` 显示在标题之后，是已经按语言格式化的文字；`action` 放在标题行右侧               |
| `ChatSummaryRow`     | `icon`、`label`、`meta?`、`title?`、`onClick?` | 区块中的一行：图标、单行截断的文字和行尾的短信息 `meta`。`title` 是悬停时显示的全文，例如路径或网址；提供 `onClick` 时这一行可以点击 |

```tsx
import { ChatSummaryRow, ChatSummarySection, useMessages, useSidePanel } from '@ftai/plugin-sdk/app'
import { IconSun } from '@tabler/icons-react'

function WeatherSummary({ sessionId }: { sessionId: string }) {
  const { t, n } = useMessages(messages)
  const { openFeatureTab } = useSidePanel()
  const cities = useWatchedCities(sessionId)
  if (cities.length === 0)
    return null
  return (
    <ChatSummarySection title={t('summary.title')} count={n(cities.length)}>
      {cities.map(city => (
        <ChatSummaryRow
          key={city}
          icon={IconSun}
          label={city}
          onClick={() => openFeatureTab('acme-weather', 'side', { city })}
        />
      ))}
    </ChatSummarySection>
  )
}
```

示例中的 `useWatchedCities` 代表插件自己读取数据的 hook，例如调用一个接收 `sessionId` 的 Remote 方法，读取后端会话投影中的关注列表。

## 行情图表

插件可以使用与聊天中行情卡片相同的图表组件。它只显示传入的数据，不会请求行情。

| 导出                | 说明                                                         |
| ------------------- | ------------------------------------------------------------ |
| `StockChart`        | 图表组件，支持分时和 K 线、副图和指标                        |
| `stockChartOptions` | 图表支持的副图、叠加指标和量比基准天数，只读，顺序即菜单顺序 |

图表中的数值使用 decimal.js 的 `Decimal` 类型。插件可以把 decimal.js 打包进产物，它创建的实例可以与应用中的实例正常运算。成交量的单位是手。

```ts
type StockChartSeries
  = | { kind: 'intraday', points: StockChartPoint[] }
    | { kind: 'candlesticks', candles: StockChartCandle[] }

interface StockChartPoint {
  timeMillis: number
  price: Decimal
  turnover: Decimal
  volume: Decimal
}

interface StockChartCandle {
  openTimeMillis: number
  closeTimeMillis: number
  open: Decimal
  high: Decimal
  low: Decimal
  close: Decimal
  turnover: Decimal
  volume: Decimal
}
```

常用的 props 如下。可选 prop 都接受 `undefined`：

| prop                                           | 说明                                                      |
| ---------------------------------------------- | --------------------------------------------------------- |
| `series`                                       | 必填，分时点或 K 线数据                                   |
| `description`                                  | 必填，屏幕阅读器朗读的图表说明                            |
| `previousClose?`                               | 昨收价                                                    |
| `pricePrecision?`                              | 价格的小数位数：头部、十字线、价格轴与最新价标签，缺省 2；ETF 等最小报价单位 0.001 元的品种传 3 |
| `compact?`                                     | 列表中的小图，不绘制坐标轴和十字线                        |
| `fill?`                                        | 高度随容器伸缩，默认是固定高度                            |
| `detail?`、`detailName?`、`detailPeriod?`      | 详情样式，在图表上方显示名称、周期和当前数据点的数值      |
| `indicators?`                                  | 要绘制的指标，例如 `MA5`、`BOLL`、`MACD`                  |
| `indicatorData?`                               | 由调用方提供的指标数据，提供后不再按 `indicators` 计算    |
| `candleInterval?`                              | 当前 K 线周期，例如 `1d`、`5m`                            |
| `candleRange?`、`onCandleRangeChange?`         | K 线的时间范围，由调用方按标的保存                        |
| `candleZoomRange?`、`onCandleZoomRangeChange?` | K 线的缩放区间，由调用方按标的保存                        |
| `candleMarks?`                                 | K 线顶部的外部事件标记，例如除权除息                      |
| `onReachStart?`                                | 可缩放 K 线的窗口左侧剩不到一屏时触发，可以加载更早的数据 |
| `onCandleDblclick?`                            | 双击详情 K 线的某一根时触发                               |
| `engine?`                                      | 绘制详情 K 线（`detail`、`fill` 且不 `compact`，含 `gridNavigation` 的只读格子）的图表库：`echarts`（缺省）、`klinecharts` 或 `lightweightCharts`（TradingView Lightweight Charts），其余图都用 `echarts` |
| `chartStyle?`                                  | `lightweightCharts` 主图的画法：`candles`（缺省）、`hollowCandles`、`bars`、`line`、`area` 或 `baseline` |
| `priceScaleMode?`、`onPriceScaleModeChange?`   | `lightweightCharts` 主图价格轴：`normal`（缺省）、`percentage` 或 `logarithmic`；图下方的开关经回调回报，由调用方保存 |
| `rangeStats?`                                  | 区间统计：在详情图主图上拖选一段，松开弹出统计框（涨跌、振幅、成交量额等）；开启后 K 线的左键拖动不再平移，改用触控板左右滑、Shift+滚轮与方向键平移。只对 `echarts` 生效，六宫格与 `compact` 图不生效 |
| `averagePrice?`                                | 均价（成交额 ÷ 成交量）对这个品种有没有意义，缺省 `true`；指数传 `false`，区间统计不显示均价。换手率另看 `floatShares`，没有流通股本时不显示 |
| `overlays?`                                    | 叠加对比的品种（`StockChartOverlay[]`，最多 6 个）：换算成涨跌幅画在主图上，K 线以可视区首根开盘价为 0、纵轴读数随之改为涨跌幅，分时以昨收为 0；按时间与主图对齐，缺数据处断开。颜色按数组位置取，`hidden` 的也占位。只对 `echarts` 生效 |
| `overlayStyle?`                                | K 线叠加的画法：`line` 细折线（默认），`candle` 单色 K 线（涨空心、跌实心）；分时只画折线 |

画线属性只用于 KLineChart 的 K 线。调用方拥有保存、工具栏和撤销历史。

| prop | 说明 |
| ---- | ---- |
| `drawings` | 受控图形列表。每个图形有稳定的 ID，锚点用收盘毫秒时间和价格记录 |
| `onDrawingsChange(next, reason)` | 在画完、拖完、编辑文字或删除时回传列表。原因是 `create`、`move` 或 `remove` |
| `drawingTool`、`onDrawingToolChange` | 当前绘制工具。完成或按 Escape 取消时回传 `null` |
| `selectedDrawingId`、`onSelectedDrawingChange` | 受控的选中图形 ID |
| `drawingsEditable` | 默认为只读。启用后可以选中、绘制和编辑 |
| `drawingsHidden` | 隐藏覆盖物，保留传入的列表 |
| `drawingMagnet` | 吸附模式为 `off`、`weak`（默认）或 `strong` |

KLineChart 的 `drawingTool` 支持以下线段和形状。锚点按绘制顺序传入。

| 工具 | 锚点数 | 绘制方式 |
| --- | --- | --- |
| `verticalLine` | 1 | 经过锚点所在 K 线的竖线 |
| `arrowSegment` | 2 | 从第一点指向第二点的箭头 |
| `triangle` | 3 | 依次连接三个顶点并闭合 |
| `ellipse` | 2 | 两点确定外接矩形的对角。绘制第二点时按住 Shift 可按当前屏幕比例画圆，缩放后图形仍按时间和价格锚点显示 |

前端保存或校验图形时用得到的常量从 `@ftai/plugin-sdk/stock-chart` 取：`stockChartDrawingPointCounts` 是每种工具的锚点数，`stockChartDrawingLimits` 是每只标的的图形数上限与文字图形的字数上限（图表输入框按后者截断，图形数由调用方自己限制）。这个入口只有类型与常量，前端经 Vite 构建时会直接打进插件产物；**插件宿主侧产物不经 Vite 打包，运行时也不携带 `@ftai/plugin-sdk`，宿主侧代码只能从中做 `import type`，不要在运行时导入常量值**。画线的类型同时也从 `@ftai/plugin-sdk/app` 导出。

完整的 props 和指标类型（如 `StockChartIndicator`、`StockChartPane`、`StockChartMark`）见 SDK 的 `lib/stock-chart.d.ts` 和 `lib/app.d.ts`。

## 应用状态和操作

### 当前会话 `useWorkspace()`

返回当前会话和工作区的只读快照。

| 字段             | 类型             | 说明                                                                                                            |
| ---------------- | ---------------- | --------------------------------------------------------------------------------------------------------------- |
| `sessionId`      | `string \| null` | 当前会话的 id，包括还没发送第一条消息的新对话。没有打开会话时为 `null`                                          |
| `hostSessionId`  | `string \| null` | 当前会话在宿主中的 id。没有打开会话、新对话还没发送消息或者会话已归档时为 `null`。调用 Remote 方法时使用这个 id |
| `cwd`            | `string \| null` | 当前会话的工作目录，没有时为 `null`                                                                             |
| `localAvailable` | `boolean`        | 为 `true` 时才能新建读写本机的标签，例如终端                                                                    |
| `settingsOpen`   | `boolean`        | 设置页占据主内容区时为 `true`，这时应该忽略工作区内的快捷键                                                     |

### 聊天操作 `useChat()`

提供最基本的聊天操作，不开放消息对象和服务。

| 成员                              | 说明                                                                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`                       | 当前主会话的 id。新草稿也有 id，侧聊不改变这个值                                                                                  |
| `hostSessionId`                   | 第一次发送之前为 `null`，读取它不会创建宿主会话                                                                                   |
| `openSession(sessionId)`          | 回到聊天并定位到这个会话。会话不可见、已归档或者不存在时返回 `false`                                                              |
| `sendMessage(sessionId, content)` | 向指定会话发送一段文本，保留该会话输入框的草稿。不会自动停止、重试或重发；返回 `false` 时可能已经显示了失败提示，不要据此自动重发 |

`sendMessage` 不会使用用户的个人订阅。会话已选订阅模型时，方法返回 `false`，不会改用其他模型或计费方式。订阅模型的界面注册接口仅供随应用分发的一方插件使用，见[一方插件的订阅模型接口](../../architecture.md#一方插件的订阅模型接口)。

### 功能操作 `useFeatureActions()`

`useFeatureActions(featureId)` 返回绑定到本功能的操作。功能注销或组件卸载后，这些操作随之失效。

| 成员                                | 说明                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `openView()`                        | 打开本功能的页面，无法打开时返回 `false`                                       |
| `openSettings()`                    | 打开本功能的设置页，无法打开时返回 `false`                                     |
| `openMode(modeId)`                  | 切换到一个[顶层模式](./slots.md#mode)并打开它的主页面，应用自带的模式是 `'work'`。没有这个模式时返回 `false`。3.0.0 起 |
| `openSession(sessionId)`            | 定位到会话。已归档的会话以只读方式打开；不存在或者不属于当前用户时返回 `false` |
| `openInSidePanel(url)`              | 在聊天的右侧栏浏览器中打开链接，只接受 http(s) 地址                            |
| `notify({ title, body, onClick? })` | 发送一条系统通知，返回 `Promise<boolean>`                                      |

### 标签操作 `useSidePanel()`

这个 hook 用于新建和修改通过 `sidePanelTab` 声明的右侧栏标签。`openFeatureTab` 保留可选的第二个参数 `surface`（类型为 `TabSurface`），可以省略或传入 `'side'`。`'bottom'` 仅用于兼容旧插件，也会映射到右侧栏。

| 成员                                         | 说明                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scopeKey`                                   | 当前会话或固定页面的标签作用域                                                                                                                                                                                                                                              |
| `openFeatureTab(featureId, surface?, data?)` | 在右侧栏新建并激活标签，右侧栏收起时会展开。无法新建时返回 `false`。不传 `data` 时，数据来自 `create.data()`；传入 `data`（2.1.0 起）时直接用它新建标签，不调用 `create.available()` 和 `create.data()`，`singleton` 的标签已经打开时只切换过去 |
| `updateFeatureTab(featureId, tabId, update)` | 修改任意会话或固定页面的标签数据。标签不属于本功能时不做任何操作                                                                                                                                                                                                  |

### 提示、快捷键、焦点和拖放

| API                                                    | 说明                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `useShellNotice().showNotice(type, message, options?)` | 显示成功或失败提示，`type` 是 `success` 或 `error`。同一时间只显示一条，新提示替换旧提示。弹窗和设置子页中传入 `{ page: true }` |
| `keyCombo(event)`                                      | 把原生键盘事件转换成应用快捷键的格式（如 `mod+shift+k`）。只按下修饰键等无法识别的情况返回 `null`                               |
| `useAppShortcut()`                                     | 返回一个函数，判断组合键是否绑定了应用快捷键。自行处理键盘输入的组件可以据此把按键让给应用                                      |
| `useWindowFocus()`                                     | 窗口是否处于焦点状态，第一次读取完成之前按未聚焦处理                                                                            |
| `droppedFilePaths(files)`                              | 返回拖入文件的本机绝对路径，保持原有顺序，无法取得路径的文件会被跳过                                                            |

自行处理文件拖放的区域要加上 `data-file-drop-owner` 属性，这样文件拖到这里时，聊天区不会显示拖放状态。

### 文案、偏好、日志和应用信息

| API                      | 说明                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useMessages(scope)`     | 订阅语言变化，并返回同一个文案作用域。组件中取文案时必须使用                                                                                                   |
| `preferences(featureId)` | 返回本功能的偏好存储，提供 `get(key, fallback)` 和 `set(key, value)`，都是异步方法。键会自动加上 `feature:<功能 id>:` 前缀，值可以是任何能序列化为 JSON 的数据 |
| `createLogger(scope)`    | 创建写入应用日志的记录器，提供 `debug`、`info`、`warn`、`error`，每条日志带 `[<scope>]` 前缀                                                                   |
| `appInfo.version`        | 当前应用的版本                                                                                                                                                 |

`preferences()` 读到的值可能由旧版本写入，使用前要检查结构。从未写入时返回 `fallback`。功能 id 不能包含冒号，否则会抛出错误。卸载插件不会删除偏好。

应用日志会随用户反馈一起上传，因此不要写入密钥、用户输入的原文等敏感内容。`error` 级别的日志还会进入错误上报，预期内的失败请使用 `info` 或 `warn`。

### 打开链接

| API                 | 说明                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `useOpenInApp()`    | 返回一个函数，在当前页面的作用域中打开内置浏览器。只接受 http(s) 地址，组件卸载后不再生效 |
| `openExternal(url)` | 在系统浏览器中打开链接。只接受 http(s) 地址，无法打开时返回的 Promise 被拒绝              |

## 工具函数

| 导出 | 说明 |
| ---- | ---- |
| `cn(...classes)` | 合并 class 名，后写的 Tailwind 工具类覆盖先写的同类。只用于布局，组件外观交给组件自己的 `variant`、`size` |

## 未开放的能力

以下内容目前不对插件开放，开放范围会随实际需要逐步扩大：

- 应用的 store、服务层和领域模型。
- 用户身份和账号信息。读取用户身份需要先经过用户授权，相关接口会在方案确定后开放。
- 会改变应用或用户状态的操作，例如新对话的默认权限、应用更新和业务埋点。
