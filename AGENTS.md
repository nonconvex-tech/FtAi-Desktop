# 项目级开发指令

本文件是 FtAi Desktop 的开发约定，适用于整个仓库。

## 仓库布局与验证

- 宿主是自研的 Rust 宿主（`apps/rust-host`，0.13 起取代 0.12 的 dsh 宿主），渲染进程是 React（0.14 起）。公开文档入口是 `docs/README.md`；改宿主或插件之前先读 `docs/architecture.md` 与 `docs/plugins/`。
- 目录职责：

  | 目录 | 内容 |
  |---|---|
  | `apps/electron/` | 主进程与 preload，只做系统能力（见「主进程职责」）。不是 workspace 包，由根目录脚本打包 |
  | `apps/rust-host/` | Rust 宿主 `ftai-rust-host`，自成一个 Cargo 工作区。`crates/` 是宿主本身：插件框架 `framework`、扩展点表 `ext`、宿主协议 `remote`、Agent 核心 `agent`、会话存储 `session`、模型调用 `llm`、TS 插件进程 `plugin-host`，入口与组合清单在 `host`，命令行工具 `ftai` 在 `cli`（把宿主装到没有桌面端的机器上，连用户的后台服务跑一次性任务 `ftai run`、给外部应用起只装某个 profile 插件的进程 `ftai app`；桌面安装包里也放在宿主旁边，使用说明见 `docs/linux.md`）；`plugins/` 是核心插件（Rust，静态编进宿主）；`builtin/` 是随宿主分发的内置 Skill 与能力包。改动后运行 `pnpm fmt:rust`，并按改动范围跑对应 crate 的 `cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate>`（禁止本地执行全仓 `pnpm test:rust`）；格式由 `.githooks/pre-commit` 检查，CI 跑格式检查与全量测试 |
  | `apps/browser-host/` | macOS 的 Chrome 原生消息宿主 `ftai-browser-host`（Rust），自成一个 Cargo 工作区。改动后运行 `pnpm fmt:rust` 与 `cargo test --manifest-path apps/browser-host/Cargo.toml`；格式由 `.githooks/pre-commit` 检查，CI 跑格式检查与测试 |
  | `apps/browser-extension/` | Chrome 扩展 `@ftai/browser-extension`：经原生消息连 `ftai-browser-host`，让模型操作 Chrome 里本对话的标签页。两档扩展 ID 写在 `channels.json`，宿主与主进程编译时都读它；`pnpm build:browser-extension` 构建到 `dist/<档位>`，版本号单独管理，见其中的 `README.md` |
  | `packages/plugin-runtime/` | TS 插件进程的运行时 `@ftai/plugin-runtime`：Rust 宿主以 Electron 的 Node 模式起它，加载 TS 插件的宿主一半。随应用分发的一方 TS 插件与应用的两行都是它的依赖 |
  | `packages/client/app/` | React 渲染进程 `@ftai/client-app`：界面一半 `src/client/` 就是整个渲染进程，别名 `@/` |
  | `packages/client/react/` | 全进程唯一的 React/ReactDOM 18.3.1 运行时 `@ftai/client-react`，提供 React、JSX 与 ReactDOM 五个模块；插件不得自带第二份运行时 |
  | `packages/client/shell/` | 页面的启动壳 `@ftai/client-shell`：主进程的入口页只引用它；按 Rust 宿主给的启动图加载界面插件、在根上下文里激活，把 `#root` 交给渲染器（`uiRenderer`），开发时按依赖热替换 |
  | `packages/plugins/<id>/` | 一方 TS 插件 `@ftai/plugin-<id>`，目录名即插件 id。宿主一半是核心插件的（如公告、终端、远程控制），这里只有界面一半 |
  | `packages/plugin-sdk/` | 插件 SDK `@ftai/plugin-sdk`：插件后端的接口（`./host`，转出 `@ftai/plugin-host-api`）、插槽类型（`src/features.ts`）、应用公开给插件的React 组件与接口（`src/app.ts`，实现在 client-app 的 `public-api.ts`）、设计 token 清单、两半的编译选项（`tsconfig.host.json`、`tsconfig.client.json`）、界面一半的 Vite 构建预设、remote 产物生成命令 `ftai-plugin-remote`、0.12 插件的迁移命令 `ftai-migrate-plugin`、双半插件模板 `template/` 与生成命令 `ftai-create-plugin` |
  | `packages/plugin-host-api/` | 插件后端的接口 `@ftai/plugin-host-api`：服务与扩展点的类型由 Rust 宿主的扩展点表生成，随 SDK 发布 |
  | `packages/plugin-sdk-internal/` | 应用给一方插件的内部接口 `@ftai/plugin-sdk-internal`（用户身份与账号、会改变应用状态的操作、扩展点表里标为内部的服务）。不发布，不属于插件契约 |
  | `packages/design-system/` | 设计系统 `@ftai/design-system`：UI 规范的唯一真源，token（`src/tokens.css`）、Tailwind v4 预设（`src/theme.css`，由 `strict.css` 与 `extend.css` 组成）、内置交互的基础组件与 `cn()`（`src/index.ts`）以及跨组件的通用规则（README）。应用的样式表引入它的 token 与 `extend.css`，应用与插件 SDK 的组件就是它的组件 |
  | `apps/design-system/` | 设计系统的 Storybook 与展板：基础规范页、组件示例与交互模式，经 `link:` 引用 `packages/design-system`。独立 pnpm workspace（自带 lockfile），不进主仓的 workspace、锁文件与 CI；组件新增依赖时，`packages/design-system` 的 `peerDependencies` 与这里的 `dependencies` 各写一次 |
  | `packages/market-data/` | 行情的浏览器端纯库 `@ftai/market-data`，应用的行情卡片与自选插件共用 |
  | `packages/shared/` | 主进程、渲染进程与浏览器扩展共用的契约与纯逻辑，别名 `@shared/`。不是 workspace 包 |
  | `apps/computer-use/` | macOS 的电脑操控小程序 `FtAi Computer Use.app`（Rust）：持有辅助功能与屏幕录制权限，经本用户临时目录下的 Unix socket（按行 JSON-RPC）被调用。自成一个 Cargo 工作区，含协议 `cu-protocol`、小程序 `cu-helper`（产物 `ftai-computer-use`，开发版 feature `dev-peer`）与自测客户端 `cu-cli`；开发版用 `pnpm dev:computer-use` 编译、签名并装到 `~/Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app`。打包时由 `scripts/package/prepare-binaries.mjs` 编 release 版、组装成 `binaries/FtAi Computer Use.app` 随安装包分发。改动后运行 `pnpm fmt:rust`，并在该目录里带与不带 `--all-features` 各跑一遍 `cargo test --workspace`（分别覆盖开发版与正式构建，只跑前一遍会漏掉正式构建的测试；不要用全仓 `pnpm test:rust`）；格式由 `.githooks/pre-commit` 检查，CI 跑格式检查与这两遍测试 |

