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

| 组件                       | props                                                                                                                                                                                         | 说明                                                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Button`                   | `variant?`：`primary`、`secondary`（默认）、`outline`、`ghost`、`subtle`、`destructive`、`destructive-ghost`、`link`<br>`size?`：`xs`、`sm`、`md`（默认）、`lg`、`xl`<br>`loading?`、`icon?`、`asChild?` | 默认 `type="button"`。五档高度依次是 24、28、32、36、40px，同一行的控件用同一档；工具栏、列表行内的次级操作（平时灰、悬停变正文色）用 `subtle`；按钮里的图标尺寸随档位，不用另写。尺寸只用 `size` 选，`className` 里写的高度（`h-*`、`size-*`）不保证生效，`IconButton` 的宽度同理。`asChild` 把按钮样式交给唯一的子元素                  |
| `IconButton`               | `label`、`icon`、`variant?`（默认 `ghost`）、`size?`（五档之外另有 `inline`）、`loading?`                                                                                                                              | 正圆的纯图标按钮，`label` 是读屏名称，另配 `Tooltip` 显示同一段文字。`inline` 档外观 20px、图标 14px，点击区域补到 24px，只给嵌在内容里的图标操作（消息操作行、列表预览里的行内删除、正文行尾的展开键），工具栏与表单里仍从 `xs` 起                                                                                                       |
| `ButtonGroup`              | `div` 属性，如 `aria-label`、`children` | 把相邻的按钮连成一体，如分裂按钮（主操作加下拉箭头）：接缝去圆角、画分隔线，组内按下不缩放。子元素用同一个 `variant` 与 `size`，用 `aria-label` 说明这一组是什么 |
| `Checkbox`                 | 原生 `input` 属性，如 `checked`、`onChange`<br>`indeterminate?`、`invalid?`、`children?`                                                                                                       | 复选框，`children` 是可点击的标签文字。`indeterminate` 显示部分选中；`invalid` 是错误态，例如必须勾选的协议。`ref` 指向内部的 `input`                                     |
| `SegmentedControl`         | `options`、`value?`、`defaultValue?`、`onValueChange?(value)`、`size?`（`sm`、`md`）、`disabled?`、`aria-label` 或 `aria-labelledby`                                                         | 2 到 5 个互斥选项、切换后当场生效，例如筛选与时间粒度；每段是原生单选框，方向键切换                                                                                       |
| `Switch`                   | 原生 `input` 属性，如 `checked`、`onChange`<br>`size?`（`sm`、`md`）、`children?`                                                                                                                 | 即时生效的开关，`children` 是可点击的标签文字。`ref` 指向内部的 `input`，`className` 落在外层 `label` 上。需要「保存」才生效的表单里用 `Checkbox`                      |
| `Input`                    | 原生 `input` 属性，如 `value`、`onChange`<br>`size?`（`xs`、`sm`、`md`、`lg`、`xl`）、`borderless?`、`prefix?`、`suffix?`、`invalid?`、`shakeKey?`                                                                         | 单行输入框，高度 24、28、32（默认）、36、40px，与同一行的按钮取同一档。`borderless` 去掉描边与底色，只用在外层容器已给出边界的地方（如工具栏里的查找框）。`className` 落在外壳上（用来定宽），`ref` 指向内部的 `input`。`shakeKey` 每变一次抖动一次，用于提交时提醒 |
| `NumberField`              | `Input` 的属性（不含 `value`、`onChange`、`type`、`suffix`）<br>`value`、`onValueChange(value)`、`min?`、`max?`、`step?`（默认 1） | 带步进键的数字输入框。键入时只改草稿，失焦或回车时提交：空值回到原值，超出 `min` / `max` 收到边界，按 `step` 对齐，`onValueChange` 拿到的总是合法值，值没变时不调用。↑ / ↓ 一个步长、PageUp / PageDown 十个、Home / End 到上下限；不响应滚轮 |
| `FieldButton`              | 原生 `button` 属性<br>`size?`（`xs`、`sm`、`md`、`lg`、`xl`）、`borderless?`、`icon?`、`placeholder?`、`children`（当前值） | 长得像输入框的按钮，给 `Popover`、`DropdownMenu` 当触发器，用在选项不是一张简单列表的地方（带搜索的列表、日期、多级选项）。左边是当前值、右边下箭头，没有值时显示 `placeholder`；默认占满容器宽度，定宽写 `w-*`；`borderless` 去掉描边和底色，用法同 `Input` |
| `Disclosure`               | `label`、`children`<br>`open?`、`defaultOpen?`、`onOpenChange?(open)`、`size?`（`xs`、`sm`，默认 `sm`）、`className?`、`contentClassName?` | 折叠：一行可点的标题，点开显示下面的内容，用于默认收起的次要内容。标题是 `subtle` 按钮，箭头展开时转到朝下；收起时内容隐藏但不卸载。`className`、`contentClassName` 只放布局类；要与上面的字段标签左对齐时，`className` 写 `-ms-3`（`xs` 档 `-ms-2.5`），`contentClassName` 写对应的 `ps-*` |
| `Textarea`                 | 原生 `textarea` 属性<br>`invalid?`、`shakeKey?`、`autoGrow?`、`maxRows?`（默认 8）                                                                                                            | 多行输入框，默认 3 行；`autoGrow` 随内容增高到 `maxRows` 封顶                                                                                                            |
| `Field`                    | `label`、`hint?`、`error?`、`id?`、`children`                                                                                                                                                 | 表单字段：标签、控件与提示。里面的 `Input`、`Textarea` 自动连上标签与提示；有 `error` 时替换提示文字并显示错误态                                                         |

按钮的交互由组件自带：悬停瞬时变色，按下底色深一档并轻微缩小，键盘聚焦显示外框；用户开启减少动态效果时不缩放。一组操作里只放一个 `primary`。

异步操作传 `loading`：组件立即拦截重复点击并保留焦点，等待超过 300ms 才显示转圈，显示后至少保持 400ms，按钮宽度不变。有异步状态的按钮请始终传它，空闲时传 `false`。

```tsx
<Button variant="primary" loading={saving} onClick={save}>{t('save')}</Button>
```

## 卡片、列表行与快捷键

| 组件              | props                                                                                                                       | 说明                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `Card`            | `variant?`（`plain` 默认、`raised`、`interactive`）、`asChild?`                                                            | 卡片。`plain` 靠描边划界，`raised` 用于真正浮起的面，`interactive` 整卡可点（渲染成按钮）                   |
| `CardHeader`、`CardTitle`、`CardDescription`、`CardContent`、`CardFooter` | 原生 `div` 属性                                                                   | 卡片的各部分                                                                                                 |
| `ListRow`         | `children`（标题）、`icon?`、`description?`、`trailing?`、`actions?`、`selected?`、`disabled?`、`density?`（`default`、`compact`）、`href?` | 列表行，32px（`compact` 28px）。`actions` 在悬停或键盘聚焦时出现并替换 `trailing`；传 `href` 时渲染成链接 |
| `Kbd`             | `keys`：单个键或一组同时按下的键，如 `['mod', 'shift', 'p']`                                                                | 快捷键提示，按平台显示：macOS 用符号、修饰键按 ⌃ ⌥ ⇧ ⌘ 排，Windows / Linux 用 Ctrl、Alt、Shift 这类英文词 |
| `Progress`        | `value?`、`max?`（默认 100）、`tone?`（`primary`、`success`、`warning`、`danger`）                                         | 4px 进度条，不传 `value` 是不确定进度。要给 `aria-label` 说明是什么在进行                                   |
| `ProgressRing`    | `value`、`max?`、`size?`（`sm`、`md`、`lg`，14 到 20px）、`tone?`                                                          | 小号环形进度，与 `Spinner` 同档，可以在同一位置互换                                                         |

## 加载、徽标与空状态

| 组件           | props                                                                           | 说明                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Spinner`      | `size?`（`xs`、`sm`、`md`、`lg`，12 到 20px）、`label?`                         | 转圈的等待指示，颜色跟随文字色。单独使用时给 `label` 作为读屏文字                                                             |
| `Skeleton`     | 原生 `div` 属性                                                                 | 骨架块，尺寸用 `className` 或 `style` 给                                                                                      |
| `SkeletonText` | `lines?`（默认 3）                                                              | 多行文字骨架                                                                                                                  |
| `Pending`      | `loading`、`fallback`、`children`                                               | 首次加载的占位：300ms 内数据到达就不显示 `fallback`，显示后至少停留 400ms。刷新已有内容时不要用它，保留旧内容                   |
| `Badge`        | `tone?`（`neutral`、`primary`、`success`、`warning`、`danger`、`info`）、`dot?`（`true` 或 `'pulse'`）、`icon?` | 只读的状态徽标，不可点击。`dot="pulse"` 表示进行中                                                              |
| `CountBadge`   | `count`、`max?`（默认 99）、`tone?`                                             | 计数徽标，超过 `max` 显示「99+」；为 0 时照常显示，需要时由调用方隐藏                                                          |
| `Chip`         | `children`（标签）、`icon?`、`onRemove?` 与 `removeLabel?`（要么都传、要么都不传），其余 `span` 属性 | 用户附加上去的对象（引用、选区、目标）：28px 胶囊，标签一行截断；传 `onRemove` 时末尾常驻移除键，芯片获焦时 Backspace / Delete 同样移除。本体不可点，要悬停看详情时把 `Tooltip` 或 `HoverCard` 的触发器套在芯片上并传 `tabIndex={0}`。只读的状态用 `Badge` |
| `EmptyState`   | `icon`、`title`、`description?`、`action?`、`size?`（`default`、`compact`）     | 空状态。`compact` 用于右侧栏、弹出层等窄处                                                                                    |

