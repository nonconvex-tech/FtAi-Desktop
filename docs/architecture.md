# 架构

## 总览

```text
┌──────────────────────── Electron 主进程（系统能力） ──────────────────────────────┐
│ 窗口 / 托盘 / 菜单 / 更新 / 深链 / 内置浏览器与 Chrome 扩展宿主 / MCP App 沙箱       │
│ 通知 / 对话框 / 剪贴板 / 日志与 Sentry / 监督宿主 / 生命线页                       │
└──────┬─────────────────────────────────────────────────────┬────────────────────┘
       │ Broker（起停、就绪、起插件进程、导入时取旧令牌）          │ preload IPC（packages/shared 契约）
┌──────▼──────────────────────────────┐     宿主协议      ┌──▼───────────────────────────┐
│ Rust 宿主（跟随桌面端，或后台服务）      │◄────────────────►│ 渲染进程                       │
│ 插件框架                               │                  │ React 应用                     │
│ Agent 核心（Loop、会话、模型、工具）      │                  │ + 插槽注册表                    │
│ 核心一方插件（静态编入）                 │                  │ + 界面插件加载器（自写）          │
└──────▲──────────────────────────────┘                  │ + 各插件的界面一半（React）       │
       │ 插件协议（本机 WebSocket）                            └───────────────────────────────┘
┌──────┴──────────────────────────────┐
│ TS 插件进程（主进程起的 utilityProcess） │
│ 非核心一方插件 │ 用户装的插件 │ 外部应用    │
└─────────────────────────────────────┘
```

本文档介绍 **FtAi-开源金融终端**（FtAi Desktop）的整体架构。主进程与渲染进程的边界位于 `apps/electron/` 与 `packages/shared/` 的 IPC 契约；桌面端后端由 Rust 宿主（`apps/rust-host`）承担，非核心一方插件与用户装的插件各在一个 TS 插件进程里运行。

## 进程模型

### Rust 宿主

