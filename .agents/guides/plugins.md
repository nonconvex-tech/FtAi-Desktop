# 插件接入与验收

路径相对开源仓根目录。涉及宿主与插件时，先读[架构中的插件框架](../../docs/architecture.md)及[插件开发](../../docs/plugins/index.md)的相关章节。只处理当前改动涉及的步骤。

## 宿主装配

- `apps/rust-host/crates/framework` 借用 Cordis 的作用域、撤销时释放 effect、等待服务与依赖、有序事件和瀑布等概念，按需实现。Agent 行为扩展点查[宿主服务](../../docs/plugins/reference/host-services.md)。
- 在 `apps/rust-host/crates/host/src/lib.rs` 核对核心插件注册 `register_plugins`、配置 `composition` 和随应用分发的 TS 清单。每行包含插件两半。移除纯 TS 或无后端的插件时删掉清单行。若绑定 `core`，还要移除对应注册和配置，否则后台仍会运行。
- `packages/plugins/<id>/` 的包名为 `@ftai/plugin-<id>`。插件与模板的宿主侧在 `src/`，界面侧在 `src/client/`（若有）。公告、终端、远程控制等以核心插件为后端，TS 包只有界面。`packages/client/*` 也只有界面。
- 一方 TS 插件的宿主侧在一个进程内运行，用户装的插件在另一个（见[架构](../../docs/architecture.md#ts-插件进程)）。同一进程内的服务经 `inject` 协作，两边都要用的服务放在宿主。注册必须绑定作用域，TS 用 `ctx.effect()`、`ctx.on()` 等，Rust 用 `Context` 的 `effect`、`spawn`、`provide`、`hold`、`remote.call`、`remote.stream`，不自行持有撤销函数。

## remote 接口

- TS 服务继承 `TypertRemoteService`，从 `@ftai/plugin-sdk/host` 引入 `@Remote` 标记可调用方法。参数和返回值只用 JSON。边界类型放在 `src/types.ts`，由 `./types` 导出。构建时在 `tsc` 之后用 `ftai-plugin-remote` 生成 `lib/remote.*`。
- 宿主主动推送写成流式方法。会话相关方法直接收 `sessionId`。不得与命名空间服务成员（如 `remove`、`has`、`install`）撞名，否则界面侧无法挂载。详见 [remote](../../docs/plugins/remote.md) 与 [manifest](../../docs/plugins/reference/manifest.md)。
- Rust 核心插件用 `remote.call`、`remote.stream` 注册 `<命名空间>.<方法>`。预期失败返回带稳定错误码的 `RemoteError`。边界类型用 ts-rs 生成，开放控制端访问按[生成文件](workspace.md#生成文件)操作。
- TS 命名空间随宿主侧挂载，核心插件的命名空间由应用 `services/rust/plugin-remote.rust.ts` 提供。插件界面和渲染服务层只按类型引用 remote 契约，通过 `ctx.inject(['remote.<命名空间>'], …)` 等待就绪。运行时经 `ctx.remote` 调用。

## SDK 与依赖

- `packages/plugin-sdk/` 的 `./host` 转出 `@ftai/plugin-host-api`。其服务与扩展点类型由 Rust 宿主扩展点表生成，随 SDK 发布。SDK 还维护设计 token、界面 Vite 预设和两侧编译选项。各包与第三方插件统一继承对应的 `tsconfig.host.json` 或 `tsconfig.client.json`。
- `cordis`、`@ftai/plugin-sdk` 等需与插件进程共享的依赖写进 `devDependencies`，不打进产物，避免重复运行时导致作用域分裂。遵循 [manifest 说明](../../docs/plugins/reference/manifest.md)。
- 插件界面经 `@ftai/plugin-sdk/app` 访问应用能力，构建时请求 `@ftai/client-app`。需要新能力时，随使用方一起在 SDK `src/app.ts` 加契约，在应用 `public-api.ts` 实现。短小工具由插件自带。跨界面共用的纯逻辑放独立库，如 `@ftai/market-data`。
- `@ftai/plugin-sdk-internal` 仅供一方插件使用，包括身份与账号、更改应用状态的操作和内部服务。该包不发布，公开 SDK 不得依赖应用内部包或源码。文档和模板安装 SDK 与 host-api 时明确主版本，如 `@ftai/plugin-sdk@2`，不要依赖旧 `next` 标签。
- 双半插件模板在 SDK `template/`，由 `ftai-create-plugin` 生成，0.12 插件迁移用 `ftai-migrate-plugin`。SDK 变化需通过包含模板的 `pnpm build`，并同步更新 `docs/plugins/` 对应开发指南和 API 参考。

## 功能注册与生命周期

1. 插件激活时通过 `ctx.ftaiFeatures.register(definition)` 注册。插槽类型在 `packages/plugin-sdk/src/features.ts`，核心注册表 `packages/client/app/src/client/stores/react/features.ts` 直接引用。变更插槽按 SDK 契约处理，不为尚无使用方的能力预留字段。
2. 按需声明一级视图、导航、顶层模式、标题栏、右栏及标签、侧栏会话分组、Markdown 代码块、聊天标题栏、菜单与快捷键、设置页、导航栏底部按钮、全局浮层、横幅、外部驱动端和启动钩子。导航、`AppShell.tsx` 等只读注册表。
3. 聊天、已安排、能力中心等核心视图与插件视图统一由 `packages/client/app/src/client/components/react/layout/workspace-view.tsx` 描述主列组件、顶栏左侧和右栏用法。新核心视图在此登记，不在 `AppShell.tsx` 加分支。主列和顶栏组件不接收 props，从 store 取状态，用 `useShellNotice` 提示。
4. 每次 `apply` 内创建独立状态，用 `useSyncExternalStore` 或本地 React 状态，快照引用保持稳定。用 `ctx.effect` 和组件 effect 清理订阅、计时器与 remote。停用、卸载、热替换时撤销 UI，旧代结果不得写入新代。应用移除右栏标签时不调用 `dispose`，插件自行回收 xterm 等实例与全局监听。
5. 应用样式表扫描一方插件的 Tailwind 类。功能专属 token 与类放插件自身样式内。

### 标识与可见性

- 派生自功能 id 的导航、右栏作用域与标签 kind、菜单命令 key（也是快捷键 id）、设置页 tab 统一加 `feature:` 前缀。`preferences(featureId)` 自动添加 `feature:<id>:`。重复 id 拒绝后注册者并上报。
- Markdown 语言名会写进模型输出和历史会话，不加前缀。重名只跳过该语言并上报。一方插件埋点用 `@ftai/plugin-sdk-internal/app` 的 `track(featureId, name)`，事件名为 `<功能 id>.<name>`，不在核心登记专属事件。
- 导航可见性写在功能定义中（如 `view.internal`、入口的 `modes`），由导航统一处理。以本机会话为主的页面声明 `modes: ['work']`，只在「工作」模式里有入口。顶层模式（`mode`）在功能关着时不出现，不画关闭页，其余入口关着时照常。受远程开关控制的「FtAi 功能」在清单标 `gated`，先在服务端配置包名。不可用时宿主停掉整行，不在插件中重复判断内部身份。

## 设置与开关

「功能与插件」页按行打开详情，第一张卡片的开关当场生效。插件页在 `FeatureDefinition.settings` 声明，通常不占侧栏。能力中心「插件」详情中的「设置」进入同一页。

- **一方功能**使用 `resident` 常驻行。包内 `locale/en.json` 与 `locale/zh-CN.json` 的 `meta.title`、`meta.description` 提供名称和说明。关闭时应用仍展示入口、关闭状态页和设置。读取数据、后台任务、外部连接、模型工具只挂在启用期间的作用域上。核心插件经 `ftai_ext::switch` 跟随功能开关，承担工作的 TS 宿主侧随开关停用。CLI 和插件入口共用同一开关，不散落判断。主动助理例外，不设 `resident`：停用后入口、页面与设置一起消失，数据保留，在「功能与插件」页重新启用。
- **第三方插件**列于「已安装的插件」，开关同时控制两半，停用后设置页消失。浏览、安装、更新和卸载在能力中心「插件」Tab。非常驻行绑定的核心插件随整行启停。
- **常开功能**在清单标 `always_on`，功能定义用 `alwaysOn`。自选、问题反馈、终端、对话来源、应用更新和公告不可关闭，也不列入该页。
- **电脑操控**是侧栏唯一例外。在「集成」组的浏览器之后常驻，停用时页面提供启用开关。位置由核心侧栏表固定，不扩展 SDK 契约，不在「功能与插件」页列出。

## 删包与停启验收

新增或迁入一方功能插件时执行。仅宿主侧且不进「功能与插件」页的 `documents` 和 `market` 免删包验收。核心服务与共用库只按类型使用它们生成的 `/remote`、`/types`，不复制类型。依赖它们的功能插件（如 `watchlist`）仍须验收。

1. 在包含该功能的版本中，能关闭的功能按[走查指南](walkthrough.md)实测运行中停用、重新启用。
2. 只在**隔离的仓库副本**移除插件包、宿主清单行、绑定核心插件的注册与配置，以及 `packages/plugin-runtime` 的依赖和锁文件对应条目。
3. 在副本中依次运行 `pnpm install --frozen-lockfile`、`pnpm build`（含 typecheck）、`pnpm check:deps` 和 `cargo check --manifest-path apps/rust-host/Cargo.toml`。
4. 走查副本。应用应能正常启动，该功能的入口、页面、浮层和文案全部消失，其他功能不受影响。
