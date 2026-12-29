# FtAi Desktop 开源内核开发约定

适用于整个仓库。下文路径和命令以本仓根目录为准。所有改动须遵守[产品宪法](CONSTITUTION.md)。只读当前任务涉及的指南。公开文档从 [docs/README.md](docs/README.md) 进入。

## 远端与提 PR 规范

- 执行 `git push` 或创建 PR 前先用 `git remote -v` 核对目标。官方主仓是 GitHub `nonconvex-tech/FtAi-Desktop`，远端可能叫 `github` 或 `origin`。
- 整理好改动、排除敏感信息并取得用户明确确认后，才可向 GitHub 推送分支、用 `gh pr` 提 PR。未经确认不要推送草稿或未检查的分支。
- 其他非 GitHub 远端只在用户明确要求时推开发分支。不得向其 `main` 推送或在其上创建 MR。

## 仓库布局与验证

| 任务 | 应读内容与验证 |
|---|---|
| 定位目录、构建或修改 Rust | 查[工作区与验证](.agents/guides/workspace.md)的对应部分。Rust 改动运行 `pnpm fmt:rust` 和受影响 crate 或独立工作区的测试。**本地禁止全仓 `pnpm test:rust`**，全量交给 CI |
| 改宿主或插件 | 先读 [架构](docs/architecture.md) 和 [插件开发文档](docs/plugins/index.md)中相关章节。改装配、remote、SDK、开关或新增、迁入功能时，按[插件接入与验收](.agents/guides/plugins.md)核对 |
| 新增界面或改变视觉表现 | 按 [ui-craft](.agents/skills/ui-craft/SKILL.md) 查阅 [UI 规范](docs/ui-system.md)，构建、运行守卫并自检浅色和深色界面 |
| 改 FtAi 发给模型的文字 | 先看下方「模型可见文本」，再按[专项指南](.agents/guides/model-visible.md)验证 |
| 改浏览器、MCP App、文档预览或验证交互 | 按[走查指南](.agents/guides/walkthrough.md)选择专项 e2e、开发版或打包版走查 |