- 每个数据目录同一时刻只有一个宿主（`crates/host/src/daemon.rs`）：数据目录下的 `daemon/` 里有持有者独占的锁与只给当前用户的登记（pid、端口与令牌、版本、是不是桌面端起的，以及它的可执行文件的路径与文件身份）。有两种起法，业务代码相同：
  - **桌面端起的（`--managed`）**：主进程的直接子进程，跟着它启动、退出，主进程侧在 `apps/electron/main/host/`（`engine-process.ts`、`host-manager.ts`）。两者之间是标准输入输出上一行一帧的 JSON（`crates/host/src/broker.rs`，下称 Broker）：宿主打招呼（带约定的版本与应用版本）、报告在等旧服务、被占用、就绪、启动完成；主进程答应或拒绝它继续、请它退出。标准输入一断（主进程崩溃、被强杀）宿主就自己退出。页面的票据只在就绪消息里给，不写进登记。同机的命令行照登记连上它。
  - **桌面安装包里的 `ftai`**（`crates/cli/src/desktop.rs`）：连应用里的宿主，应用没开就打开它、等它就绪；`stop`、`restart` 请应用退出、重启。桌面安装里的宿主拒绝以后台服务的方式启动。
  - **后台服务（`--serve`）**：命令行安装包里的 `ftai` 起的，没有桌面端的机器用。客户端拉起宿主可执行文件、读它转来的一行消息；可执行文件起一个脱离客户端的 `--serve` 进程（Unix 上 `setsid`；Windows 上带无窗口的控制台，宿主再起的控制台程序不弹窗口）。登记在、健康检查却连续 10 秒不通过（卡死）时强行结束它，自己接替，`--stop` 同样处理。没登记的（还在启动或正在退出的）等它最多 90 秒：到时还占着，而它撤登记时写下过退出记录（`daemon/exiting.json`，pid 与启动时刻）或本次请它退出过，核对是同一个进程后强行结束；说不清是谁的不动，报告被占用。`--find` 只看不动：有宿主就交出它（`ready` 或 `occupied`），没有时答 `not-running`，不拉起（`ftai status` 用）。
  - **监督**：宿主意外退出时主进程按退避重启它，页面自己重连、不重新加载。还没启动完就退出或超时算一次启动失败，连续两次之后用安全模式（`--safe-mode`，`crates/host/src/safe_mode.rs`）：只启用对话、登录与设置所必需的插件，按「启用哪些」列名单，新加的默认停用；只管这一次启动，不改用户的开关。计数存在 userData 的 `engine-starts.json`，正常启动成功、应用换版本或用户选择恢复正常启动后清零。用户也可以在生命线页选择「以安全模式重启」，之后同样一直用到恢复正常启动。安全模式也起不来时停止自动重试。
  - **退出**：退出应用时宿主随之退出。有对话在进行时先问用户，等它们完成、立即退出或取消；系统关机与退出信号不问。装更新前最多等 60 秒。
  - **进程清理（`crates/process-guard`）**：宿主把自己与它起的命令、终端、MCP 服务器、插件子进程按进程组（终端按会话）登记在 `daemon/processes/`，正常退出时结束它们。被强杀留下的由下一个宿主启动时清理，桌面端在宿主异常退出后立即跑一次 `--reap`。编号会复用，所以只结束核对过启动时间与开机标识、确认是自己的组，分不清时不动。Windows 上用随宿主关闭的作业对象，正常退出时留下开着可见窗口的程序（如模型替用户打开的文档）。自行脱离会话的程序（如 tmux）不在范围内。
  - **谁来当宿主**：宿主有效是指起它的可执行文件在磁盘上仍是同一个文件；文件被换掉或删掉（原地升级、重新编译、应用被替换或删除）即过期。拉起方看到的四种情况：没有宿主时自己当；有效且是同一可执行文件起的，连上它（`ready`）；过期时请它退出并接替；有效却是另一份安装起的，不动它，返回 `occupied`。桌面端不接着用别人起的宿主：同一份安装的后台服务，请它等在跑的轮次结束后退出再自己起。要换人只能明确操作：`--stop`，或客户端在用户确认后带 `--takeover` 拉起。启动环境里的 `FTAI_*` 不算身份，要换设置先停再起（`pnpm dev:electron` 默认先停）。
  - **安装说明与环境**：应用其余部分的位置、版本与构建开关读可执行文件旁的 `ftai-rust-host.json`（`crates/host/src/install.rs`，打包时由 `scripts/package/after-pack.cjs` 写下；命令行安装包的来历是 `cli`，凭据存文件、日志写在数据目录里，见 [linux.md](linux.md)），登录 shell 的环境与 locale 自己读（`shell_env.rs`）。
  - **日志与生命周期**：宿主自己写应用日志、报 Sentry（`log.rs`）。后台服务在收到退出请求或可执行文件被替换（每 10 秒核对一次）时退出，退出前先等在跑的轮次跑完（最多 60 秒）。请宿主退出走带令牌的 HTTP 请求：`POST /stop` 明确停止（`--stop`、`--takeover`），桌面端起的宿主收到后请主进程退出整个应用；`POST /shutdown` 仅在宿主自查确已过期时退出（否则 409，桌面端起的一律 409）。
  - **分级（`tier.rs`，服务 `ftai_ext::presence`，仅核心插件）**：桌面端起的宿主，或有人持有 `presence::hold`（命令行宿主开着远程控制、或 `ftai run` 与外部入口经 `host.attend` 持有）时为 `Attended`，连着的页面与手机远程控制不算；否则仍有轮次在跑为 `Draining`；否则为 `Idle`。离开 `Attended` 时定时任务停止投递（恢复时错过的重复任务不补投，过点的一次性任务立即投）、从外部采集数据的功能停止采集（不改用户设置）、远程控制断开、内置终端结束，审批与提问按无界面收尾；进入 `Idle` 后停掉 MCP 服务器。重新有人持有时恢复。`host.status` 返回当前分级。
- 宿主包含三部分：插件框架、Agent 核心、静态编入的核心一方插件。核心插件与 Agent 核心同进程，核心插件里的 `unsafe` 仅限 FFI，导出边界捕获 panic。
- 原生依赖（PTY、文件监听、沙箱）直接使用 Rust crate，不再经 Node 原生模块。
- 出网一律认操作系统信任库里的证书：Rust 一侧的客户端都从 `crates/tls` 取，TS 插件进程与 pnpm 带 `NODE_USE_SYSTEM_CA=1`，主进程用 Electron 的 `net.fetch`，不用 Node 的 `fetch`（连本机宿主除外）。只有 Linux 上一份 CA 证书都没有时退回内置的 Mozilla 根证书并记警告；证书没通过时照实报错，不换规则再试。