## 标签页

| 组件          | props                                                         | 说明                                                                            |
| ------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `Tabs`        | `value?`、`defaultValue?`、`onValueChange?(value)`、`size?`（`md` 默认、`sm`）            | 外层容器，`value` 与 `defaultValue` 至少给一个；`sm` 档 28px、12px 字，给紧凑顶栏                                  |
| `TabsList`    | `aria-label` 或 `aria-labelledby`、`divider?`（默认 `true`）                             | 标签列表。Tab 键只停在选中的标签，←、→ 切换，Home、End 到首尾；放进已有底边线的顶栏时传 `divider={false}`，选中指示条压在顶栏底边上                   |
| `TabsTrigger` | `value`、`disabled?`、`icon?`                                 | 一个标签                                                                        |
| `TabsContent` | `value`                                                       | 标签对应的面板，只渲染选中的那个                                                |

标签页用于同一对象的几个并列视图；互斥的筛选或时间粒度用 `SegmentedControl`。

```tsx
<Tabs defaultValue="overview">
  <TabsList aria-label={t('detail.sections')}>
    <TabsTrigger value="overview">{t('detail.overview')}</TabsTrigger>
    <TabsTrigger value="history">{t('detail.history')}</TabsTrigger>
  </TabsList>
  <TabsContent value="overview">…</TabsContent>
  <TabsContent value="history">…</TabsContent>
</Tabs>
```

