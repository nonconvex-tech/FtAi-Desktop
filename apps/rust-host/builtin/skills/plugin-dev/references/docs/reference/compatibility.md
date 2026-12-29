---
description: 插件契约与 FtAi Desktop 版本的对应关系、ftai.contract 的写法、各契约版本的变化、插件前端的运行时要求，以及接口的废弃规则。
---

# 版本兼容性

开发插件时要关注两个版本：**插件契约版本**约定了插件可以使用的服务、扩展点、挂载点、公开接口和构建产物，它就是 `@ftai/plugin-sdk` 的版本号；**FtAi 版本**是应用自身的版本。每个 FtAi 版本实现一个确定的插件契约版本，并在发布说明中写明。

当前的插件契约版本是 **2.7.0**。各契约版本由以下 FtAi Desktop 版本实现：

| 契约版本 | FtAi Desktop                                       |
| -------- | -------------------------------------------------- |
| 2.0.0    | 0.13 至 0.14.3。包含插件前端的插件需要 0.14 及以上 |
| 2.1.0    | 0.14.4 至 0.14.8                                   |
| 2.2.0    | 0.14.9                                             |
| 2.3.0    | 0.14.10                                            |
| 2.4.0    | 0.14.11                                            |
| 2.5.0    | 0.14.12                                            |
| 2.7.0    | 尚未发布                                           |

契约 2.1.0 期间，外部应用接口（`ftai app --profile`）和 `@Remote` 的 `name` 选项在 0.14.7 中加入，`ctx.agents.create()` 的 `env` 选项和 `llm/provider-unavailable` 错误码在 0.14.8 中加入。用到这些接口的插件，请在说明中写明需要的 FtAi Desktop 版本。

插件运行时使用的以下组件由 FtAi 固定：

| 组件            | 版本        |
| --------------- | ----------- |
| React、ReactDOM | 18.3.1      |
| `cordis`        | 4.0.0-rc.12 |

## 声明版本要求

插件在 `package.json` 的 `ftai.contract` 中声明要求的版本，取能够提供插件所用全部接口的最低版本：

```json
{
  "ftai": { "contract": "^2.5.0" }
}
```

这个字段只接受 `^X.Y.Z` 一种写法，含义与 semver 的 `^` 相同：不低于该版本，且最左侧的非零版本号保持不变。

`ftai-create-plugin` 会写入生成项目时 SDK 的版本。之后如果用到了更新的接口，请提高 `ftai.contract`，并把 `@ftai/plugin-sdk` 升级到对应版本。

`ftai.contract` 写到 `^2.3.0` 及以上时，还要在 `ftai.capabilities` 中声明用到的敏感能力，见[能力声明与授权](../capabilities.md)。

## 版本号的含义

| 级别  | 含义                                                                                       |
| ----- | ------------------------------------------------------------------------------------------ |
| major | 不兼容的变更：删除服务、扩展点、挂载点或公开接口，改变它们的结构或语义，改变构建产物的约定 |
| minor | 只新增、不修改：新的服务、扩展点、挂载点、接口或可选字段                                   |
| patch | 不改变约定的修正：更准确的类型、文档修订，以及构建预设和命令行工具的缺陷修复               |

每个 FtAi 版本只实现一个 major 版本。假设插件声明了不同的范围，它们在各版本的 FtAi 上能否安装如下：

| 插件声明的范围 | FtAi 实现 2.4.0 | FtAi 实现 2.5.0 | FtAi 实现 3.0.0 |
| -------------- | --------------- | --------------- | --------------- |
| `^2.0.0`       | 可以安装        | 可以安装        | 不能安装        |
| `^2.5.0`       | 不能安装        | 可以安装        | 不能安装        |
| `^3.0.0`       | 不能安装        | 不能安装        | 可以安装        |

FtAi 在两个时机进行核对。安装时，版本不满足就拒绝安装，并说明插件要求的范围。FtAi 升级后的启动时，版本不满足的插件不会加载，侧栏的「插件」页面会标明「与当前版本的 FtAi 不兼容」。

因此，契约发布 minor 版本时，只使用旧接口的插件通常不需要重新发布。契约发布 major 版本时，则需要修改插件并重新发布，否则插件在新版 FtAi 上无法安装，也不会加载。

## 各版本的变化

### 2.1.0

新增的接口：

