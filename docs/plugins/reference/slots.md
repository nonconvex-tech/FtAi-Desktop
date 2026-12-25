---
description: 插件前端的功能定义 FeatureDefinition：所有挂载点的字段、类型、起始契约版本、注册规则，以及 ctx.ftaiFeatures 的接口。
---

# 挂载点

插件前端通过 `ctx.ftaiFeatures.register()` 注册一份功能定义 `FeatureDefinition`，除 `id`、`name`、`description` 等基本信息外，其中的字段大多对应界面上的一个位置，称为挂载点（SDK 的说明文件中也称为插槽）。本页列出所有字段的类型和含义，对应插件契约 2.5.0。用法和示例见[插件前端](../ui.md)。

相关类型从 `@ftai/plugin-sdk/features` 通过 `import type` 引用。文中的组件类型都是 React 的 `ComponentType`。

> [!TIP]
> **起始版本**
>
> 标注了「2.1.0 起」「2.2.0 起」的字段是契约 2.0.0 之后加入的。使用这些字段时，请把 `ftai.contract` 提高到对应的版本，否则插件会被装到不认识这些字段的 FtAi 上，相应的界面不会出现。各契约版本与 FtAi 版本的对应关系见[版本兼容性](./compatibility.md)。

## 功能定义

字段名后带 `?` 的是可选字段。