### 凭据

业务插件只写凭据的引用或记录的地址，值由凭据服务（`plugins/credentials-keyring`）保管。存在哪里按平台分：

| 构建 | 存放处 |
|---|---|
| macOS 打包版 | 数据目录下的 `credentials.enc`，由桌面端主进程用 Electron 的 `safeStorage` 整份加密（`apps/electron/main/credentials/`），宿主经 Broker 读写（`crates/host/src/credentials.rs`）。加密密钥在系统钥匙串里，只信任本应用 |
| Windows 打包版 | 凭据管理器，宿主自己读写（`windows_keyring.rs`） |
| 开发版、命令行安装包 | 数据目录下的 `.credentials.yaml`，只给当前用户 |

- **先验证，后写入**：系统的加密不校验内容，密钥丢了还会不声不响地新建一把，所以文件自带标识与摘要，以现有文件能不能通过验证为准。主文件不行就用上一次写入之前的副本 `credentials.prev.enc` 恢复；两份都不行时一律不写。删除时副本里的一起删。
- **存不下来不挡登录**（`store.rs`）：存放处整个用不了时改用只在内存里的凭据，退出就没了，界面上如实说明，远程控制停用，旧版数据这次不导入。插件自己生成、别处的数据靠它的密钥（远程控制的身份、下游发行版声明的 `irreplaceable`）这时读不到也不许新建，免得恢复之后盖掉原来的。用户可以重试，或者不要解不开的那份：旧文件改名留着、不再读回，这次的登录随即存下，之前先说明本机哪些内容会打不开。
- **旧版本的 macOS 钥匙串条目**（`migrate.rs`）：拿到数据目录之后逐条搬进来，进度记在 `credentials-migration.json`。读不出不当作没有：那一条照旧从钥匙串读，下次再搬。全部搬完、之后又正常启动过一次才删旧条目；丢了无法再生成的那几条一直留着，只读。

### 生命线页

主进程自己的一页（`apps/electron/lifeline/`、`apps/electron/main/lifeline/`），盖在主窗口上，不依赖宿主、插件与应用的界面构建：启动过久、宿主起不来、被占用、安全模式、页面崩溃或没有响应时显示，说明现状与此刻能做的操作。每一页右上角都有「更新与反馈」，里面能检查更新、提交反馈、导出诊断日志、以安全模式重启，返回后回到原来那一页；检查更新与导出诊断日志原生菜单里也有。菜单的「检查更新」在主界面照常可用时由应用内的更新弹窗接，宿主没就绪、界面没加载好或已崩溃、安全模式、停在登录页时打开这一页，登录页右上角也有入口。诊断日志是最近三天的运行日志与基本信息，脱敏后存成文件，不自动发送。反馈不需要登录，由主进程直接提交，可以附上诊断日志，发送前能看到内容；发不出去时存成文件。

### TS 插件进程

- 主进程替宿主起（Electron 的 `utilityProcess`，`apps/electron/main/host/runtime-processes.ts`；宿主侧 `crates/plugin-host/src/runtime.rs`），不另带 Node。命令行起的后台服务没有桌面端，也就没有 TS 插件。起哪个、带什么环境由宿主经 Broker 请求；主进程只转交输出与退出，插件协议不经过它。
- **按角色分进程**（`crates/plugin-host/src/worker.rs`）：

  | 角色 | 里面是什么 | 说明 |
  |---|---|---|
  | `first-party` | 随应用分发的插件 | 能用标为内部的服务 |
  | `third-party` | 用户装的插件与开发中的插件 | 有启用着的才起，全部停用后结束；排在一方插件之后激活。插件的 Web 路由在这里。允许加载别人签名的原生模块（macOS 上是单独签名的 `Helper (Plugin)`，见 `scripts/package/mac-sign.cjs`） |
  | `external-app` | 一个外部应用的插件 | 每个应用一个，见下 |
  | `package-manager` | 安装插件用的 pnpm | 跑完一条命令就退出，不连宿主 |