- `pnpm typecheck` 按编译器文件清单检查渲染进程、主进程与 preload、`packages/shared` 三个程序及进程边界。`pnpm build` 已包含类型检查。
- **先 `pnpm build`，再 `pnpm check:deps`**。跨包声明依赖构建产物。不得为通过检查放宽依赖规则或增加例外。确需改变边界时，先调整 `.dependency-cruiser.cjs` 并写明理由。
- `pnpm test` 运行根目录和构建范围内各包的单测。专项守卫与走查按下文执行。
- `packages/client/app/src/client/types/host/` 由 Rust 的 ts-rs 生成，不手改。改 Rust 边界类型或控制端开放清单后，按[生成文件](.agents/guides/workspace.md#生成文件)更新并核对差异。

## 进程边界与通信

### 主进程职责

- `apps/electron/` 的主进程和 preload 负责系统能力，包括窗口、托盘、菜单、更新、内置浏览器、Chrome 扩展宿主、MCP App 沙箱、自定义协议与页面入口、打开方式、日志、通知、偏好、对话框、剪贴板和连接宿主。
- 终端、Git、文件读写、数据源、反馈与报告、登录、模型目录等业务归 Rust 宿主。新能力写成插件，同一能力只保留一个实现。唯一例外是生命线页的免登录反馈（`main/lifeline/feedback.ts`）：宿主起不来、登录不了时也要能用。主进程不引用宿主或插件代码。只有 `MAIN_SYSTEM_PROCESS_IO` 允许的模块可起子进程或开网络连接。
- `apps/electron/` 与 `packages/client/app/src/client/` 互不 import。共用契约与纯逻辑放 `packages/shared/`（`@shared`），禁止依赖 Electron、React/ReactDOM、Zustand、`node:*` 或 `import.meta.env`。需要渲染侧模型时只定义主进程读取字段的结构类型。

### IPC 与宿主协议

- 只有凭据、调用方校验、窗口与系统 API 等需要主进程可信能力时才开具名 IPC 域。通道只在 `packages/shared/ipc/<域>.ts` 用 `defineInvoke`、`defineEvent`、`defineEventFamily` 声明一次，新增域在同目录 `index.ts` 登记。preload 只放行已登记通道。载荷类型在契约文件中定义，两端不写镜像类型。契约文件只用类型导入和 `define*` 调用。
- 主进程只用 `apps/electron/main/ipc/handle.ts` 的 `handle` 注册、`emit` 推送事件。handler 返回业务数据，预期失败抛 `IpcError`，按错误码返回且不记日志。禁止直接用 `ipcMain.handle` 或 `webContents.send` 传字符串通道。
- 渲染侧仅 `packages/client/app/src/client/lib/ipc.ts` 能访问 `window.electronAPI`，统一用其 `call`、`callResult`、`subscribe`。禁止字符串通道和接收通道名的通用包装。
- 每个数据目录同一时刻只有一个 Rust 宿主。桌面主进程以 `--managed` 直接起它，宿主跟着应用启动、退出。没有桌面端时由 `ftai` CLI 起成后台服务，桌面安装包里的 `ftai` 只打开应用。主进程只监督宿主、显示生命线页，不转发业务请求。宿主自行处理安装信息、环境、日志与 Sentry。macOS 的凭据由主进程加密保存，宿主经 Broker 读写。主进程仅在 `--user-data-dir` 隔离时传 userData。实现位置见[宿主连接](.agents/guides/workspace.md#宿主连接)。
- 渲染进程由服务层直连宿主协议（令牌鉴权的 WebSocket JSON 帧）。仅 `services/rust/rust-client.ts` 持有连接，经 `hostIpc.rustEndpoint` 取地址。

## 渲染进程分层

渲染进程根目录为 `packages/client/app/src/client/`（`@/`）。依赖只能从上层指向下层，类型导入也受限。类型定义在使用它的最低层，仅类型引用写 `import type` 或 `import { type X }`。

| 从上到下 | 约束 |
|---|---|
| 视图 `components`、`dev`、`main-react.tsx` | React 组件放 `components/react/`，只经服务契约与正式入口使用服务，不引用实现目录 |
| 组合 `composables` | React hook 放 `composables/react/` |
| 状态 `stores` | 状态与编排放 `stores/react/`。下层 store 暴露订阅，由 `stores/react/application.ts` 或更上层接线。禁止环依赖，也不以动态 `import()`、service 中转或全局单例绕过 |
| 服务 `services` | 唯一业务 IO 层。`desktop/` 对接主进程，`rust/` 将宿主返回与会话事件转换成 `@/types` 领域模型和现有流式事件。store 和组件不感知宿主协议。服务不读写 store |
| 基础 `lib`、`types`、`i18n`、`prompts`、`@shared` | `lib` 中仅 logger、sentry、platform 有基础设施 IO 例外 |

只有服务层能在运行时引用 IPC 契约对象（`@shared/ipc/<域>`）和宿主连接。其他层通过 service 调用，只引用契约类型。渲染进程不直接发 HTTP，出网或使用登录身份的请求由宿主插件发出。服务按接口与实现组织，内部直接引用具体模块，对外经 `services/index.ts` 选用实现。函数按业务语义命名，事件用 `onXxx(handler)`，不透传通道名或契约对象。

## Rust 宿主与插件

- 核心能力放 `apps/rust-host/plugins/<id>`，静态编入宿主，支持运行时启停。其他能力放 `packages/plugins/<id>`。TS 宿主代码在 `src/`，同进程且无隔离，不依赖 React/ReactDOM、Zustand、Electron 或界面代码。
- 插件间不 import 运行时代码，经宿主服务与 `inject` 协作。仅可类型引用对方公开的服务、事件和 remote 声明。插件内用相对路径。界面只引用本包宿主侧的类型，等 `ctx.inject(['remote.<命名空间>'], …)` 就绪后经 `ctx.remote` 调用。
- 注册绑定插件上下文，停用、卸载或热替换时自动撤销，不自行保管撤销函数。Rust remote 默认不向远程控制端开放，显式开放须同步清单。
- 新增模型可见输入必须配套可重建输入的会话事件。插件自定义事件标 `ignorable: true`，保证卸载后会话仍能打开。保留 0.12 会话（含团队会话）原地读取能力。修改写入格式前确认折叠、投影、界面都能读取，再更新 `session-shapes.json`。兼容范围见[会话与夹具](.agents/guides/workspace.md#会话与夹具)。

## 功能插件

- 可整体开关、用户可感知的功能做成一方插件。激活时用 `ctx.ftaiFeatures.register(definition)` 声明挂载点，撤销时界面即时移除。核心导航和 `AppShell.tsx` 只读注册表，不引用插件。插槽是 SDK 契约，按实际需求增加。
- 界面通过 `@ftai/plugin-sdk/app` 使用公开能力，不直接引用应用源码，类型也不行。全进程共用 `@ftai/client-react`。公开 SDK 只依赖公开包，第三方插件禁止依赖 `@ftai/plugin-sdk-internal`。插件可见变化须同步指南和 API 参考，构建模板必须通过。
- 持久状态按功能和每次 `apply` 隔离，不共用应用 store。快照引用稳定，旧代异步结果不得写入新代。插件自行释放订阅、计时器、remote 和右栏资源。
- `resident` 一方功能关闭后保留入口、页面与设置，停止读取外部数据、后台工作、外部连接和模型工具。`always_on` 不可关闭。`gated` 不可用时宿主停掉整行，插件不重复判断身份。第三方插件开关控制两半。
- 新增或迁入功能插件必须在**仓库副本**做[删包与停启验收](.agents/guides/plugins.md#删包与停启验收)。仅宿主侧的 `documents`、`market` 免删包验收，其依赖方仍须验收。

## UI 风格规范

- 应用和一方插件的界面与 CSS 分为壳层导航、配置内容、密集工作区终端三个视觉域。沿用对应的 Golden Examples 和组合原语，禁止跨域混用。
- 多处共用的 token 在 `packages/client/app/src/client/styles/index.css` 的浅色与 `.dark` 中成对维护，只有一处用的取值写在对应的样式规则里，组件不散落 `dark:` 类。整窗样板在 `apps/design-system`。交付前必须真实核验浅色和深色两套界面。

### 设置页约束

- `components/react/settings/` 的子页用 `SettingsPage`、`SettingsGroup`、`SettingsRow` 组合。卡片用 `SurfaceCard`，行首另有布局的行用 `RowFrame`，禁止手写页头、卡片、裸 `<section>` 外壳、列宽、行内边距、逐行分隔线或等价字面量。新几何档位、控件、卡片或分组先补公共组件。
- 右侧控件限规范中的六种形态。同一卡片内各行操作完全同构时才可用纯图标按钮，必须配 tooltip、`aria-label` 并始终保留布局位置。
- 核心页在 `components/react/settings/settings-pages.tsx` 登记，共用 `stores/react/settings-pages.ts` 判断可用性。具名内容用 ReactNode props，默认内容用 children。shell 的 `settingsDetail` 控制详情，切换或重复打开时清理。插件页用 `FeatureDefinition.settings`，仅电脑操控单列侧栏，详见[设置与开关](.agents/guides/plugins.md#设置与开关)。

## 国际化要求

- 只支持 `zh-CN`、`en-US` 和跟随系统。所有可见文案（包括提示、通知、空状态、错误、`title`、`aria-label`、`sr-only`）同步维护中英两份。用语义稳定的 Intlify 键，不以原文作键或靠 fallback 掩盖缺译。
- 核心文案在 `packages/client/app/src/client/i18n/messages/` 的 `zh-CN.ts` 和 `en-US.ts`，用 `useCoreMessages()`。插件文案在 `packages/plugins/<id>/src/client/i18n/` 的同名文件。激活时由同目录 `index.ts` 用 `ctx.ftaiFeatures.createMessageScope` 建私有作用域，只用其 `t` 和相对键。通用文案也自带，不跨作用域读取。用 `useMessages(scope)` 订阅。
- 日期、时间、数量、复数和插值用国际化格式能力（含作用域的 `n`、`d`），不拼接特定语言的单位与语序。普通字符 `@`、`{`、`}`、`|` 分别写成 `{'@'}`、`{'{'}`、`{'}'}`、`{'|'}`。改完文案运行 `pnpm vitest run tests/i18n-messages.test.ts`。
- 插件名称与说明只写在包的 `locale/*.json`。插件宿主侧通过 SDK 给界面展示的 `LocalizedText` 按契约内联写中英双份。宿主插件或主进程新增错误、状态优先返回稳定错误码、枚举和参数，由界面翻译，禁止新增直接展示的单语后端文案。
- 改国际化资源、语言选择逻辑或内置提示词后，检查双语一致性，运行 `pnpm build`，验证切换语言无需重启且 `document.documentElement.lang` 同步更新。

## 模型可见文本

- 覆盖 FtAi 的系统与内部提示词、运行环境、工具描述和参数、插件与 MCP 注入、随宿主分发的 Skill、工具结果和报错中给模型的说明。
- 规则只由负责它的组件说明。只提当前可见的工具、参数和取值，按权限、路由、平台选择一致的说法。先给首选路径，再说明何时使用备选。工具名、描述与参数 schema 合计不超过 **4000 字符**。
- 新工具默认按需加载。要让工具常驻、提高工具的调用率，或改写、卸载已发出的工具定义和系统提示词，先读专项指南的[上下文装配](.agents/guides/model-visible.md#上下文装配)。
- 宿主与插件注入的系统提示词、运行环境、工具说明、内部提示词只写英文。回复语言由宿主 `REPLY_LANGUAGE` 决定。界面作为用户消息发出的完整提示词在对应 `prompts/` 中维护中英双份。`/init` 按当前语言生成同语言 `AGENTS.md`，保留命令、路径、标识符和专名。
- 新增或修改时跑受影响 crate 或包的测试，手动运行 `model_visible` 守卫（CI 跳过）。涉及 TS 插件、MCP 服务器、Skill、工具结果或改变模型行为时，另做走查并核对实际会话。

## 单元测试

只测输入输出契约，如纯函数、解析与编解码、序列化、状态机、稳定错误码、枚举和安全判定。断言结构化结果，不比对说明原文。安全判定抽不成纯函数时靠走查。界面、跨进程和全链路验收也用走查。

**先识别守卫。** 架构约束、文案、UI 风格、内部 SDK 依赖者、模型可见文本、生成文件、控制端开放清单和会话写法的[守卫](.agents/guides/workspace.md#守卫)必须保留。失败时改代码，规则表按各自文件的办法维护，不为通过检查放宽规则。

以下普通用例不写。已有用例失败时，确认属于下列情形且不属于守卫后直接删除，不修该用例，也不为它改产品代码。

- 读取源码、样式或配置文本断言，或手写 Electron、浏览器、DOM、Node 模块、系统接口的替身并依赖其实现或调用细节。
- 锁定文案、提示词、报错原文、CSS 类、DOM 层级、像素尺寸、条目或键的精确数量、内部调用次数与顺序、私有状态或快照。
- 依赖 sleep、固定等待、墙钟阈值、轮询超时、固定次数的微任务，或依赖本机 Git、PATH、环境变量、平台、文件权限、真实网络、系统字体。
- 启动整个宿主、应用、多个进程或真实子进程来断言局部细节。一次性迁移、与旧版逐条对照、重复断言、测替身自身、常量互比或只测不抛错也不写。

## e2e 与走查

- 不扩充 `tests/e2e/`。改到内置浏览器、MCP App、文档预览、Office 或工具结果图片时，手动运行[对应专项用例](.agents/guides/walkthrough.md#专项用例)。完整验收靠走查。
- 开发走查按[隔离与启动步骤](.agents/guides/walkthrough.md#启动前隔离)执行。一个工作树只起一个开发版。隔离 `FTAI_HOST_HOME`、`FTAI_HOME`、`--user-data-dir`，只在本机开动态调试端口，每次核对实例归属，只连、只结束自己的实例。
- 普通只读走查在启动前禁用远控并保留已有禁用项。测远控或导入时先看指南中的例外。Agent 不替用户登录，不操作会修改真实账号或服务端数据的保存、提交、发送。脚本、截图、日志放仓库外，不提交。
- [Agent 用例](tests/agent-cases/README.md)在独立测试机上按普通用户方式操作打包版，不使用调试工具。

## 产品约束

自行决定且影响用户可见结果的上限、默认值、过滤条件、平台范围等，必须写进需求文档，交付时单独列给用户。迁移已有逻辑同样适用。仅出现在代码、测试或验收记录中不算已确认。

## 中文注释要求

新增或修改核心业务逻辑、复杂分支、异步并发、生命周期、跨平台兼容及非直观算法时，用简洁的中文注释说明代码本身难以表达的意图、关键约束和特殊处理原因。安全边界仍须明确注释。同步修正相关的缺失或过期注释，不逐行复述。标识符、命令、路径、协议名和行业术语可保留原文。