- 驱动 Agent：`ctx.agents.create()`、`resume()`，以及 Agent 句柄上的 `followup()`、`steer()`、`inject()`、`cancel()`、`whenIdle()` 等方法。
- 参与 Agent 回路的扩展点，例如 `tools/execute`、`tools/post-execute`、`agent/pre-step`、`agent/request`、`system-prompt/assemble`、`llm/stream` 和 `approval/request`。
- 会话、插件自己的存储与配置、Skill、后端斜杠命令、Goal、定时任务、子 Agent、后台任务、联网、向用户提问、凭据、审批、权限预设、沙箱、命令执行和网页路由等服务。
- `package.json` 的 `ftai.plugins`，以及插件前端的 `view.more`、`chatSummary` 和功能页组件。

完整的清单见[宿主服务与扩展点](./host-services.md)和[挂载点](./slots.md)。

这个版本有一处不兼容的修改：`ctx.agents.list()` 从同步改为返回 Promise。当时 2.x 的 SDK 只发布在 npm 的 `next` 标签上，同步版本也只能列出本进程见过的 Agent，因此按 minor 版本发布。

### 2.2.0

新增的接口：

- `ctx.localInstall`：插件自己的数据目录 `dataDir` 和缓存目录 `cacheDir`，以及本机 `ftai` 命令行的位置。
- `locale/*.json` 中的 `meta.data`，卸载确认按它说明插件保存的数据。
- 外部应用创建会话时可以传 `listed: false`，插件前端的 `externalApp` 与之配合。
- `tools/pre-execute` 返回 `{ kind: 'allow' }` 时，可以代答工具本身要求的审批。

以下三处修改了已有接口的行为，同样按 minor 版本发布，理由与 2.1.0 相同。此后不兼容的修改一律提升 major 版本。