## 弹窗

| 组件            | props                                                                                   | 说明                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `Dialog`        | `open?`、`onOpenChange?(open)`                                                          | 弹窗的外层容器                                                                                         |
| `DialogContent` | `title`、`description?`、`size?`、`showClose?`、`onOpenAutoFocus?`、`onCloseAutoFocus?` | 内容区，管理焦点。`title` 必填，同时是读屏朗读的名称；`size` 取 `sm` 400px、`md` 480px（默认）、`lg` 640px；`showClose={false}` 隐藏右上角关闭，例如提交过程中不允许关闭 |
| `DialogBody`    | 原生 `div` 属性                                                                         | 正文，内容超出时只有这一段滚动                                                                         |
| `DialogFooter`  | 原生 `div` 属性                                                                         | 底部按钮区：右对齐，次要在左、主要在右，按钮用默认的 `md` 档                                           |
| `ConfirmDialog` | `open`、`onOpenChange(open)`、`title`、`description?`、`confirmLabel?`、`cancelLabel?`、`destructive?`、`onConfirm()` | 确认框：`sm` 宽，没有右上角关闭，点遮罩不关闭，Esc 等同取消。按钮文字默认「确认」「取消」；`destructive` 用危险色并默认聚焦「取消」；`onConfirm` 返回 Promise 时确认按钮转圈、不能关闭，完成后关闭，失败时保持打开 |