- **接入**：宿主为每个进程发一张一次性票据，主进程经进程间消息交给它（不进命令行与环境变量），它拿着票据连宿主协议端口上的 `/runtime`。角色由宿主按票据认定，进程自己报的不算；它调用宿主时报的插件名必须是交给它的那些，否则断开、结束这个进程并按安全问题上报。
- 各进程的监管状态各有一份：崩溃后的退避、加载失败的列表、拿着的 agent 与会话、留下的工具拦截点。一个进程反复崩溃不影响别的进程里的插件与进行中的会话。消息投影只有用户装的插件能登记，只看它们的进程。
- 进程内用上游 `cordis`（4.x）管理作用域、effect 与服务，对宿主的调用经双向 IPC 协议转发。
- **安装包里的主程序不能当 Node 用**：打包时关掉 Electron 的三项 Node 开关（`scripts/lib/node-fuses.mjs`），`ELECTRON_RUN_AS_NODE`、`--inspect` 一类参数与 `NODE_OPTIONS`（连同 `NODE_EXTRA_CA_CERTS`）都不起作用，`child_process.fork()` 报错。开发版没有关。起 Node 进程只用 `utilityProcess`，写了别的由 `tests/architecture-guard.test.ts` 拦下。
- 除此之外插件可使用 Node 的能力，也可携带 Node-API 原生模块（napi-rs）或 WASM。
- 进程崩溃时宿主撤销其全部注册，进行中的拦截类调用按规则收尾（默认 fail-open，声明 `failClosed: true` 的按拒绝处理），随后重启进程并重新激活插件；进行中的会话可继续。
- **外部应用进程（`ftai app --profile <名>`，`crates/plugin-host/src/apps.rs`）**：外部应用每次连接时另起一个进程，只加载 `profiles/<名>/plugins/` 中的插件，参数与 stdio 交给插件；不碰全宿主工具拦截点、消息投影与 Web 端口，崩溃不重启，连接断开即退出并撤销注册。其注册经 `Context::filtered` 按会话过滤，只作用于它建立、续上的会话及其子会话。

### 脚本子进程

- 模型的 `exec` 工具（`plugins/code-mode`）把脚本交给宿主自己以 `--code-worker` 起的子进程执行：一段脚本一个进程，跑完即结束，另备一个空闲进程减少等待。引擎是编进宿主的 QuickJS，不依赖 Electron 或 Node。
- 脚本没有文件、网络与进程接口，要做的事都经标准输入输出请宿主调工具，照常过权限与审批。进程另由系统沙箱锁住（`src/worker/confine.rs`），锁不上就报错，不运行脚本：

  | 平台 | 沙箱 | 锁住之后 |
  |---|---|---|
  | macOS | Seatbelt，拒绝一切 | 文件、网络、起进程都不行 |
  | Linux | seccomp 白名单，不依赖 bwrap，容器里也能用 | 同上 |
  | Windows | 不带能力的 AppContainer，加最多一个进程的作业 | 同上，但系统目录等对所有应用开放的位置可读 |

- 内存上限 256 MB，到顶时脚本收到报错。没有 `Intl` 与 `Temporal`，`toLocaleString` 只覆盖常用的数字与日期写法（`src/worker/locale.js`）。

## 插件框架

借鉴 Cordis 概念，只实现实际用到的部分：