| 字段              | 类型                                        | 说明                                                                                      |
| ----------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `id`              | `string`                                    | 功能标识，见[注册规则](#注册规则)                                                         |
| `name`            | `() => string`                              | 功能名称，切换语言后会重新调用                                                            |
| `description`     | `() => string`                              | 一句话说明，切换语言后会重新调用                                                          |
| `view?`           | [`FeatureView`](#view)                      | 与聊天并列的页面                                                                          |
| `settings?`       | [`FeatureSettingsPage`](#settings)          | 插件的设置页，入口在插件详情中                                                            |
| `sidePanelTab?`   | [`FeatureSidePanelTab`](#sidepaneltab)      | 右侧栏中的一种标签                                                                        |
| `markdownBlocks?` | [`FeatureMarkdownBlock[]`](#markdownblocks) | 把回复中的代码块显示成组件                                                                |
| `commands?`       | [`FeatureCommand[]`](#commands)             | 菜单命令和快捷键                                                                          |
| `slashCommands?`  | [`FeatureSlashCommand[]`](#slashcommands)   | 输入框斜杠菜单中的命令                                                                    |
| `composer?`       | [`FeatureComposer`](#composer)              | 输入框的工具条、状态行和发送前钩子                                                        |
| `chatSummary?`    | `ComponentType<{ sessionId: string }>`      | 对话摘要卡片中的一个区块，见 [`chatSummary`](#chatsummary)。2.1.0 起                      |
| `banner?`         | `ComponentType`                             | 主内容区顶部的横幅                                                                        |
| `overlay?`        | `ComponentType`                             | 主界面根部的全局浮层，例如弹窗                                                            |
| `chatOverlay?`    | `ComponentType<ChatOverlayProps>`           | 聊天区内的局部浮层，见 [`chatOverlay`](#chatoverlay)                                      |
| `railFooter?`     | `ComponentType`                             | 导航栏底部、设置按钮上方的常驻按钮                                                        |
| `chatHeader?`     | `ComponentType`                             | 聊天标题栏中、项目图标之前的组件，不接收 props                                            |
| `sessionGroups?`  | [`FeatureSessionGroups`](#sessiongroups)    | 侧边栏项目下的会话分组                                                                    |
| `sessionDriver?`  | [`FeatureSessionDriver`](#sessiondriver)    | 在桌面端之外驱动会话的客户端                                                              |
| `sessionMark?`    | [`FeatureSessionMark`](#sessionmark)        | 侧边栏会话行的标记。2.6.0 起                                                              |
| `externalApp?`    | [`FeatureExternalApp`](#externalapp)        | 声明这个功能是某个外部应用在桌面端的界面。2.2.0 起                                        |
| `viewSource?`     | [`AgentViewSource`](#viewsource)            | 画中画的画面源。2.7.0 起                                                                  |
| `trayMenu?`       | [`FeatureTrayMenu`](#traymenu)              | 菜单栏图标菜单里的一块。2.8.0 起                                                          |
| `setup?`          | `() => () => void`                          | 由应用启动一次，不随组件重新挂载而重复执行，返回清理函数                                  |
| `alwaysOn?`       | `boolean`                                   | 供随应用发布、不能关闭的内置功能使用，第三方插件不要设置                                  |
| `listed?`         | `() => boolean`                             | 返回 `false` 时，「功能与插件」页不列出这个功能，`view.more` 的入口也不出现在「更多」菜单 |

## 注册规则

**功能 id。** `id` 以小写字母开头，后接小写字母、数字和单个连字符。导航位置、右侧栏作用域、标签的 `kind`、命令的 key 和设置页的 tab 都由它生成，并加上 `feature:` 前缀，以便与应用自身的标识区分。代码块的语言标识和斜杠命令名不加前缀。

**重名。** 先注册的优先。这些情况都只记录一条错误日志，不会抛出异常：

| 情况                                                                                                                       | 结果           |
| -------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `id` 格式不正确或者重名                                                                                                    | 整个功能被拒绝 |
| 代码块的语言标识重名                                                                                                       | 只跳过这一项   |
| 命令 id 格式不正确或者在功能内重复                                                                                         | 只跳过这一条   |
| 斜杠命令的 id 或名称不合法，或者名称与应用的命令（`/goal`、`/compact`、`/mcp`、`/init`）、先注册的命令重名（不区分大小写） | 只跳过这一条   |

是否冲突在注册时一次确定。即使先注册的功能之后被注销，被拒绝的内容也不会补上。

**取值函数。** `label`、`title`、`available`、`toolbar` 等函数在渲染时调用，切换语言后会重新调用。结果随插件状态变化时，要调用 `ctx.ftaiFeatures.invalidate()`。

## `ctx.ftaiFeatures`

| 方法                           | 说明                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `register(feature)`            | 注册一个功能，返回用于提前注销的函数。插件停用、卸载或升级时会自动注销                           |
| `createMessageScope(messages)` | 创建私有的文案作用域，`messages` 的结构是 `{ 'zh-CN': {…}, 'en-US': {…} }`。作用域随插件一起释放 |
| `invalidate()`                 | 通知应用重新读取 `label`、`available`、`toolbar` 等取值函数                                      |

`createMessageScope()` 返回的 `MessageScope` 提供以下方法。组件中要通过 [`useMessages()`](./app-api.md#文案、偏好、日志和应用信息) 取得它。

| 方法                      | 说明                                                                                    |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `t(key, named?, plural?)` | 取得文案。`named` 是插值参数，`plural` 用于选择复数形式                                 |
| `n(value, options?)`      | 按当前语言格式化数字，`options` 与 `Intl.NumberFormat` 相同                             |
| `d(value, options?)`      | 按当前语言格式化日期和时间，`options` 与 `Intl.DateTimeFormat` 相同                     |
| `locale()`                | 返回当前语言：`zh-CN` 或 `en-US`                                                        |
| `getSnapshot()`           | 返回 `{ preference, locale }`，`preference` 还可能是 `system`。没有变化时返回同一个引用 |
| `subscribe(listener)`     | 订阅语言变化                                                                            |

## `view`

`FeatureView` 声明一个与聊天并列的页面。

| 字段                | 类型                                       | 说明                                                                                                                |
| ------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `component`         | `ComponentType`                            | 主内容区的组件，不接收 props                                                                                        |
| `toolbar`           | `FeatureToolbar \| (() => FeatureToolbar)` | 顶栏左侧的内容：`{ title: () => string }` 或 `{ tabs: ComponentType }`。写成函数时，结果变化后要调用 `invalidate()` |
| `rail?`             | `FeatureRailEntry`                         | 导航栏入口。不提供时不显示在导航栏，也没有右侧栏                                                                    |
| `more?`             | `FeatureMoreEntry`                         | 导航栏「更多」菜单中的入口，把页面作为功能页列出。已提供 `rail` 时不生效。2.1.0 起                                  |
| `sidePanel?`        | `'browser' \| 'tab'`                       | 右侧栏的用法，默认没有右侧栏。只在提供了 `rail` 时生效                                                              |
| `sidePanelVisible?` | `() => boolean`                            | 返回 `false` 时暂时隐藏右侧栏，标签保持不变，例如让正文占满宽度                                                     |
| `session?`          | `() => string \| null`                     | 主列显示页面托管的会话，右侧栏显示该会话的标签。返回 `null` 表示此刻没有会话，这时按 `sidePanel` 使用页面自己的右侧栏；结果变化后要调用 `invalidate()`。2.7.0 起 |
| `onOpen?`           | `() => void`                               | 通过导航打开页面时（导航栏、前进后退、插件自身的跳转）调用，发生在切换之前；从盖着它的设置回来不算。需要每次回到首页时在这里重置状态 |
| `history?`          | `FeatureViewHistory`                       | 让页面内部的位置进入前进、后退的历史                                                                                |
| `renderWhenOff?`    | `boolean`                                  | 功能开关关闭时仍由视图自身渲染，不由应用替换为通用关闭页（用于开关仅控制部分能力的常驻功能）                        |
| `internal?`         | `boolean`                                  | 只对内部用户显示，入口、打开和历史恢复都受此限制                                                                    |

`rail` 的字段：

| 字段         | 类型           | 说明                                                         |
| ------------ | -------------- | ------------------------------------------------------------ |
| `label`      | `() => string` | 入口名称                                                     |
| `icon`       | `FeatureIcon`  | 未选中时的线框图标，`@tabler/icons-react` 的图标可以直接使用 |
| `activeIcon` | `FeatureIcon`  | 选中时的实心图标，形状要与 `icon` 相同                       |
| `order`      | `number`       | 与应用自带的入口一起按升序排列                               |

`rail` 和 `more` 都不提供的页面不出现在导航栏中，只能由功能自己通过 `useFeatureActions(id).openView()` 打开，例如从设置页中的按钮进入。这时导航栏不高亮任何入口，前进、后退和历史恢复照常工作。

`more` 的字段（2.1.0 起）：

| 字段    | 类型           | 说明                       |
| ------- | -------------- | -------------------------- |
| `label` | `() => string` | 菜单项的名称               |
| `icon`  | `FeatureIcon`  | 菜单项的图标               |
| `order` | `number`       | 与其他功能页一起按升序排列 |

「更多」菜单只在有功能页时出现。一个功能只占一个导航位置，所以同时提供 `rail` 和 `more` 时以 `rail` 为准。插件没有设置页而有功能页时，插件详情中的按钮是「打开」，点击后打开这个页面。功能页的布局见[增加功能页](../ui.md#增加功能页)。

`sidePanel` 的取值决定右侧栏的行为。两种取值下，右侧栏的作用域都固定为 `feature:<id>`，不随当前聊天变化。提供了 `session` 的页面只在它返回 `null` 时按 `sidePanel` 使用右侧栏，有会话时右侧栏属于那个会话：

- `'browser'`：借用共享的右侧栏，只放浏览器标签，有标签时才展开，⌘T 不会在其中新建标签。网页链接在右侧栏中打开，本地路径仍交给系统默认应用。
- `'tab'`：放置本功能的 `sidePanelTab`，这个标签应声明为 `singleton`。第一次进入时自动放置标签并展开右侧栏，关闭最后一个标签时收起，展开状态随标签一起保存。

`history` 的字段：

| 字段                | 类型                       | 说明                                                                |
| ------------------- | -------------------------- | ------------------------------------------------------------------- |
| `current()`         | `() => string`             | 当前位置的 key。返回值变化后调用 `invalidate()` 就会记录一条历史    |
| `restore(key)`      | `(key: string) => void`    | 前进、后退时切换到 key 对应的位置，在 `onOpen` 之后调用             |
| `isRestorable(key)` | `(key: string) => boolean` | key 对应的位置是否还在。返回 `false` 时跳过这一条，不调用 `restore` |

## `settings`

`FeatureSettingsPage` 为插件增加一个设置页。设置页不占设置窗口的侧边栏：用户在应用侧栏的「插件」页面打开插件详情，点击其中的「设置」按钮进入；插件也可以通过 `useFeatureActions(id).openSettings()` 直接打开它。

| 字段        | 类型                                       | 说明                                                                   |
| ----------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| `label`     | `() => string`                             | 设置页的名称。一个插件注册了多个设置页时，插件详情中的按钮显示这个名称 |
| `icon`      | `FeatureIcon`                              | 设置页的图标                                                           |
| `group`     | `'personal' \| 'integrations' \| 'coding'` | 必填，但不再生效。为了兼容已发布的插件而保留，任选一个值即可           |
| `order`     | `number`                                   | 必填，但不再生效，原因同上                                             |
| `component` | `ComponentType`                            | 页面内容，要由 `SettingsPage`、`SettingsGroup`、`SettingsRow` 组成     |
| `internal?` | `boolean`                                  | 只对内部用户显示，入口、页面和历史恢复都受此限制                       |

`SettingsPage` 自带返回按钮，页面内容不需要自己绘制返回入口。

## `sidePanelTab`

`FeatureSidePanelTab<D>` 声明一种右侧栏标签，`D` 是标签数据的类型，由插件自行定义。每个功能最多声明一种。组件收到的 `tab` 是 `FeatureTab<D>`，包含 `id`、`kind`（`feature:<功能 id>`）和 `data`。

| 字段               | 类型                                                                                             | 说明                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `component`        | `ComponentType<{ tab: FeatureTab<D> }>`                                                          | 标签内容                                                                                |
| `icon`             | `FeatureIcon`                                                                                    | 标签图标                                                                                |
| `title`            | `(tab) => string`                                                                                | 标签栏上显示的名称                                                                      |
| `tooltip?`         | `(tab) => string`                                                                                | 悬停提示                                                                                |
| `dimmed?`          | `(tab) => boolean`                                                                               | 在标签栏上置灰显示，例如终端进程已退出时                                                |
| `surfaces`         | `readonly TabSurface[]`                                                                          | 推荐 `['side']`。`TabSurface` 保留 `'side'` 和 `'bottom'`，后者仅用于兼容旧插件，映射到右侧栏 |
| `create`           | `{ label(): string, available(): boolean, data(): D }`                                           | 新建入口（右键点击右侧标签栏的「＋」或使用新标签页工具）。`available` 返回 `false` 时不显示 |
| `shortcutCommand?` | `string`                                                                                         | 新建入口旁显示的快捷键，值是本功能中某条带 `shortcut` 的命令 id                         |
| `singleton?`       | `boolean`                                                                                        | 每个会话或固定页面最多打开一个。已打开时，新建入口只切换到该标签                        |
| `minWidth?`        | `number`                                                                                         | 这个标签处于活动状态时右侧栏的最小宽度（px），不影响用户调整的宽度偏好                  |
| `persist?`         | `{ save(data: D): Record<string, unknown>, restore(saved: Record<string, unknown>): D \| null }` | 跨重启保存。`restore` 返回 `null` 表示丢弃这一项。默认只保存在内存中                    |
| `dispose?`         | `(tab) => void`                                                                                  | 标签销毁时回收资源（关闭标签、所属会话被删除）。插件停用时不会调用                      |
| `focus?`           | `(tab) => void`                                                                                  | 标签显示出来时调用，例如把键盘焦点交给终端。前一个标签被关闭、由它接替，而用户正在对话里输入时不调用 |

打开和修改标签使用 [`useSidePanel()`](./app-api.md#标签操作-usesidepanel)。从 2.1.0 起，`openFeatureTab()` 可以直接传入标签数据，这时不经过 `create`。只从其他位置（例如对话摘要卡片）打开、指向具体内容的标签，可以让 `create.available` 返回 `false`，不进入新建入口。

## `markdownBlocks`

`FeatureMarkdownBlock<D>` 把回复中特定语言标识的代码块显示成组件。只有位于顶层且已经闭合的代码块才会被替换。

| 字段         | 类型                             | 说明                                                                                   |
| ------------ | -------------------------------- | -------------------------------------------------------------------------------------- |
| `lang`       | `string`                         | 代码块的语言标识，例如 `acme-weather-card`。它会写入模型输出和历史会话，发布后不要修改 |
| `parse`      | `(content: string) => D \| null` | 解析代码块的内容。返回 `null` 时按普通代码块显示，内容不会丢失                         |
| `component`  | `ComponentType<{ data: D }>`     | 渲染组件                                                                               |
| `plainText?` | `(data: D) => string`            | 复制整条消息时用来替换这个代码块的文字。默认保留原代码块                               |

## `commands`

`FeatureCommand` 声明应用菜单和侧边栏账号菜单中的命令，命令可以绑定快捷键。

| 字段           | 类型                             | 说明                                                                          |
| -------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| `id`           | `string`                         | 在功能内唯一，格式与功能 id 相同。命令的 key 是 `feature:<功能 id>:<命令 id>` |
| `label`        | `() => string`                   | 显示的名称                                                                    |
| `run`          | `() => void`                     | 执行命令。不在组件中调用，不能使用 hook                                       |
| `appMenu?`     | `'app' \| 'help'`                | 放入应用的哪个菜单（macOS 原生菜单、Windows 自绘菜单）。默认不放入            |
| `accountMenu?` | `{ icon: FeatureIcon }`          | 放入侧边栏的账号菜单，并显示图标。默认不放入                                  |
| `shortcut?`    | `{ mac: string, other: string }` | 默认快捷键，用户可以在设置中修改。格式见下文                                  |
| `available?`   | `() => boolean`                  | 返回 `false` 时隐藏所有入口，快捷键也不响应。默认始终可用                     |

快捷键全部小写，用 `+` 连接，修饰键按 `mod`、`ctrl`、`alt`、`shift` 的顺序排列，主键放在最后，例如 `mod+shift+k`。`mod` 在 macOS 上是 ⌘，在其他平台上是 Ctrl，`ctrl` 只在 macOS 上单独使用。

## `composer`

`FeatureComposer` 扩展聊天输入框。

| 字段          | 类型                                                                                    | 说明                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `toolbar?`    | `ComponentType<{ session: ComposerSession }>`                                           | 工具条组件。其中的文字加上 `composer-toolbar-detail` 类后，窗口变窄时会隐藏                                   |
| `status?`     | `{ component: ComponentType<{ session: ComposerSession }>, visible(session): boolean }` | 输入框上方状态卡中的一行。`visible` 返回 `false` 时不显示，会话信息更新时应用会重新调用它                     |
| `beforeSend?` | `(request: ComposerSendRequest, signal: AbortSignal) => Promise<'proceed' \| 'cancel'>` | 应用在发送前依次等待每个功能的钩子。钩子取消或失败时，草稿会保留；功能注销、会话归档或停止时，`signal` 被中止 |

`ComposerSession` 是输入框所属的会话。右侧栏的侧聊也有自己的输入框，所以应用通过 props 和参数传入它，插件不要读取全局的当前会话。

| 字段         | 类型      | 说明                                                               |
| ------------ | --------- | ------------------------------------------------------------------ |
| `sessionId`  | `string`  | 会话 id。新对话也有这个 id，但要等第一条消息发出后，宿主才创建会话 |
| `isNew`      | `boolean` | 还没有发出第一条消息                                               |
| `isSideChat` | `boolean` | 是右侧栏中的侧聊                                                   |

`ComposerSendRequest` 包含 `session` 和 `kind`。`kind` 的取值是 `send`（新一轮，包括输入框、示例问题、编辑重发和 MCP 应用代发）、`followUp`（运行中追问）和 `goal`（开始 Goal）。不经过界面的发送（定时任务、远程控制等）不会触发 `beforeSend`。

## `slashCommands`

`FeatureSlashCommand` 是输入框斜杠菜单中的一条命令，排在应用自己的命令之后、Skill 之前。

| 字段          | 类型                                                                 | 说明                                                                               |
| ------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `id`          | `string`                                                             | 在功能内唯一，格式与功能 id 相同                                                   |
| `name`        | `` `/${string}` ``                                                   | 用户输入的命令名，不加 `feature:` 前缀                                             |
| `title`       | `() => string`                                                       | 菜单中的标题                                                                       |
| `description` | `() => string`                                                       | 菜单中的一句说明                                                                   |
| `keywords?`   | `readonly string[]`                                                  | 额外的搜索关键词                                                                   |
| `available`   | `(session: ComposerSession) => boolean`                              | 返回 `false` 时菜单中不列出                                                        |
| `whileBusy?`  | `boolean`                                                            | 会话正在运行或压缩时也列出并可以执行。默认不列出                                   |
| `run`         | `(session: ComposerSession, ui: SlashCommandUi) => Promise<boolean>` | 执行命令。返回 `true` 时清除输入框中的命令文字；会话已切换或文字已被修改时不做改动 |

`ui.showNotice(type, message)` 在输入框所在处显示一条提示，`type` 是 `success` 或 `error`。新提示会替换正在显示的提示，约 2.4 秒后消失。

## `chatOverlay`

`chatOverlay` 渲染在聊天区内，适合跟随会话的提示。它的 props 是 `ChatOverlayProps`：

| 字段        | 类型      | 说明                                                                                                    |
| ----------- | --------- | ------------------------------------------------------------------------------------------------------- |
| `sessionId` | `string`  | 聊天区的会话                                                                                            |
| `blocked`   | `boolean` | 聊天区有其他提示、文件正在拖入或者被设置页遮挡时为 `true`。这时浮层不应该显示，也不应该记作用户已经看到 |

## `chatSummary`

`chatSummary` 是聊天区「对话摘要」卡片中的一个区块（2.1.0 起），适合列出与当前会话相关的少量信息，例如插件为这个会话生成的文件。用户可以在聊天顶栏显示或隐藏这张卡片。

- 组件的 props 是 `{ sessionId }`，即卡片所属的会话。切换会话时，整张卡片会重新创建，不保留上一个会话的状态。
- 插件的区块按注册顺序排在应用自己的工作区信息之后。
- 区块的外壳用 [`ChatSummarySection`](./app-api.md#对话摘要)，每一行用 `ChatSummaryRow`。没有内容时返回 `null`，不占用位置。
- 卡片只放概要，完整的内容请放在插件自己的标签中，用 `useSidePanel().openFeatureTab(id, 'side', data)` 打开。

## `sessionGroups`

`FeatureSessionGroups` 把侧边栏项目下属于同一分组的会话收进一个默认折叠的分组行，分组行不参与分页。分组只是索引，会话仍然是普通会话。功能移除后，成员会话恢复平铺显示。多个功能都声明了分组时，会话归属于第一个认领它的功能。

| 字段                               | 说明                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `load()`                           | 侧边栏挂载或功能注册时调用，可能被重复调用，需要自行去重。失败时成员会话照常平铺显示 |
| `groupOf(sessionId)`               | 返回会话所属的分组 `{ id, createdAt }`，不属于任何分组时返回 `null`                  |
| `orderSessions(groupId, sessions)` | 返回重新排列后的会话，例如把进行中的会话排在前面。排序时只能取得会话 id              |
| `defaultOpen(groupId)`             | 分组行第一次渲染时是否展开，只在分组行挂载时读取                                     |
| `row`                              | 分组行组件，props 是 `{ groupId, open }`，由插件绘制                                 |

同一项目下的分组按 `createdAt` 降序排列，新的在前，整体排在未分组的会话之上。点击分组行时，应用切换展开状态；事件被 `preventDefault()` 时不切换。

## `sessionDriver`

`FeatureSessionDriver` 用于支持能在桌面端之外发起对话并答复模型提问的客户端，例如手机远程控制。它只有一个方法 `drives(sessionId)`，返回这个会话是否正由该客户端驱动。这类会话在桌面端只展示进展。

模型发起提问而本机没有对应的流式消息时，应用根据 `drives()` 的结果决定如何处理：会话由外部客户端驱动时，把提问留给该客户端答复；否则返回空答案，以免本机的这一轮对话卡住。结果变化时要调用 `invalidate()`。

## `sessionMark`

`FeatureSessionMark` 给插件创建的会话加上标记（2.6.0 起），让用户在侧边栏中认出它们。

| 字段               | 说明                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `marks(sessionId)` | 返回这个会话是否由本插件认领                                                                                                                                                       |
| `icon`             | 会话空闲时显示在行尾的图标。会话有运行中等状态时，让位给状态                                                                                                                       |
| `label()`          | 悬停图标时显示的说明，切换语言后会重新调用                                                                                                                                         |
| `deleteNotice?()`  | 永久删除认领的会话会连带删除插件自己的数据时，在确认框中追加的一句说明，返回当前语言的文字。批量删除时，选中的会话里有认领的就显示。只影响确认框，删除数据由插件自己完成。3.0.0 起 |

`marks()` 的结果变化时要调用 `invalidate()`。

## `externalApp`

`FeatureExternalApp` 只有一个字段 `profile`（2.2.0 起）。它声明这个功能是某个外部应用在桌面端的界面，`profile` 是这个应用启动 `ftai app --profile <名称>` 时使用的名称。

外部应用的插件后端用 `ctx.agents.create()` 创建会话时，可以传入 `listed: false`，声明这个会话只在应用中查看。只有 `ftai app` 启动的进程可以这样做，从这个会话分叉出的会话也沿用这个声明。

这样的会话不出现在桌面端的侧边栏、搜索、已安排任务的对话选择和手机上的会话列表中。用户从审批通知等入口打开它时，会话是只读的，输入框的位置显示「这个对话由 {名称} 创建，请在 {名称} 中查看和继续。」；有待审批的操作或模型的提问时，仍然可以在这里答复。

提示中的名称取声明了相同 `profile` 的功能的 `name()`，这个功能有 `view` 时，提示旁还有「打开 {名称}」按钮，点击后进入它的页面。没有功能声明这个 `profile` 时，提示中显示 profile 名称，也没有按钮。

## `viewSource`

`viewSource` 是画中画的画面源（2.7.0 起）。画中画是 Agent 操控窗口或网页时贴在对话区里的只读小窗，每个被操控的窗口或标签一张卡片。应用在功能注册时把画面源登记进画中画，功能停用、卸载或升级时随之撤销，它的卡片立刻消失并停止取流。

`AgentViewSource` 只有一个方法 `watch(sessionId, listener)`：订阅一个会话的卡片。订阅时先同步推一次当前的整组（可能是空数组），之后卡片有增减或字段变化时推整组。返回取消订阅的函数。

卡片 `AgentViewCard` 的成员：

| 成员                          | 说明                                                                   |
| ----------------------------- | ---------------------------------------------------------------------- |
| `id`                          | 在这个画面源里唯一且不变                                               |
| `label`                       | 悬停时显示，例如应用名或网站域名                                       |
| `icon?`                       | 应用或网站图标的地址                                                   |
| `aspect`                      | 画面的宽高比，未知时为 `null`                                          |
| `activeAt`                    | 最近一次被操作的时刻（毫秒），叠放时最近的在最前                       |
| `done`                        | 本轮已结束。完成效果与 30 秒后退场由画中画负责                         |
| `cursor`                      | 画面里的光标，坐标取 0～1，`pulse` 每点击一次加 1；本轮结束时为 `null` |
| `mount(container, onPicture)` | 把画面挂进画中画给的容器，返回停止取流的函数，见下文                   |
| `focus()`                     | 用户点了画面：跳到被操控的地方                                         |

只有叠在最前的卡片会被挂上；收起、隐藏、切走、被遮住或叠到后面时，应用调用 `mount` 返回的函数。`container` 只归画面源，应用不往里放东西，画面元素怎么摆都可以。

挂上时这张卡片算没有画面，画中画不显示它（收起成胶囊时照常显示胶囊）。画出第一帧后调用 `onPicture(element)`，交出容器里显示画面的 `<video>` 或 `<canvas>`；画面没了（取流失败、中途断了）调用 `onPicture(null)`，重新画出来时再交一次。停止之后再调用不起作用。

卡片离开最前时，画中画先从交出的元素拷下最后一帧、盖在容器上面，再调用停止函数，叠在后面的卡片显示的就是这一帧。卡片回到最前、重新挂上时，这一帧一直盖着，直到画面源再交出画面，所以画面源在本轮结束后（`done` 为 `true`）可以不再取流，画中画照样显示最后一帧。

定时任务发起的一轮没有人在看，应用不弹画中画。画面源推来的卡片不带轮次，应用按这个会话最近一轮判断，画面源照常推送即可。

## `trayMenu`

`trayMenu` 给菜单栏图标菜单贡献一块（2.8.0 起）：菜单最上面带子菜单的一行，例如电脑操控插件的「电脑操控」。几个插件的块按注册顺序排在最上面，下面依次是应用的「运行中」、最近对话和固定项。功能停用、卸载或升级时，这一块随之消失。

`FeatureTrayMenu` 的方法：

| 方法                  | 说明                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `getSnapshot()`       | 返回这一块此刻的内容 `FeatureTraySection`，返回 `null` 时不显示。应用同步菜单时读取，按内容判断要不要重建菜单       |
| `subscribe(listener)` | 内容变化时通知应用（内容没变时不必通知），返回取消订阅的函数。切换语言后也要通知，让文字跟着变                   |
| `select(itemId)`      | 用户点了这一块里的普通项，`itemId` 是那一项的 `id`。不唤起主窗口；抛出的错误只记日志                              |

`FeatureTraySection` 只放纯数据：

| 字段          | 说明                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| `label`       | 这一行的文字，已按当前语言                                                                                      |
| `icons`       | 应用图标的 `data:image/` 地址，画在这一行文字的左侧，多个时合成一张；没有时为空数组。最多取前 3 个；不是 `data:image/` 地址或长度超过 65536 个字符的不算、不占名额；解不出的不画 |
| `items`       | 子菜单的各项，按顺序显示                                                                                        |
| `emptyLabel`  | `items` 为空时子菜单里唯一的一项，灰色、点不了                                                                  |
| `active?`     | 这一块正在进行（例如有对话正在用电脑）。任一块为 `true` 时，应用在 macOS 菜单栏图标右侧画一个进行中的圆点        |

子菜单的项有两种：

- 普通项 `{ kind: 'action', id, label, enabled }`：文字由插件给，`enabled` 为 `false` 时灰色、点不了，点了由应用调 `select(id)`。
- 会话项 `{ kind: 'session', sessionId }`：文字「打开对话：<标题>」由应用按会话标题生成，点了由应用调出主窗口并打开这个对话，不经过 `select`。

子菜单的文字超过 40 个字时会被截断。

## 计划中的挂载点

以下两类挂载点目前还没有开放，将根据实际需要加入：

- 按插件记录的类型渲染对话节点，用于在对话中显示插件记录。
- 按工具名渲染工具调用卡片。