- `packages/plugins/*` 与插件模板是带两半的包：宿主一半在 `src/`，界面一半（若有）在 `src/client/`；`packages/client/*` 只有界面。各包的 tsconfig 继承 SDK 里的两份编译选项，与第三方插件同一套。
- ACN 团队服务 0.14.11 起改由插件市场的官方插件提供，源码已移出本仓库；0.12 写下的团队会话仍要能打开（`apps/rust-host/crates/agent/tests/turn.rs` 的团队会话用例与它的夹具）。
- 验证：
  - `pnpm typecheck`：三个程序均用 TypeScript `tsc --noEmit --listFiles`，再按真实文件清单检查进程边界（见「进程边界与通信」）。
  - `pnpm check:deps`（dependency-cruiser，配置 `.dependency-cruiser.cjs`）：要在 `pnpm build` 之后跑。一方插件的边界类型（`@ftai/plugin-*/types`）按 `tsconfig.json` 的 paths 解析到源码，其余跨包的仅类型引用（如 remote 契约）解析到对方构建出的声明文件，全新检出里没有时会误报。
  - `pnpm build`：类型检查之后，构建插件运行时的依赖闭包（随应用分发的一方 TS 插件与应用的两行）、启动壳与插件模板，宿主一半的类型在各包的 `tsc` 里检查。
  - `pnpm test`：先跑根目录 `tests/` 的单测，再对 `pnpm build` 构建的那些包跑各自的 `test` 脚本（如一方插件的 `tests/`）。两者经 `scripts/build/run-app-packages.mjs` 选同一组包，不加载、不构建的包不测。
  - Rust 测试与格式（`pnpm fmt:rust`）：**禁止在本地执行全仓 `pnpm test:rust`**（会串行跑完所有 Cargo 工作区与重型集成测试，耗时极长，全量测试交给 CI）；本地改动后只运行 `pnpm fmt:rust` 与受影响 crate/工作区的精准测试（如 `cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate>`、`cargo test --manifest-path apps/browser-host/Cargo.toml`，或 `apps/computer-use` 下带与不带 `--all-features` 的 `cargo test --workspace`）。要 Rust 工具链（rustup，版本由各工作区的 `rust-toolchain.toml` 固定；Windows 上另需 Visual Studio 生成工具的 C++ 工作负载；Linux 上要装 lld，`.cargo/config.toml` 让 Linux 目标用它链接）。
  - CI（`.github/workflows/ci.yml`）在 macOS 上运行 `pnpm build`（含类型检查）、`pnpm check:deps` 与 `pnpm test`，Rust 宿主的格式检查与全量测试，以及 `apps/browser-host`、`apps/computer-use` 的格式检查与测试；e2e 不在 CI 里。
  - 单测怎么写、哪些不写，见「单元测试」。
- 渲染进程用的宿主边界类型由 Rust 用 ts-rs 生成，在 `packages/client/app/src/client/types/host/`，不手改：改了 Rust 一侧的类型后运行 `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate> --test typescript`（文件头写明是哪个 crate）。
- 开发用 `pnpm dev:electron`：
  - 应用（`packages/client/app`）以开发模式持续构建，界面改动由启动壳就地换上（替换应用时引用它的插件界面一并换代），页面不刷新；插件的界面一半在插件目录里 `vite build --watch` 后同样就地换上。
  - Rust 宿主、TS 插件与启动壳只在启动时构建一次，改动后重跑本命令。宿主是后台服务，应用退出后还留在后台：本命令每次启动先停掉这个数据目录上的宿主（有对话在跑时等它跑完，最多 60 秒），构建完再拉起新的。

## 单元测试

- 单测只守输入与输出的契约：纯函数、解析与编解码、序列化格式、状态机、稳定错误码与状态枚举、安全判定函数。界面、跨进程与整条链路的验收靠走查（见「e2e 与走查」），不拿单测补。
- 下面这些用例不写。已有的这类用例变红时直接删，不修用例，也不为它改产品代码：
  - 读源码、样式或配置文件的文本做断言；
  - 手写 Electron、浏览器、DOM 平台接口、Node 模块或系统接口的替身：被测代码一用到替身没实现的接口就红，或者主要断言对替身调了什么、传了什么；
  - 锁实现细节：界面文案、提示词与报错的原文，CSS 类名、DOM 层级、像素与尺寸，条目或键的精确数量，内部调用的次数与顺序，私有状态，快照；
  - 依赖时序：真实 sleep、固定毫秒的等待、墙钟阈值、轮询加超时、推进固定次数的微任务后断言；
  - 依赖运行环境：本机 git 的版本与配置、PATH、环境变量、平台、文件权限、真实网络、系统字体；
  - 起整个宿主或应用、多个进程或真实子进程，经长链路断言某个细节；
  - 一次性的迁移，或与旧版逐条对照；
  - 同义反复：测替身自己的返回值、常量等于常量、只测不抛错；
  - 与已有用例断言同一件事。
- 断言用稳定错误码、状态枚举与结构化结果，不比对说明文字。安全边界直接测判定函数；判定抽不成纯函数时不写单测，靠走查验证。
- 守卫是例外：它们照常保留，红了改代码。各自的规则表只按文件里写明的办法增删，不为通过检查放宽。守卫有这些：
  - 文案：`tests/i18n-messages.test.ts`、`tests/react-plugin-messages.test.ts`；
  - UI 风格：`tests/ui-style-guard.test.ts`；
  - 内部 SDK 的依赖者：`tests/plugin-sdk-internal.test.ts`；
  - 模型可见文本：`apps/rust-host/crates/host/tests/model_visible.rs`（属于集成测试，暂时标了 `#[ignore]`，CI 不跑）；
  - 生成文件与清单的一致性：ts-rs 的 `typescript.rs`，远程控制开放清单 `controller_methods.rs`；
  - 会话写法的范围：对照 `crates/agent/tests/fixtures/session-shapes.json` 的核对。