- **作用域**：插件是作用域树上的节点。注册（工具、提示词段、事件监听、服务）挂在注册者作用域上，停用时由 `Drop` 自动撤销。
- **服务**：插件提供与依赖服务；核心不依赖 TS 插件提供的服务，依赖只从 TS 指向核心。
- **事件**：通知（emit）、逐个询问直到有结果（bail）与瀑布（waterfall），监听者有序、支持 `prepend`。所有扩展点均为异步，核心等待监听者时不持有锁。
- **会话过滤**：作用域可附带会话过滤器（`Context::filtered`，子作用域继承），按会话生效的注册只对匹配会话生效。
- **启停与功能开关**：
  - 核心插件支持运行中启用/停用（不卸载代码）；TS 插件支持运行中安装/升级/卸载（换版本时重启用户插件的进程，宿主与一方插件的进程不重启）。
  - 「功能与插件」页的一行对应一个功能插件包。后端是核心插件的功能，核心插件在随应用分发的清单上绑定到该行；必达通道（更新、公告）与内置功能（自选、问题反馈、终端、对话来源）不可关闭也不列出；电脑操控（`computer-use`，仅 macOS ≥ 14 挂载）是唯一例外：不在「功能与插件」页列出，而在设置侧栏「集成」组单独占一格。
  - 开关存于插件目录 `disabled.json`（`crates/plugin-host/src/switches.rs`）。列出的一方功能为常驻行（`resident`）：插件常驻，开关仅启停工作作用域（核心插件经 `ftai_ext::switch` 跟随；TS 插件的宿主一半随开关启停），界面一半与核心插件只在远程停用时撤下。第三方插件关闭时两半连同绑定核心插件一起停用。
  - 停用顺序：先将界面一半移出启动图 → 停插件进程里的宿主一半 → 按组合逆序停核心插件；启用顺序相反。卸载时先移出启动图再删包；升级期间沿用旧启动图行，换完插件进程后再切新版本。
  - 正常退出前先经 `turn::stop_for_exit` 取消在跑轮次并写入收尾；被强杀时下次打开会话补记 `interrupted`。重新启用时按 `Engine::live_sessions` 补建内存中已有会话的状态。

## 插件模型

### 两种插件

| | 核心一方插件 | TS 插件 |
|---|---|---|
| 写法 | Rust crate，静态编入宿主 | npm 包，宿主一半用插件 SDK，界面一半写 React |
| 谁能写 | 一方团队 | 一方团队（非核心一方插件）与第三方 |
| 运行位置 | 宿主进程内 | TS 插件进程 |
| 能力 | 全部扩展点 | 全部扩展点；身份等内部能力只给一方插件 |
| 延迟 | 进程内调用 | 每次跨进程多一次本机 IPC |
| 崩溃范围 | 整个宿主 | 只影响同一个进程里的 TS 插件 |

核心一方插件位于 `apps/rust-host/plugins/`，非核心一方 TS 插件位于 `packages/plugins/`。

### 能力对等与跨进程扩展点

扩展点只定义一次（`apps/rust-host/crates/ext`）：同时生成核心插件的 Rust trait、TS SDK 类型（`packages/plugin-host-api/src/generated.ts`）与协议路由，标为内部的不进公开 SDK。

| 交互方式 | 扩展点 | 跨进程做法 |
|---|---|---|
| 声明式注册 | 工具、提示词段、模型路由、联网搜索 provider、MCP 服务器、凭据 | TS 插件推送状态，宿主存本地副本，每步同步读取不产生 RPC |
| 拦截与改判（瀑布） | `tools/pre-execute`、`approval/request`、`user-questions/request`、`fs/*-intent` | 请求/响应，与核心监听者共用有序链；默认 fail-open，声明 `failClosed: true` 时失败按拒绝 |
| 等待生命周期 | `agent/created`、`agent/pre-step`、`agent/turn-stopping` | 请求/响应，宿主等插件返回再继续 |
| 观察 | `session/event`、`agent/assistant-stream`、会话创建与销毁 | 单向通知，流式输出按 chunk 合批 |
| 会话状态 | 插件记录、会话投影 | 追加记录直接转发；投影 reducer 跑在 TS 进程，配合冷启动投影快照缓存 |
| 工具执行 | TS 插件注册的工具 | 请求/响应，支持流式返回进度 |

插件协议双向并发，支持嵌套调用（钩子处理中回调宿主）。

插件之间交换的东西也经宿主：消息来源的登记处在宿主（`crates/plugin-host/src/message_feeds.rs`），来源插件用公开的 `ctx.messageFeeds` 登记，主动助理用内部的 `ctx.messageFeedRegistry` 收下、定时来读，两边不必在同一个插件进程里。主动助理没开时 `messageFeeds` 不提供。

### 契约与权限约束