- 拦截类扩展点的监听器失败（抛出错误、超时、插件进程不可用、答复的格式不对）时，从「拒绝」改为「当它没表态」。需要失败即拒绝的，在 `ctx.on()` 或 `ctx.tools.guard()` 的选项中写 `failClosed: true`，见[扩展点](./host-services.md#扩展点)。
- `ctx.permissionPresets.set()` 切到完全访问时，要用户先在设置中允许，否则报 `permission/full-access-not-allowed`，会话的权限保持不变。收紧权限和切换到其他预设不受影响。
- 插件的网页路由只接受本机回环地址和用户添加的可信 Host。请求带有 `Origin` 时，它必须与 Host 相同，不符合的请求得到 403。

### 2.3.0

新增 `ftai.capabilities` 能力声明。它只对 `ftai.contract` 不低于 `^2.3.0` 的插件强制，更早的插件照常加载，见[能力声明与授权](../capabilities.md)。

同一版本中有两处用户可以管理的设置发生了变化。它们不改变接口的形状，按 minor 版本发布，但会影响已有插件的行为：

- 代答审批要用户按插件授权。授权之前，插件在 `approval/request` 中答复的 `allowed-once` 和在 `tools/pre-execute` 中返回的 `allow` 都按没有表态处理，审批卡片照常显示，并写明插件的建议。契约早于 2.3.0 的插件同样如此。
- 切到完全访问从 2.2.0 的全局开关改为按插件授权：未授权时询问用户，最多等待 60 秒。原来的全局开关已经去掉，打开过它的用户需要重新授权。

### 2.4.0

这个版本只新增接口，不修改已有的接口：

- Agent 预设：`ctx.agentPresets`。插件可以注册预设，换掉使用它的会话的身份段、收起模型能看到的工具，注册需要声明 `presets.register`。`ctx.agents.create()` 的 `meta` 新增 `agentPreset`，用来指定新会话的预设。
- 读取历史会话：`ctx.sessionPersistence`、建在它上面的 `ctx.sessionQuery`，以及 `ctx.sessionProjectionCache`。插件可以只读地读取用户的全部会话，包括不在宿主内存中的会话，需要声明 `sessions.history`。

用到这些接口的插件，请把 `ftai.contract` 写到 `^2.4.0`。用法见[宿主服务与扩展点](./host-services.md#agent-预设)，能力见[能力声明与授权](../capabilities.md#十二项能力)。

### 2.5.0

这个版本只新增接口，不修改已有的接口：

- FTShare 访问令牌：`ctx.ftshare.accessToken()`。插件可以取得当前用户的 FTShare 短期访问令牌，以用户的账号和套餐访问 FTShare 金融数据。这是危险能力，需要声明 `ftshare.token`，并由用户按插件授权。

用到这个接口的插件，请把 `ftai.contract` 写到 `^2.5.0`。用法见[宿主服务与扩展点](./host-services.md#ftshare-访问令牌)，授权见[能力声明与授权](../capabilities.md#使用-ftshare-订阅)。

### 2.7.0

这个版本只新增接口，不修改已有的接口：

- 画中画的画面源：插件前端的功能定义新增 `viewSource`，可以把自己操控的窗口或网页显示在画中画里。
- 页面托管会话：`view` 新增 `session`，页面可以在主列显示自己的会话，右侧栏与底部面板跟着它。返回 `null` 时没有会话，右侧栏按 `sidePanel` 使用页面自己的。

用到这些接口的插件，请把 `ftai.contract` 写到 `^2.7.0`。用法见[挂载点](./slots.md#viewsource)与[`view`](./slots.md#view)。

### 2.8.0

这个版本新增接口，并调整一项默认行为：

- 菜单栏图标菜单：插件前端的功能定义新增 `trayMenu`，可以在菜单栏图标菜单的最上面放一块自己的内容。
- 工具索引：新增 `ctx.tools.describe`，说明插件按需加载的工具在系统提示词索引表里的用途与用法。
- 默认行为：插件在 `ctx.tools` 上注册的全局工具默认按需加载，模型用 `tool_search` 加载之后才拿到完整定义；写 `deferLoading: false` 可以让工具常驻。这项调整对所有契约版本的插件生效。

- 文件附件的类型：用户消息里文件块的 `attachment` 从 `FileRef` 改为 `UserFile`，补上了用户从本机附上的文件（`LocalFileRef`，带 `path`、没有 `attachmentId`），见[消息中的文件](./host-services.md#消息中的文件)。原样交回消息的插件不用修改，读取 `attachmentId` 的插件要先判断它是否存在。

用到新接口的插件，请把 `ftai.contract` 写到 `^2.8.0`。用法见[挂载点](./slots.md#traymenu)与[按需加载](../host.md)。

### 3.0.0（未发布）

FtAi 自带的插件与用户安装的插件分到了两个进程，对插件后端有以下影响，所有契约版本的插件都是这样：

- 用户安装的插件崩溃时，只重启它们自己的进程，FtAi 自带的功能不再受影响。
- 监听 `tools/post-execute`、`tools/result` 时，FtAi 自带插件的工具结果不再带 `value`（只有同一进程里的才有），`content` 照常可以读取和替换。
- 同一个扩展点上，FtAi 自带插件的监听器排在前面。
- 后端的 `process.stdout` 与 `process.stderr` 都写进日志，`process.stdin` 始终是空的。
- 不能再把 FtAi 的可执行文件当 Node.js 用：`child_process.fork()` 会报错，用 `process.execPath` 起的子进程会直接退出，`NODE_OPTIONS` 与 `NODE_EXTRA_CA_CERTS` 不起作用。要并行执行代码请用 `node:worker_threads`，要运行脚本请使用用户电脑上安装的程序。证书按操作系统的信任库检查。

这个版本还统一了界面组件的尺寸档与字号，有不兼容的修改：

- `Button` 的 `size` 改为四档：`xs`（24px）、`sm`（28px）、`md`（32px，默认）、`lg`（36px），另有 `xl`（44px）只用于整窗引导、登录、授权页的全宽主操作，图标按钮为 `icon-xs`、`icon-sm`、`icon`、`icon-lg`。原来的 `default`、`2xs`、`3xs`、`icon-2xs` 已删除，其余名字对应的高度也有变化。
- 字号工具类只剩 `text-xs`（12px）、`text-sm`（13px）、`text-base`（14px）、`text-lg`（16px），`text-2xs`、`text-3xs`、`text-nav`、`text-composer` 已删除。
- `Input` 默认高度从 40px 改为 32px；`DialogContent` 默认宽度从 512px 改为 448px。
- 菜单的单选项、勾选项一律在右侧显示对勾。
- `ctx.messageFeeds.register` 不再当场抛出 id 不可用的错误，改为由返回值的 `ready` 拒绝；`since` 可以返回 Promise，见[消息来源](./host-services.md#消息来源)。

新增的接口：`Checkbox`、`Badge`、`StatusDot`、`Spinner`、`Notice`、`EmptyState`、`Progress`、`Skeleton`、`cn`、`DropdownMenuCheckboxItem`；`Switch`、`Input` 的 `size`，`DialogContent` 的 `size`，菜单项的 `variant`（`warning`、`destructive`）；`sessionMark` 的 `deleteNotice` 与 `deleting`、`projectRemoval`、`toolbar` 的 `actions`，见[挂载点](./slots.md)；`view` 的 `contextLayout` 与 `rail.badge`，让页面的列表占满侧边栏、在导航入口显示状态圆点，见[`view`](./slots.md#view)；`mode` 声明一个顶层模式，自带侧边栏列表与主页面，在窗口顶部切换，配合它的有 `rail`、`more` 的 `modes` 和 `useFeatureActions()` 的 `openMode()`，见[`mode`](./slots.md#mode)。

## 插件前端的运行时

插件前端在 `ftai.client.external` 中声明它使用的应用共享模块。除了契约版本，FtAi 还会核对这里列出的每一项是否由当前版本提供。FtAi Desktop 0.14 及以上提供以下两项：

| 模块                 | 内容                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `@ftai/client-react` | React 与 ReactDOM 18.3.1：`react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom`、`react-dom/client` |
| `@ftai/client-app`   | `@ftai/plugin-sdk/app` 中的组件和 API                                                                            |

应用共享模块由 FtAi 版本决定，不随契约版本变化：即使契约版本不变，FtAi 也可能不再提供其中某一项。引用了这类模块的插件即使契约范围满足，也无法安装；已安装的插件在启动时不会加载，前后端都不运行。这时：

- 侧栏的「插件」页面会标出需要升级的插件以及缺少的模块，提示「插件需要当前版本未提供的客户端运行时」。
- 插件包、配置和停用状态都不受影响，用户可以卸载插件，升级到只引用现有模块的版本后恢复使用。
- 只有后端的插件，以及只引用现有模块的插件，不受影响。

如果插件同时不满足契约范围，或者根本不是为 FtAi 开发的插件，页面会优先提示这些原因。

## 按旧版契约编写的插件

按契约 1.x 编写的插件不能在当前版本的 FtAi 上加载，需要迁移后重新发布，详见[移植指南](../porting.md)。迁移完成之前，「插件」页面会根据插件的状态显示不同的提示：

| 插件的状态                                  | 「插件」页面的提示                                         |
| ------------------------------------------- | ---------------------------------------------------------- |
| 没有 `ftai.host` 和 `ftai.client`           | 不是为 FtAi 开发的插件，没有加载                           |
| 有 `ftai.host`，但 `ftai.contract` 仍是 1.x | 与当前版本的 FtAi 不兼容，没有加载                         |
| 后端已迁移，但前端仍引用已撤掉的运行时      | 插件需要当前版本未提供的客户端运行时：{运行时}，没有加载。 |

只迁移后端还不够。前端没有改写为 React 时，整个插件都不会加载，后端也不会运行。

## DeepSeek Harness 插件

FtAi 的插件接口沿用 DeepSeek Harness（dsh）的写法，它的插件容易移植，但目前还不能直接安装。这类包没有 `ftai.host` 和 `ftai.client`，安装时会提示「不是为 FtAi 开发的插件」。FtAi 也不读取 `dsh` 字段、`engines.dsh` 和 `cordis.patch.yml`。

大部分代码可以保留，修改后以新的包发布即可，详见 [DeepSeek Harness 插件的兼容与迁移](../deepseek-harness.md)。

## 接口的废弃

需要删除或修改结构的服务、扩展点、挂载点和接口，会先在 SDK 中标记为 `@deprecated` 并给出替代方案，参考文档也会同步注明。

废弃的内容至少保留 8 周，并跨过两个 FtAi minor 版本，之后才会随下一个契约 major 版本删除。FtAi 不提供跨 major 版本的兼容层。

## cordis 的版本

插件进程使用的 `cordis` 版本由 FtAi 固定，写在 SDK 的 `peerDependencies` 中。请把相同的版本写进插件的 `devDependencies`，运行时使用的是 FtAi 自带的那一份。更换 `cordis` 版本改变了插件可见的行为时，契约版本会按上述规则提升。