用户按 Esc、点击遮罩层或关闭按钮时，`Dialog` 通过 `onOpenChange` 通知关闭：

```tsx
<Dialog open={open} onOpenChange={setOpen}>
  <DialogContent title={t('dialog.title')} description={t('dialog.description')}>
    <DialogBody>{/* 表单 */}</DialogBody>
    <DialogFooter>
      <Button variant="secondary" onClick={() => setOpen(false)}>{t('cancel')}</Button>
      <Button variant="primary" onClick={save}>{t('save')}</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
```

只问「要不要继续」的确认用 `ConfirmDialog`：

```tsx
<ConfirmDialog open={open} onOpenChange={setOpen} title={t('remove.title')} description={t('remove.description')} confirmLabel={t('remove.confirm')} destructive onConfirm={remove} />
```

## 弹出层和提示

| 组件             | props                                                                                                                                    | 说明                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `Popover`        | `open?`、`onOpenChange?(open)`                                                                                                           | 弹出层的外层容器                                                           |
| `PopoverTrigger` | `asChild?`                                                                                                                               | 打开弹出层的按钮                                                           |
| `PopoverAnchor`  | `asChild?`                                                                                                                               | 独立的定位锚点，不必是可点击的按钮                                         |
| `PopoverContent` | `side?`、`align?`、`sideOffset?`（默认 6）、`collisionPadding?`（默认 8）、`onOpenAutoFocus?`、`onCloseAutoFocus?`、`onInteractOutside?` | 内容区，默认宽 320px、内边距 12px；内容需要别的宽度时用 `className` 改     |
| `Tooltip`        | `content`、`shortcut?`、`side?`、`align?`、`open?`、`onOpenChange?(open)`                                                                | 悬停提示，`children` 是触发元素（单个能转发 ref 的元素）。`content` 为空时只渲染触发元素；`shortcut` 是跟在文字后的快捷键，如 `⌘R` |
| `InfoHint`       | `label`、`content?`、`side?`、`align?`，其余 `button` 属性 | 解释一个词或指标的「?」，是注脚不是按钮：大小跟随所在文字，点击区域补到 24px。短说明传 `content`，悬停或聚焦即看；几段文字的说明不传 `content`，点击打开 `Popover` 或 `Dialog`（可以套 `PopoverTrigger asChild`，也可以传 `onClick`） |

提示首次悬停 400ms 出现，在相邻目标间移动时直接替换；只有键盘聚焦才因聚焦弹出。提示只是标签，不放可交互的内容：

```tsx
<Tooltip content={t('refresh')}>
  <IconButton label={t('refresh')} icon={<IconRefresh />} onClick={refresh} />
</Tooltip>
```

## 菜单