- 模型可见的输入必须能从会话日志重建；插件写入会话的数据使用可忽略插件记录，卸载后会话仍可打开。
- 插件之间不引用运行时代码，经服务协作；仅类型引用公开服务、事件与 remote 声明允许。
- 顶层模式：应用自带「工作」，功能可以各声明一个（`FeatureDefinition.mode`），自带侧栏列表与主页面。模式与「当前在哪个页面」由 `stores/react/navigation.ts` 一起管，插件、定时任务与多数功能页在各模式里都能打开、不改变模式；功能关着时它的模式不出现。只有「工作」时界面上没有模式。
- 由功能 id 派生的标识（导航、右栏、菜单命令、设置页、偏好）统一加 `feature:` 前缀，见 [挂载点参考](plugins/reference/slots.md)。
- **能力声明与按插件授权（SDK 2.3.0 起）**：插件在 `package.json` 的 `ftai.capabilities` 中声明敏感与危险能力，危险能力在调用时按插件向用户申请授权，见 [能力声明与授权](plugins/capabilities.md)。
- **与 0.12 写法的关系**：TS SDK 沿用 0.12 的 Cordis 写法与服务/扩展点命名，跨进程差异集中在异步化、活对象改为句柄与 SDK 类型替换；前端改用 React 与 `@ftai/plugin-sdk/remote`（应用桥直接挂载宿主命名空间，已移除旧 `$mount`）。详细对照见 [移植指南](plugins/porting.md)。

### 安装与门禁

- TS 插件装进宿主数据目录下的插件目录，用随应用分发的 pnpm 安装（主进程替宿主起的 `package-manager` 进程）；安装前由 Rust 宿主（`crates/plugin-packages`）执行三项门禁核对：来源（npm 官方源及完整性哈希）、白名单（开启时）、契约版本（`ftai.contract` 与 `ftai.client.external` 行检查）及能力声明合法性。
- 下载源遵循设置页选择（npmmirror 或 npm 官方源，存于 `registry.json`），开发时 `FTAI_PLUGIN_REGISTRY` 优先。插件市场安装额外核对完整性哈希（见 [发布与安装](plugins/publish.md)）。
- 外部应用 profile（`profiles/<名>/plugins/`，`ftai plugin --profile`）额外放行本地 `.tgz` 包文件。
- 开发插件目录（`plugins-dev/`）同样放行本地 `.tgz`，由桌面端插件进程接在用户插件之后加载，对话第一次装卸前请用户本人确认；带着开发插件的一代插件进程激活失败或崩溃时隔离它们（`crates/plugin-host/src/dev.rs`，见 [在 FtAi 中开发插件](plugins/develop.md)）。

## Agent 核心

- Agent Loop、插话与排队、提问、上下文压缩、Goal、Orchestrator、子 Agent、Todo、会话标题、分叉、模型适配、工具集、权限预设与附件均在 `apps/rust-host/crates/agent` 与 `crates/llm` 中实现，按扩展点切分。
- **LLM 协议层（`crates/llm`）**：基于 `reqwest` 自研 HTTP 与流式解析，支持 OpenAI Chat Completions（`completions.rs`）、OpenAI Responses（`responses.rs`）、Anthropic Messages（`messages.rs`）与 Google Gemini API（`gemini.rs`）四种协议，由提供方配置按模型选协议。工具参数 schema 经 `crates/llm/src/tool_schema.rs` 统一规整后再发往各厂商；推理内容写回原字段、跨模型仅对同模型保留推理签名，确保续聊与多协议切换稳定。
- **工具按需加载**：只有核心工具常驻；其余内置工具、插件的全局工具与 MCP 服务器的工具按需加载，系统提示词里的索引表按组列出它们，经 `tool_search` 按需引入完整定义。
- **跨端工具**：控制端可以把本机插件的一组工具借给它连着的被控端。插件在 `crates/agent` 的 `peer_capabilities` 声明能力并在可用时给出工具；授权、协议、调用与审批在 `plugins/remote-control/src/peer`。被控端把它们登记成带设备前缀的按需工具，执行仍在控制端，消息走远程控制已有的端到端加密连接。
- **内置提示词**：FtAi 身份（`PERSONA`）与回复语言规则（`REPLY_LANGUAGE`，宿主固定、插件不可改）在 `crates/agent/src/prompt.rs`；功能段落随各自插件注册，受 `crates/host/tests/model_visible.rs` 守卫。