## e2e 与走查

- 脚本化 e2e 只覆盖局部，用 Playwright，配置在 `tests/e2e/`。整个应用的验收靠走查，不再扩充 `tests/e2e/`。
  - `pnpm test:e2e:browser`：内置浏览器（webview）的用例，先构建主进程再跑，改到内置浏览器时手动跑；`FTAI_BROWSER_E2E_OUTPUT_DIR` 指定截图与报告的输出目录。
  - `pnpm test:e2e:mcp-apps`：MCP App 沙箱的用例，改到 MCP App 时手动跑。
  - `document-preview.playwright.config.ts`（文档预览、Office 与工具结果图片，要本机装 Chrome 或 Edge）没有接入脚本，改到这些时用 `npx playwright test -c tests/e2e/document-preview.playwright.config.ts` 手动跑。
- 开发中验证自己的改动用走查：带调试端口启动开发版，再用 Playwright 连上去操作、截图、读状态。会话常常并行，每个实例用自己的工作树、走查目录和端口，只连、只结束自己的实例。
  - 在工作树根目录后台启动，输出写进走查目录的日志文件。三个数据目录都显式给到走查目录里：不给时 `FTAI_HOST_HOME` 与 userData 落到开发版的默认目录（`~/.ftai/harness-dev` 与「FtAi Desktop Dev」），会读写开发者自己的开发数据；`FTAI_HOME` 落到 `~/.ftai`，那里的数据源、Skill 与插件包缓存是正式版也在用的。开发版的凭据存在 `FTAI_HOST_HOME` 下的文件里，不碰钥匙串。

    ```bash
    mkdir -p <走查目录>
    rm -f <走查目录>/userData/DevToolsActivePort
    FTAI_HOST_HOME=<走查目录>/host FTAI_HOME=<走查目录>/ftai pnpm dev:electron --user-data-dir=<走查目录>/userData --remote-debugging-port=0 > <走查目录>/dev.log 2>&1
    ```

  - 一个工作树只起一个开发版：再起一个会覆盖运行中的 `binaries/ftai-rust-host`，新实例的宿主一启动就被 SIGKILL。
  - 端口给 0，系统选空闲端口并写进 `userData/DevToolsActivePort` 的第一行。实例退出后这个文件还留着，所以启动前先删。不写固定端口：端口被占时实例只报 `bind() failed: Address already in use`，照常启动但没有调试端口，脚本会连到占着端口的别人的窗口。
  - 每次连接前核对，两项都对才连。Electron 重启后端口会变，要重读。

    ```bash
    grep 'Address already in use' <走查目录>/dev.log  # 应无输出
    port=$(head -1 <走查目录>/userData/DevToolsActivePort)
    ps -ww -o command= -p "$(lsof -nP -iTCP:$port -sTCP:LISTEN -t)" | grep -F -- '--user-data-dir=<走查目录>/userData'  # 应有输出
    ```

  - 等 `http://127.0.0.1:<端口>/json/list` 出现 `ftai-app://` 页面后，用 `@playwright/test` 的 `chromium.connectOverCDP('http://127.0.0.1:<端口>')` 连接。优先按真实 DOM、角色和可访问名称操作，收集 `pageerror` 与 console error。必要的内部状态探针临时写在仓库外脚本，绑定当前应用实例并在走查后撤销，不作为产品 API，不把凭据或完整应用状态输出到日志。
  - 只读走查（不测远程控制）在启动前关掉远程控制，否则同账号时后起的实例会抢走手机连接（包括用户正式版的），已发版的客户端还会与它反复互顶。`disabled.json` 已存在时把这一项并进去，不覆盖其他行；测导入时不写，这个文件已存在时宿主不再采纳 0.12 的开关。

    ```bash
    mkdir -p <走查目录>/host/plugins
    echo '["@ftai/plugin-remote-control"]' > <走查目录>/host/plugins/disabled.json
    ```

  - 登录态存在 `FTAI_HOST_HOME` 里，全新目录会停在登录页。Agent 不替用户登录：请用户在走查目录里登录一次，之后重复使用；重走查时只删要重置的数据，登录态留着。
  - 宿主是后台服务，应用退出后还留在后台；宿主侧（Rust、TS 插件的宿主一半、插件运行时）改动后重跑 `pnpm dev:electron`，它先停掉这个数据目录上的宿主，构建完拉起新的（`binaries/` 里的可执行文件一换，还用着旧文件的宿主也会自己退出）。走查结束只结束自己的实例：`pkill -f 'user-data-dir=<走查目录>/userData'` 结束应用，再 `FTAI_HOST_HOME=<走查目录>/host binaries/ftai-rust-host --stop` 停掉这个数据目录的宿主（打包版起的也能停；有对话在跑时先等它跑完，最多 60 秒；宿主不响应时约 10 秒后强行结束它），插件进程、MCP 服务器与终端随之退出；要重启就再按上面启动。不按端口或进程名匹配，否则会带上别的会话的实例和用户装的正式版。
  - macOS 上应用与宿主的日志都在 `~/Library/Logs/FtAi Desktop/<日期>.log`，宿主的行带 `(host)`。并行的实例写同一个文件，行上分不出实例；自己实例的启动输出看走查目录的 `dev.log`。
  - 测导入：开发版默认不启用导入器，启动时加 `FTAI_IMPORTER=1`，并把 `FTAI_HOME` 指向旧数据样本的副本，不要指向真实的 `~/.ftai`。只核对导入结果、不看界面时，用无界面的跑批 `cargo run --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-importer --example run_sample -- <样本目录> <FTAI_HOST_HOME>`（`FTAI_HOST_HOME` 给一个临时目录）。
  - 打包版：`pnpm package:dir` 后直接启动包里的可执行文件，参数、连接前的核对与结束方式都与开发版相同。打包版默认启用导入器，`FTAI_HOME` 同样指向走查目录；加 `FTAI_DEV_FILE_CREDENTIALS=1` 沿用走查目录里的文件凭据，否则读写系统钥匙串，授权弹框要用户处理。

    ```bash
    FTAI_HOST_HOME=<走查目录>/host FTAI_HOME=<走查目录>/ftai FTAI_DEV_FILE_CREDENTIALS=1 "dist-package/mac-arm64/FtAi Desktop.app/Contents/MacOS/FtAi Desktop" --user-data-dir=<走查目录>/userData --remote-debugging-port=0 > <走查目录>/dev.log 2>&1
    ```

  - Windows 打包版是 `dist-package\win-unpacked\FtAi Desktop.exe`，同样设 `FTAI_HOST_HOME`、`FTAI_HOME` 与 `--user-data-dir`。上面的 `lsof`、`pkill` 是 macOS 的命令，Windows 上用对应的命令按同样的办法核对和结束，宿主同样用 `--stop` 停（`binaries\ftai-rust-host.exe` 或包里 `resources\binaries\` 下的）。交给别人在 VM 上验证时：
    - 先在全新 clone 上跑通 `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm build`、`pnpm test`（VM 上要先装 rustup 与 MSVC 生成工具）；
    - 清单里写出完整的启动命令；
    - 只列跨平台相关的项。
- 走查的约束：
  - 不点会改账号或服务端数据的保存、提交、发送，因为开发版连的是真实服务端与真实账号。要验证写入路径，先在宿主插件里临时短路请求，走查后复原。`maxlength` 会让 Playwright 的 `fill` 截断输入，绕过本地校验。
  - 发对话优先用 FTAI 的 DeepSeek V4 Flash（或当前环境可用的轻量模型）。结果里写明用的模型。
  - 对话区底部被输入框挡住的元素，`click()` 会把 `overflow: hidden` 的 `.chat-frame` 滚开，之后整页错位。这类元素用 `dispatchEvent('click')`；看到错位，先查 `.chat-frame` 的 `scrollTop`。
  - 调试端口没有鉴权，能拿到主窗口的全部能力，只在本机走查时开。
  - 走查脚本、截图与日志放在仓库外的临时目录，不提交。
- `tests/agent-cases/` 是另一种走查：在独立的测试机上由 Agent 以普通用户身份按 case 使用打包版，不用调试工具，环境与 case 格式见其中的 `README.md`。

## UI 风格规范

- UI 规范以设计系统为唯一真源：token、Tailwind 预设、基础组件与跨组件的通用规则在 `packages/design-system`（先读它的 README），基础规范与组件用法看 Storybook（`apps/design-system`，独立安装）。改动 `packages/client/app/src/client/components` 或一方插件界面前按它们写；按钮、转圈、骨架、空状态、标签页、分段控件与复选框用设计系统的组件，不另写一份。
- token 的取值只在 `packages/design-system/src/tokens.css` 改；应用 `packages/client/app/src/client/styles/index.css` 引入它，只放旧名别名与组件级 token，不重写设计系统的取值。插件 SDK 公开的 token 名（`packages/plugin-sdk/src/tokens.ts`）不能改名或删除，`tests/plugin-design-tokens.test.ts` 核对。
- 静态红线由 `tests/ui-style-guard.test.ts` 守卫。

## 设置页约束

- 新增或改动 `packages/client/app/src/client/components/react/settings/` 下的任何页面前，必须遵循既有设置页组件与 token 约定。
- 设置子页面必须由 `SettingsPage` + `SettingsGroup` + `SettingsRow` 组合而成。禁止在该目录下手写页面主标题（`h2.text-2xl`）、卡片外壳（`rounded-surface border … bg-card`）、列宽（`max-w-4xl`）、行内 padding（`items-center px-4 py-3`）和逐行分隔线（`border-t border-border/60`），也禁止用裸 `<section>` 自造页面外壳。
- 设置页的几何与配色一律消费 `packages/client/app/src/client/styles/index.css` 中的 `--settings-*` token 与 `.settings-*` 公共类，不在组件内写等价字面量；需要新的几何档位时先加 token。
- 行右侧控件只允许规范列出的六种形态。只有图标的行内按钮仅在「同一卡片内所有行的操作完全同构」时可用，且必须配 tooltip、`aria-label` 并始终保留布局位置。
- 需要新的控件类型、新的卡片形态或新的分组层级时，先补对应 token/组件，再改页面；不得在单个页面内先行发明一套。
- 设置组件位于 `components/react/settings/`。核心页面登记在 `settings/settings-pages.tsx`，业务可用性由 `stores/react/settings-pages.ts` 共用；插件页在 `FeatureDefinition.settings` 声明，不占侧栏：入口在「功能与插件」页的行上，画在这一行的详情页里，最前面是应用给的开关：一方功能是功能开关（设置页关着也在），已安装的第三方插件是插件开关（停用时设置页随之没有）；能力中心「插件」Tab 的插件详情里的「设置」打开的是同一页。**唯一例外是电脑操控**：它在「集成」组浏览器之后单独占一格侧栏（入口常驻，停用后仍在，页面里给启用开关），位置由核心侧栏表写死，不扩展 SDK 契约，也不在「功能与插件」页列出。具名内容用 ReactNode props，默认内容用 children；详情由 shell 的 settingsDetail 控制，切换或重复打开页面会清理详情。

## 国际化要求

- 产品仅支持简体中文（`zh-CN`）和英文（`en-US`），并提供“跟随系统”语言偏好。不得擅自增加其他语言或区域变体。
- 新增或修改任何用户可见文案时，必须使用 Intlify 消息语法的语义化键，并同步维护中英两份文案：核心文案在 `packages/client/app/src/client/i18n/messages/zh-CN.ts` 与 `en-US.ts`；插件界面一半的文案在 `packages/plugins/<id>/src/client/i18n/zh-CN.ts` 与 `en-US.ts`，由同目录 `index.ts` 在激活时用 `ctx.ftaiFeatures.createMessageScope` 建私有作用域，插件代码只用它导出的 `t` 以相对键取文案——与核心及其他插件的文案互相隔离，既不会撞名也互相读不到。插件用到的通用文案（如“取消”“保存”）自带一份，不引用核心文案；数字、日期格式化用作用域的 `n`/`d`（核心用 `useCoreMessages()`，插件用公开 `useMessages(scope)` 订阅）。插件在「功能与插件」页的名称与说明只写在包的 `locale/*.json` 里。插件宿主一半经 SDK 交给应用显示的 `LocalizedText`（如 `messageFeeds` 来源的名字、提供方与选项）按契约内联写中英两份，不进 `i18n/`。这包括可见文本、提示、通知、空状态、错误说明以及 `title`、`aria-label`、`sr-only` 等无障碍文本。
- 不得以中文原文或英文原文作为翻译键；使用表达业务含义的稳定键。不得依赖 fallback 掩盖缺失翻译。
- 日期、时间、数量、复数和插值文本必须使用国际化格式能力，避免手工拼接与特定语言绑定的单位或语序。
- 文案里的 `@`、`{`、`}`、`|` 是 Intlify 消息语法字符（链接、插值、复数），作为普通字符出现时必须写成字面量转义，例如 `{'@'}`、`{'{'}`、`{'|'}`。裸 `@` 会在运行时抛 `SyntaxError: 10`（`INVALID_LINKED_FORMAT`）并直接炸掉渲染。`tests/i18n-messages.test.ts` 会把中英文全部文案编译一遍，改完文案必须运行 `pnpm vitest run tests/i18n-messages.test.ts`。
- 内置模型提示词会影响模型回复语言，同样受国际化约束。界面发起的完整提示词应按语言集中维护在 `packages/client/app/src/client/prompts/`，不要拆成零散 UI 翻译键；插件的提示词放在插件自己的 `prompts/`；FtAi 的身份是 Agent 核心的 `PERSONA`，回复语言规则是紧跟其后、由宿主固定的 `REPLY_LANGUAGE`（都在 `apps/rust-host/crates/agent/src/prompt.rs`，插件能换身份，改不了回复语言规则）。`/init` 必须根据当前生效语言选择提示词，并明确要求生成同语言的 `AGENTS.md`；命令、路径、代码标识符和项目专有名称保持原文。
- 宿主插件或 Electron 主进程新增错误、状态时，优先返回稳定错误码、状态枚举及参数，在界面一半翻译。不要新增只适用于单一语言、并直接展示给用户的后端自然语言字符串。
- 修改国际化资源、语言选择逻辑或内置提示词后，必须检查中英文资源一致性，运行 `pnpm build`，并验证切换语言无需重启且 `document.documentElement.lang` 同步更新。

## 模型可见文本

- 范围：进入模型上下文的全部文字。包括系统提示词与运行环境的各段、内置与插件工具的描述和参数说明、插件注入的提示词段、MCP 服务器说明的注入方式、内部提示词（子 agent、Goal、压缩、标题、Guardian 审查）、`prompts/` 下的提示词、随宿主分发的 Skill，以及工具结果与报错里写给模型的说明。自动化守卫见 `apps/rust-host/crates/host/tests/model_visible.rs`。
- 归属：一件事只由拥有它的地方讲。
  - 工具怎么用写在工具说明里；跨工具的用法段随工具所在的插件注册；运行环境段随拥有那项状态的插件注册。
  - 别处要提，只写工具名，不复述规则。
- 写法：
  - 只写模型能照做的。不出现 DSH 等旧名、第三方产品名、插件名与内部术语（harness、rollout、策略插件名、内部包名），产品写作 FtAi。用户自己装的 MCP 与 Skill 的名字不受此限。
  - 推荐与允许分开。先写推荐路径；兜底路径写明在什么条件下才用，不与推荐路径并列成常规做法。例：读网页、取网上数据走 web_search、web_fetch 与内置浏览器，没有 web_search 时用浏览器打开搜索引擎；bash 出网只用于命令本身要联网（装依赖、git 拉取、调用要联网的 CLI）。
  - 路由完整。提到的工具名、参数名与取值必须是模型此刻看得到的。功能相近的工具（如 present 与 send_file、web_fetch 与内置浏览器）在各自说明里讲清何时用自己、何时用对方，两边说法一致。
  - 条件一致。同一件事在各权限预设（只读、工作区可写、替我审批、完全访问）、各模型路由（账号托管路由、第三方）与各平台（macOS、Windows）下只有一种说法。随条件变化的段落按条件取值，不适用时返回空串，不把互相矛盾的两种说法同时交给模型。提到权限模式时用运行环境里的说法，不用界面上的模式名。
  - 直接。一句一个指令，先说做什么、再说为什么，少用多层条件与双重否定，写到 flash 级模型能照做。
  - 简短。一个工具的说明（名字、描述与参数 schema）不超过 4000 字符；各工具共有的参数说明写短；长的流程放进 Skill 或资源，按需读取。
  - 语言。宿主与插件注入的系统提示词、运行环境、工具说明与内部提示词只写英文一份，回复语言由 `REPLY_LANGUAGE` 决定；界面发起、作为用户消息发出的提示词按「国际化要求」维护中英两份，两份内容对应。
- 新增或修改模型可见文本时：
  - 对照上面的写法逐条自查。改了跨插件的说法（联网、审批、沙箱、文件交付），把相关的段落与工具说明一起读一遍，确认没有新的矛盾。
  - 跑改到的 crate 或包的测试，以及守卫 `cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-host --test model_visible -- --include-ignored`（暂时不进 CI，要手动跑）。
    - 守卫用宿主真实的组合（未登录），模型路由换成本机网关，按每个权限预设各跑一轮，看网关收到的请求：系统提示词、全部工具定义、运行环境、工作区说明与标题生成。另外加上注册了而这一轮没发出的工具（如未登录时的 web_search）与 Guardian 审查者的系统提示词。
    - 检查三项：禁用词（请求里的全部字段名与字符串），提到的 snake_case 名字都是注册了的工具、参数或取值，单个工具定义不超过 4000 字符。
    - 禁用词与例外是那个文件里的表，只维护这一张，增删要写明理由，不为通过检查放宽规则。
  - 守卫看不到 TS 插件、MCP 服务器、Skill（包括随宿主分发的）与工具结果。改到这些，或改了会影响模型行为的说法，按「e2e 与走查」走查一次：
    - 从走查目录的会话日志（`<FTAI_HOST_HOME>/sessions/<工作区>/<会话 id>/session.v4.jsonl.zstd`，zstd 压缩，用 `zstd -dc` 读）读出实际发出的内容核对：`system/message` 是系统提示词，`request/header` 带工具清单，`source.kind` 为 `runtime-context` 的 `user/message` 是运行环境；
    - 至少看改到的那个权限预设与模型路由，并用 DeepSeek Flash 复现一次相关场景，结果里写明模型与预设。

## 产品约束

实现中自行决定的、影响用户可见结果的约束（上限、默认值、过滤条件、平台范围），必须写进需求文档，并在交付时单独列给用户。只出现在代码、测试或验收记录里的不算已确认。迁移旧代码时同样处理，旧代码里的约束不因为已经存在就算确认过。

## 中文注释要求

- 新增或修改核心业务逻辑、复杂分支、异步或并发流程、生命周期管理、跨平台兼容、安全边界及非直观算法时，必须补充简洁、准确的中文注释，说明设计意图、关键约束和特殊处理原因。
- 修改已有代码时，应同步检查所涉及逻辑的注释覆盖；缺少必要中文注释、注释已过期或与实现不一致时，必须一并补充或更新。
- 注释应优先解释“为什么”和边界条件，不得逐行复述代码或为显而易见的实现添加冗余注释；代码标识符、命令、路径、协议名及业界通用术语可保留原文。

## 进程边界与通信

- 进程：
  - 主进程与 preload（`apps/electron/`）；
  - 渲染进程：启动壳 `packages/client/shell` 加载界面插件，并挂载我们的 React 应用；
  - Rust 宿主（`apps/rust-host`），每个数据目录一个的后台服务，核心插件编在里面；
  - TS 插件进程：Rust 宿主以 Electron 的 Node 模式起的 `@ftai/plugin-runtime`，全部 TS 插件的宿主一半都在里面；
  - 另有浏览器扩展。
- 渲染进程与主进程之间的每个通道只在 `packages/shared/ipc/<域>.ts` 声明一次（`defineInvoke` / `defineEvent` / `defineEventFamily`），新增域须在 `packages/shared/ipc/index.ts` 登记；preload 只放行登记过的通道。契约文件只允许 `import type` 与 define* 调用，载荷类型定义在契约文件里，两端不得再写手工镜像类型。
- 主进程只用 `apps/electron/main/ipc/handle.ts` 的 `handle` 注册、`emit` 推送事件；handler 返回业务数据，预期失败抛 `IpcError`（按错误码回给渲染进程且不记日志）。禁止直接 `ipcMain.handle` / `webContents.send` 字符串通道。
- 渲染进程只用 `packages/client/app/src/client/lib/ipc.ts` 的 `call` / `callResult` / `subscribe`，且只有该文件能访问 `window.electronAPI`；不得以字符串传通道名，也不得写接收通道名的通用包装。
- Rust 宿主是每个数据目录一个的后台服务（`crates/host/src/daemon.rs`），主进程是它的客户端：拉起宿主可执行文件，连上已在跑的或新起的宿主，退出时只断开。命令行工具 `ftai`（`crates/cli`）是另一个客户端，用同样的办法连宿主，只有生命周期与宿主协议。主进程与 Rust 宿主之间只有生命周期（主进程侧 `apps/electron/main/host/rust-host-connection.ts`，宿主侧 `crates/host/src/lifecycle.rs`）：stdout 上的 ready、fatal，宿主协议同一端口上的生命周期通道 `/lifecycle`（桌面端在运行时一直连着；请宿主退出、导入时取旧登录令牌），不开通用转发。宿主不依赖主进程：位置与版本读可执行文件旁的安装说明（`crates/host/src/install.rs`），环境、日志、Sentry 与钥匙串自己办；主进程只在以 `--user-data-dir` 隔离时把 userData 交给它。主进程不引用宿主与插件的代码。
- 渲染进程与宿主之间的业务通信只走宿主协议：WebSocket 上的 JSON 帧，令牌鉴权（宿主侧 `crates/remote`）。由服务层发起，连接只由 `services/rust/rust-client.ts` 持有，地址经主进程的 `hostIpc.rustEndpoint` 取得；不经主进程开具名 IPC 转发。
- `packages/client/app/src/client/` 与 `apps/electron/` 互不 import，两端共用的类型与纯逻辑放 `packages/shared/`（别名 `@shared`），其中不得依赖 electron、React/ReactDOM、Zustand、`node:*` 与 `import.meta.env`。主进程需要渲染侧领域模型时，在 `packages/shared` 定义只含主进程读取字段的结构类型，不搬运整个模型。
- 类型检查统一运行 `pnpm typecheck`（渲染进程、主进程/preload、`packages/shared` 三个程序，外加按编译器文件清单的进程边界校验）。

## Rust 宿主与插件

- 宿主的插件框架借 Cordis 的概念：作用域、effect 随撤销释放、服务与依赖等待、有序的事件与瀑布，只做用到的部分（`crates/framework`，`docs/architecture.md` 的「插件框架」）。
- 新的业务能力写成插件，不放进主进程：
  - 归为核心的写成 Rust 核心插件（`apps/rust-host/plugins/<id>`），静态编进宿主，运行中可以停用、启用；
  - 其余写成 TS 插件（`packages/plugins/<id>`），宿主一半跑在 TS 插件进程里，写法与第三方插件相同。
- 宿主的组合在 `crates/host/src/lib.rs`：核心插件与它们的配置，以及随应用分发的 TS 插件清单（两半一起；`always_on` 的行不能关；「功能与插件」页列出的一方功能是 `resident` 的常驻行，开关只停工作部分，绑在上面的核心插件经 `ftai_ext::switch` 自己跟随开关，其余行绑的核心插件随行开关停用、启用）。删掉清单里的一行就能把后端是 TS 或没有后端的插件整体移出应用；绑了核心插件的行（`core`）要连同核心插件的注册（`register_plugins`）与配置（`composition`）一起删，只删这一行时界面没了，核心插件的后台还在跑。
- 插件之间不 import 运行时代码，经宿主上提供的服务协作（`inject`）；仅类型引用对方包公开的服务、事件与 remote 声明可以。改 Agent 行为用哪个扩展点见 `docs/plugins/reference/host-services.md`。
- 注册一律挂在插件上下文上，停用、卸载或热替换时自动撤销，不自己保管撤销函数：TS 插件经 `ctx.effect()`、`ctx.on()` 等；Rust 核心插件经 `Context` 的 `effect`、`spawn`、`provide`、`hold` 与 `remote.call`、`remote.stream`。
- 模型可见的输入必须能从会话日志重建：新增模型可见的输入要配会话事件；插件自定义的会话事件标记 `ignorable: true`，否则卸载插件后相关会话打不开。
- 会话格式是 dsh 0.2.1-alpha.2 的 v4，0.12 写下的会话原地可用（`crates/session`）。2026-11-18 起不再支持装回 0.12.5：新版写过的会话不保证 0.12.5 打得开。会写会话的用例结束时核对写法没有超出登记过的范围（`crates/agent/tests/fixtures/session-shapes.json`）。超出时确认是有意的改动、已有的读取路径（折叠、投影、界面）认得它，再改 fixture。
- TS 插件的宿主一半与插件进程里所有 TS 插件同进程、没有隔离，不依赖 React/ReactDOM、Zustand、electron 与任何界面一半。界面一半只引用本包宿主一半的类型，运行时经 `ctx.remote` 调用。TS 插件的命名空间随它的宿主一半挂上；核心插件的命名空间由应用提供（`services/rust/plugin-remote.rust.ts`）。界面一半与渲染进程的服务层只仅类型引用插件的 remote 契约，在 `ctx.inject(['remote.<命名空间>'], …)` 里等它挂上。
- 宿主一半给界面用的接口：
  - TS 插件写成 remote：服务继承 `TypertRemoteService`，界面可调用的方法加 `@Remote`（`@ftai/plugin-sdk/host`），参数与返回值只用 JSON，边界类型放在 `src/types.ts`（经 `./types` 导出）；构建时在 `tsc` 之后运行 `ftai-plugin-remote` 生成 `lib/remote.*`。宿主主动推送写成流式方法，与会话相关的方法直接收 `sessionId`。方法名不得与命名空间服务自己的成员撞名（`remove`、`has`、`install` 等），重名的方法在界面一侧挂不上。写法与 package.json 的要求见 `docs/plugins/remote.md` 与 `docs/plugins/reference/manifest.md`。
  - Rust 核心插件经 `remote.call`、`remote.stream` 登记 `<命名空间>.<方法>`，边界类型用 ts-rs 生成（见「仓库布局与验证」）；预期失败返回稳定错误码（`RemoteError`）。方法默认不对远程控制的控制端放开，要放开的在登记之后用 `remote.open_to_controllers` 声明，并更新清单 `apps/rust-host/crates/host/tests/controller-methods.txt`（`UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-host --test controller_methods`）。
- TS 插件要与插件进程共用一份的包（`cordis`、`@ftai/plugin-sdk`）写进 `devDependencies`，不打进产物：第二份 `cordis` 会让作用域分裂，注册落到错误的层级。依赖声明的规则见 `docs/plugins/reference/manifest.md`。
- 插件 SDK 发给第三方，只依赖公开的包，不引用应用内部的包与源码；插槽类型、编译选项与模板以它为准。改了它，`pnpm build` 会连同模板一起构建，模板要照常通过；对插件可见的变化同步更新 `docs/plugins/` 中对应的开发指南与 API 参考。npm 上 SDK 与 host-api 的 `next` 标签停在旧版，文档与模板里安装时写明主版本（如 `@ftai/plugin-sdk@2`）；不发布的 `@ftai/plugin-sdk-internal` 不能作第三方插件的依赖。
- 本节与上一节的依赖方向（TS 一侧）由 `pnpm check:deps` 校验。

## 渲染进程分层

- `packages/client/app/src/client/` 自下而上分五层，只允许向下依赖：基础（`lib`、`types`、`i18n`、`prompts`、`@shared`）→ 服务（`services`）→ 状态（`stores`）→ 组合（`composables`）→ 视图（`components`、`dev`、`main-react.tsx`）。分层对仅类型的 import 同样生效：类型定义放在使用它的最低层。
- 组件在 `components/react/`，状态与编排在 `stores/react/`，hook 在 `composables/react/`。组件只经服务契约与正式入口取用服务，不直接引用实现目录。
- `services` 是唯一做 IO 的层：运行时引用 IPC 契约对象（`@shared/ipc/<域>`）与宿主连接（`services/rust/rust-client.ts`）只能出现在 `services/`；渲染进程不直接发 HTTP 请求，以登录身份或出网的请求都由宿主插件发出；其他层经 service 调用，只引用其中的类型。service 函数按业务语义命名，事件以 `onXxx(handler)` 暴露，不写接收通道名或契约对象的通用包装。`lib` 中仅 logger、sentry、platform 三个基础设施例外。
- 服务按「接口 + 实现」组织：`services/desktop/` 对接主进程，`services/rust/` 对接 Rust 宿主，`services/index.ts` 按模块选用。Rust 宿主的实现把会话事件与宿主协议的返回翻译成 `@/types` 的领域模型与现有流式事件，stores 与组件不感知宿主协议。
- service 不读写 store；需要编排多个 store 的逻辑放在 `stores/`（如审批与提问的路由）。store 之间不得成环：下层 store 暴露订阅点，由组合各 store 的 `stores/react/application.ts` 或更上层接线，不得用动态 `import()`、service 中转或全局单例绕开。
- 服务层内部直接引用具体模块，`services/index.ts` 只给服务层以外的调用方使用。仅类型引用写 `import type` / `import { type X }`，否则会被当作运行时依赖。
- 规则由 `pnpm check:deps` 校验，CI 同样执行；不得为通过门禁而放宽规则或新增例外，确需调整先改配置并写明理由。

## 功能插件

- 用户能感知、可以整体开关的功能写成一方插件（界面一半在 `packages/plugins/<id>/`）。界面一半在激活时经 `ctx.ftaiFeatures.register(definition)` 注册功能定义，声明它挂到哪些位置（一级视图与导航入口、标题栏、右栏用法、右栏标签、侧栏会话分组、Markdown 自定义代码块、聊天标题栏、菜单命令及其快捷键、设置页、导航栏底部按钮、全局浮层、横幅、外部驱动端、启动钩子）。注册挂在插件的生命周期上，插件停用、卸载或热替换时界面即时撤销。
- 挂载点就是插槽，类型在 `packages/plugin-sdk/src/features.ts`，核心的注册表（`packages/client/app/src/client/stores/react/features.ts`）直接引用它。改挂载点就是改插件契约（见「Rust 宿主与插件」一节对 SDK 的要求），不为没有功能使用的挂载点预先加字段。
- 界面一半在 `src/client/`，只经 `@ftai/plugin-sdk/app` 使用应用的组件、状态与操作（构建时改写为请求 `@ftai/client-app`），不引用应用源码，仅类型也不行（`pnpm check:deps` 校验）。要用的东西没开放时，先在 SDK 的 `app.ts` 加契约、在 `public-api.ts` 实现，随用到它的功能一起加；几行的小工具插件自带，不进契约。
  - 样式直接用 Tailwind 类：应用的样式表扫描一方插件的界面一半；功能专属的 token 与类放插件自己的样式里。
  - 持久状态在每次 `apply` 内创建，组件用 `useSyncExternalStore` 或本地 React 状态；订阅/计时器/remote 等资源由 `ctx.effect` 与组件 effect 释放，不与应用共享 store。快照引用必须稳定；旧代迟到的结果不能写入接手方。
  - 插件撤销时应用移除它的右栏标签而不调用 `dispose`，插件自己回收它建的资源（如终端的 xterm 实例与全局监听）。
- 设置「功能与插件」页列出 Rust 宿主随应用分发的一方功能插件，以及「已安装的插件」（第三方插件，开关是插件开关，两半一起停用；浏览、安装、更新、卸载在能力中心「插件」Tab）。一方功能插件的名称与说明取包的 `locale/en.json`、`locale/zh-CN.json`（`meta.title`、`meta.description`；关掉的插件不注册，界面拿不到它的文案）。每行整行进它的详情页，开关在详情页第一张卡片，当场生效。这个开关是功能开关，不是插件开关：插件常驻，关着时不读外部数据、不在后台运行、不连外部服务、不给模型工具，入口、功能页（由应用画关闭的样子）与设置照常；工作挂在只在开着时存在的作用域里（核心插件用 `ftai_ext::switch`，宿主一半就是工作部分的随开关停用），不靠各处判断开关。命令行与插件自己的入口改的是同一份开关。内置功能（自选、问题反馈、终端、对话来源）与修复、通知的送达通道（应用更新、公告）不允许关闭，也不列出（清单里的 `always_on`，功能定义里的 `alwaysOn`）。
- 核心代码（导航、AppShell.tsx 等）只读注册表，不引用任何插件；插件之间也不引用运行时代码，宿主能力经服务协作，两边界面都要用的纯逻辑抽成独立的库包（如聊天行情卡片与自选共用的 `@ftai/market-data`）。规则由 `pnpm check:deps` 校验。
- 工作区主列的视图——核心视图（聊天、已安排、能力中心）与插件注册的视图——统一由 `packages/client/app/src/client/components/react/layout/workspace-view.tsx` 描述成同一形状（主列组件、顶栏左侧、右栏用法），AppShell.tsx 只按描述渲染；新增核心视图在那里登记，不在 AppShell 里加分支。主列与顶栏组件不接收 props，所需状态从 store 读，主界面提示用 `useShellNotice`。
- 新增或迁入功能插件的验收：在仓库副本里删掉插件包与 Rust 宿主清单里的那一行（绑了核心插件的行连同核心插件的注册与配置一起删），并手工去掉 `packages/plugin-runtime` 的依赖和锁文件里对应的条目，之后 `pnpm install --frozen-lockfile`、typecheck、check:deps、build 与 `cargo check` 仍通过，应用照常启动，该功能的入口、页面、浮层与文案全部消失，其他功能不受影响；能关掉的插件实测一次运行中停用再启用。
- 只有宿主一半、不进「功能与插件」页的一方插件（documents、market）是核心的宿主能力，随核心分发，不做上面的删包验收：核心服务层与共用库（如 `@ftai/market-data`）按类型引用它们生成的 `/remote`、`/types`，以此为唯一来源，不复制类型。依赖它们的功能插件（如依赖 market 的 watchlist）仍按上面验收。
- 插件可能由第三方开发，凡是由功能 id 派生的标识都要与核心隔开：导航、右栏作用域、右栏标签 kind、菜单命令 key（同时是快捷键 id）与设置页 tab 统一加 `feature:` 前缀，偏好经公开入口的 `preferences(featureId)` 自动加 `feature:<id>:` 前缀；id 撞名的功能在注册时被拒绝并上报（先注册的优先）；Markdown 代码块的语言名会写进模型输出与历史会话，不加前缀，撞名时单独跳过并上报；插件状态按功能与 apply 代际隔离，埋点用内部入口 `@ftai/plugin-sdk-internal/app` 的 `track(featureId, name)`（只给一方插件，事件名为 `<功能 id>.<name>`），不在核心登记功能专属的事件。
- 插件内部用相对路径引用自己的模块。仅内部用户可见等可见性判断放在功能定义里（如 `view.internal`），由导航统一执行，不在各处重复判断。
- 「FtAi 功能」里的一方功能给谁用由远程开关决定（宿主清单里标 `gated`）：不可用时宿主停掉整行，插件自己不再按内部身份过滤。新增这类功能要先在服务端的配置里加上它的包名才会出现。

## 主进程职责

- 主进程只负责系统层面的能力：窗口、托盘、菜单、更新、内置浏览器与 Chrome 扩展宿主、MCP App 沙箱、自定义协议与页面入口、"打开方式"、日志、通知、偏好、对话框、剪贴板、连接宿主。
- 业务能力（终端、git、文件读写、数据源、反馈与报告、登录、模型目录等）归 Rust 宿主，新能力写成插件。同一能力只保留一个实现。只有需要主进程可信能力（凭据、调用方校验、窗口与系统 API）时才开具名 IPC 域。
- 主进程起子进程、开网络连接只允许出现在 `.dependency-cruiser.cjs` 的 `MAIN_SYSTEM_PROCESS_IO` 模块里，由 `pnpm check:deps` 校验。