| 组件                       | props                                                                                         | 说明                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `DropdownMenu`             | `open?`、`onOpenChange?(open)`                                                                | 下拉菜单的外层容器                                                         |
| `DropdownMenuTrigger`      | `asChild?`                                                                                    | 打开菜单的元素                                                             |
| `DropdownMenuContent`      | `side?`、`align?`（默认 `start`）、`sideOffset?`、`collisionPadding?`、`onCloseAutoFocus?`    | 菜单内容，宽 180–320px，超过 288px 高时内部滚动                            |
| `DropdownMenuItem`         | `icon?`、`shortcut?`、`description?`、`multiline?`、`destructive?`、`inset?`、`disabled?`、`onSelect?(event)` | 菜单项，见下方说明；`onSelect` 可以阻止默认的关闭                          |
| `DropdownMenuCheckboxItem` | `checked?`（`true`、`false`、`'indeterminate'`）、`onCheckedChange?(checked)`、`box?`、`icon?`、`shortcut?`、`description?`、`multiline?`、`destructive?`、`disabled?`、`onSelect?(event)` | 勾选项，勾选时左侧显示对勾，部分选中显示横线；`box` 画成复选框方框，用于长的多选清单 |
| `DropdownMenuRadioGroup`   | `value?`、`onValueChange?(value)`                                                             | 一组单选项                                                                 |
| `DropdownMenuRadioItem`    | `value`、`icon?`、`shortcut?`、`description?`、`multiline?`、`destructive?`、`disabled?`、`onSelect?(event)` | 单选项，选中时左侧显示对勾                                                 |
| `DropdownMenuLabel`        | `inset?`                                                                                      | 分组标题                                                                   |
| `DropdownMenuSeparator`    | 原生 `div` 属性                                                                               | 分隔线                                                                     |
| `ContextMenu`              | `onOpenChange?(open)`、`modal?`                                                               | 右键菜单的外层容器。列表可以设置 `modal={false}`，允许直接右键换目标       |
| `ContextMenuTrigger`       | `asChild?`、`disabled?`                                                                       | 响应右键和键盘的区域                                                       |
| `ContextMenuContent`       | `onCloseAutoFocus?`                                                                           | 菜单内容                                                                   |
| `ContextMenuItem`          | `icon?`、`shortcut?`、`description?`、`multiline?`、`destructive?`、`inset?`、`disabled?`、`onSelect?(event)` | 菜单项，同 `DropdownMenuItem`                                              |
| `ContextMenuCheckboxItem`  | `checked?`（`true`、`false`、`'indeterminate'`）、`onCheckedChange?(checked)`、`box?`、`icon?`、`shortcut?`、`description?`、`multiline?`、`destructive?`、`disabled?`、`onSelect?(event)` | 勾选项。在 `onSelect` 中调用 `preventDefault()` 后菜单不关闭，可以连续勾选 |
| `ContextMenuSeparator`     | 原生 `div` 属性                                                                               | 分隔线                                                                     |
| `ContextMenuSub`           | `open?`、`onOpenChange?(open)`                                                                | 子菜单的外层容器                                                           |
| `ContextMenuSubTrigger`    | `icon?`、`inset?`、`disabled?`                                                                | 打开子菜单的一项，右侧自带箭头                                             |
| `ContextMenuSubContent`    | 原生 `div` 属性                                                                               | 子菜单内容                                                                 |

菜单项的图标用 `icon` 传（按 16px 画，不用写尺寸），快捷键用 `shortcut` 传文字；删除、移除这类操作加 `destructive`；同一菜单里有的项有图标、有的没有时，没有图标的项加 `inset` 对齐。菜单项文字一行截断，第二行说明用 `description`；只有读不全会选错的选项（如带说明的模式选择）加 `multiline`，标题与说明折行显示全，所在菜单固定 320px 宽：

```tsx
<DropdownMenuItem icon={<IconCopy />} shortcut="⌘C" onSelect={copy}>{t('copy')}</DropdownMenuItem>
<DropdownMenuItem icon={<IconTrash />} destructive onSelect={remove}>{t('remove')}</DropdownMenuItem>
```

## 页面结构