## 会话存储

- 读写冻结的会话格式 v4（持久事件、插件记录与投影快照），兼容读取 0.12 写出的会话（2026-11-18 起不再支持降级回装 0.12.5）。
- macOS / Linux 对 `session.lock` 加 `flock`，Windows 使用命名信号量 `Local\dsh-session-lock-` 做写锁隔离。
- **正文搜索（`crates/agent/src/session_search/`）**：`session.search` 查派生的 SQLite FTS5 索引 `$FTAI_HOST_HOME/search-index.sqlite`，只收用户发出的消息（含附件名）与助手正文，标题取自内存里的会话目录。独立线程在启动后台补齐、之后随记随收；索引损坏或版本不同时删掉重建，不影响会话。
- 仅发送时取写句柄；宿主异常退出留下的未闭合轮次在取写句柄时补写闭合事件，只读查看时仅在推给界面的事件流中补齐，不写盘、不占锁。
- `$FTAI_HOST_HOME`（默认 `~/.ftai/harness`）下统一存放设置、凭据引用、MCP/Skill 开关、定时任务，以及插件配置所在的 profile 补丁层 `profiles/ftai/cordis.patch.yml`（与 0.12 共用这个文件，`crates/profile`）。

## 前端接入与界面插件启动图

- **渲染进程**：采用 React 18.3.1（0.14 起彻底移除 Vue），遵循「基础 → 服务 → 状态 → 组合 → 视图」单向分层。插槽注册表位于 `stores/react/features.ts`，公开组件与接口经 `@ftai/plugin-sdk/app` 暴露。
- **宿主协议**：宿主与界面之间通过 WebSocket JSON 帧通信（令牌鉴权），支持请求/应答与流式方法。核心插件的边界类型由 Rust 经 ts-rs 生成到 `packages/client/app/src/client/types/host/<插件>.ts`（运行 `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate> --test typescript` 同步）。
- **随应用分发的界面是静态文件**（`scripts/lib/ui-bundle.mjs`、`apps/electron/main/host/web-app.ts`）：启动壳、应用自己的两行（`@ftai/client-react` 与 `@ftai/client-app`）和一方插件的界面一半在构建时放进同一个目录，每个插件单独一块，另有清单 `assets/plugins.json`。主进程从 `ftai-app://app/assets/` 直接提供，不经过宿主。有哪些一方插件取自 TS 插件运行时的依赖，下游发行版经 `FTAI_PLUGIN_RUNTIME_DIR` 换成自己的。开发版持续跟随各插件的产物，页面每秒重读清单，就地换上。
- **启动图由宿主说**（`crates/plugin-host/src/client.rs`、`crates/host/src/server.rs`、`packages/client/shell/src/`）：宿主经 `GET /client/events`（SSE）给出启用了哪些一方插件（只有包名）、装了哪些第三方插件（带产物地址）。连上即推整图，清单、开关或产物变化时推新的整图。第三方插件的产物经 `GET /client/<包名>/<文件>?rev=<rev>` 取，revision 是入口产物内容的 SHA-256 前 16 位，不符返回 404。
  - 两条路由都要 `Authorization: Bearer`。主进程经页面同源 `ftai-app://app/client/...` 转发并附加令牌，宿主未就绪时等待，令牌不进渲染进程。
- **启动与隔离**（`@ftai/client-shell`）：先装应用自己的两行，再按启动图加载其余的行，都激活后挂载应用。之后按图对账，停用即撤销插件的实例、登记与样式。第三方插件与一方插件用的是同一份 React 与 `@ftai/plugin-sdk/app`。
  - 应用自己的行加载不了算启动失败，由生命线页接手。一方插件坏了或 10 秒内等不到它要的服务，只少它一个，应用照常并上报；晚到的照样就地出现。第三方插件不等。
  - 插件画在应用里的每一块单独包一层 `SlotErrorBoundary`（`components/react/SlotErrorBoundary.tsx`），渲染出错时只换掉那一块。

### 一方插件的订阅模型接口

个人订阅不是应用账号，也不是自定义 API Key。以下接口只在 `@ftai/plugin-sdk-internal/app` 提供，不属于第三方插件契约。宿主负责授权、凭据、模型目录和每次请求的权限检查；界面插件只读取展示状态，不接收凭据。

1. 在 `apply` 中调用 `provideSubscriptionRemote(ctx, provider)`，再用 `ctx.inject` 等待 `remote.<provider>` 就绪。在该作用域里创建状态，通过 `ctx.effect(() => registerSubscriptionProvider(extension))` 注册。`provider` 必须和宿主标为 `subscription: true` 的路由名称一致，不能用展示名或模型 ID 代替。
2. `SubscriptionProvider` 的 `subscribe(listener)` 返回取消订阅函数。首次同步结束（包括失败）后 `isReady()` 返回 `true`；只有已获调用许可且有可用模型时 `isAvailable()` 才返回 `true`。状态变更时通知监听器。首次同步失败也要通知，避免阻塞启动。停用或换代时停止监听并丢弃旧请求结果。
3. `SummaryRow({ onOpen })` 在「设置 → 模型」的订阅分组内提供一行 `SettingsRow`，`DetailView({ onBack })` 提供带返回入口的 `SettingsPage`。`detailTitle()` 和 `pickerLabel()` 按当前语言返回详情标题和选择器分组名；`Usage` 显示当前用量归属和管理入口。最后一个订阅插件撤销后整组消失。
4. `ErrorRecovery({ code, status, providerCode, onOpen, children })` 按失败事件上的路由挂载，`onOpen()` 打开该订阅的设置详情。没有对应恢复操作时显示 `children` 中的默认说明。历史会话也会渲染错误卡，不能在挂载时发起授权或重试。

用户可在本机对话中手动选择订阅，旧会话按服务商和模型 ID 一起恢复；来源不可用时等待重选。新会话不默认选择订阅。订阅可用时无需登录即可进入工作区，但不会获得应用账号权限。远程会话、定时任务和插件代发不能借用订阅额度。

## 失败的分类与上报

- 三端共用一套失败类别（`packages/shared/errors/`，类型由 Rust 宿主生成）：断网、超时、证书没通过、服务端、登录被拒、系统能力用不了、存储、安全校验失败、不兼容、宿主自身、原因未定。类别决定要不要上报、能不能用旧数据顶上；登录被拒与安全校验失败不能降级。
- 分类放在错误的 `details` 里：Rust 用 `RemoteError::classified`，主进程用 `classifiedError`。错误码与线上格式不变，没分类的按普通业务失败处理。
- 上报只在失败离开进程的地方做一次：宿主是协议分发处与不经协议的后台流程的出口（`RemoteError::at_boundary`），主进程是 IPC 处理器与更新器（`failure-boundary.ts`）。内层只抛不报。同一操作的同一种失败每次运行只报一次。
- 上报的事件离开本机前去掉用户目录、网址参数、令牌与邮箱（`redact`）。
- 界面给用户的后续操作只能取 `UserAction` 里的值，不让用户去系统工具里排查；原因未定时照实说，不列猜测。

## 服务端暂时连不上时

- 登录者、模型清单、默认模型等配置各留最近一次有效的结果，和登录令牌的摘要一起存在 `account-snapshot.json`（账号插件的 `snapshot.rs`）。断网、超时或服务端出错时照它继续：登录还在，模型还能选，`AccountState.stale` 为 true，后台接着核对。
- 只有服务端明确不认令牌才退出登录。答 401、403 的请求与安全校验失败不拿旧结果顶上。
- 结果只对拿到它的令牌有效，换了登录者或公司、退出登录都作废。功能的远程开关按登录主体另存在 `plugins/availability.json`，能不能沿用的判断相同。

## 不做的事

- **强进程隔离/插件沙箱**：能力声明与授权只约束宿主扩展接口，不沙箱化插件自身的 Node 代码；安全前提与信任边界见 [发布与安装](plugins/publish.md#插件的权限)。
- **WASM 插件运行时 / Rust 动态库插件**：已评估并否决。若未来确需第三方原生插件直连宿主，另行设计 C ABI 边界，不使用 Rust ABI。