| 组件              | props                                                                                          | 说明                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `SettingsPage`    | `title`、`description?`、`back?`、`onBack?`、`titleSuffix?`、`action?`、`toolbar?`、`footer?`  | 设置页的外层容器，包含页头和纵向排列的分组                                                                                      |
| `SettingsGroup`   | `title?`、`description?`、`variant?`、`titlePrefix?`、`titleSuffix?`、`action?`                | 设置页中的一个分组。`variant` 取 `rows`（默认）、`form` 或 `plain`                                                              |
| `SettingsRow`     | `title`、`description?`、`truncateTitle?`、`titleSuffix?`、`action?`、`content?`、`className?` | 分组中的一行。`action` 是行右侧的控件，补充内容通过 `content` 或 `children` 传入                                                |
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
| `FeaturePage`     | `title`、`description?`、`titleSuffix?`、`actions?`、`onScroll?` | 功能页的外层容器，整页滚动，列宽与设置页相同。`actions` 放在页头右侧，例如设置入口。`ref` 指向滚动容器 |
| `FeatureIntro`    | `icon`、`title`、`description`、`points`、`action`               | 用户还没有开始使用功能时的首屏：图标、标题、说明、三个要点和一个主操作                                 |
| `FeatureStatus`   | `tone`、`title`、`detail?`、`action?`                            | 功能使用中的第一张卡片，显示状态、说明和操作，`children` 是同一张卡片中下方的内容                      |
| `FeatureStats`    | `items`                                                          | 卡片中并排的几个关键数字                                                                               |
| `FeatureSteps`    | `steps`                                                          | 用户需要按顺序完成的几个步骤，每一步的行尾可以放按钮                                                   |
| `FeatureTiles`    | `items`                                                          | 并排的几个块，可以是可点击的入口，也可以是用法说明                                                     |
| `FeatureBadge`    | `icon`                                                           | 功能页中的图标底座                                                                                     |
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
| `engine?`                                      | 绘制详情 K 线（`detail`、`fill` 且不 `compact`，含 `gridNavigation` 的只读格子）的图表库：`echarts`（缺省）或 `klinecharts`，其余图都用 `echarts` |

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

### 功能操作 `useFeatureActions()`

`useFeatureActions(featureId)` 返回绑定到本功能的操作。功能注销或组件卸载后，这些操作随之失效。

| 成员                                | 说明                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `openView()`                        | 打开本功能的页面，无法打开时返回 `false`                                       |
| `openSettings()`                    | 打开本功能的设置页，无法打开时返回 `false`                                     |
| `openSession(sessionId)`            | 定位到会话。已归档的会话以只读方式打开；不存在或者不属于当前用户时返回 `false` |
| `openInSidePanel(url)`              | 在聊天的右侧栏浏览器中打开链接，只接受 http(s) 地址                            |
| `notify({ title, body, onClick? })` | 发送一条系统通知，返回 `Promise<boolean>`                                      |

### 标签操作 `useSidePanel()`

这个 hook 用于新建和修改通过 `sidePanelTab` 声明的标签。

| 成员                                         | 说明                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scopeKey`                                   | 当前会话或固定页面的标签作用域                                                                                                                                                                                                                                              |
| `openFeatureTab(featureId, surface?, data?)` | 新建一个标签并激活。不指定面板时放入声明的第一个面板，面板折叠时会展开。无法新建时返回 `false`。不传 `data` 时，数据来自 `create.data()`；传入 `data`（2.1.0 起）时直接用它新建标签，不调用 `create.available()` 和 `create.data()`，`singleton` 的标签已经打开时只切换过去 |
| `updateFeatureTab(featureId, tabId, update)` | 修改标签的数据，标签可以位于任意会话和面板。标签不属于本功能时不做任何操作                                                                                                                                                                                                  |

### 提示、快捷键、焦点和拖放

| API                                                    | 说明                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `useShellNotice().showNotice(type, message, options?)` | 显示成功或失败提示，`type` 是 `success` 或 `error`。同时最多叠放 3 条，第 4 条进来时最旧的一条退场；悬停时展开并暂停计时。弹窗和设置子页中传入 `{ page: true }`，提示区下移到顶栏下方 |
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

## 未开放的能力

以下内容目前不对插件开放，开放范围会随实际需要逐步扩大：

- 应用的 store、服务层和领域模型。
- 用户身份和账号信息。读取用户身份需要先经过用户授权，相关接口会在方案确定后开放。
- 会改变应用或用户状态的操作，例如新对话的默认权限、应用更新和业务埋点。
