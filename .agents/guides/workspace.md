# 工作区与验证

从[开源仓根目录](../../AGENTS.md)执行命令。按改动选择需要的检查。

## 目录索引

| 位置 | 职责 |
|---|---|
| `apps/electron/` | 主进程和 preload，由根脚本打包，不是 workspace 包 |
| `apps/rust-host/` | 独立 Cargo 工作区。`ftai-rust-host` 自 0.13 起替代 0.12 的 dsh 宿主。`plugins/` 是静态编入的核心插件，`builtin/` 放内置 Skill 和能力包 |
| `apps/rust-host/crates/` | `host` 负责入口和组合，`framework` 管插件框架，`ext` 定义扩展点，`remote` 管协议，`agent` 实现 Agent，`session` 管会话，`llm` 调模型，`plugin-host` 管 TS 插件进程，`cli` 提供 `ftai`，`linux-setup` 是命令行工具与远程控制共用的开机自启与沙箱安装判断 |
| `apps/browser-extension/` | Chrome 扩展 `@ftai/browser-extension` 通过 `apps/browser-host/` 的 macOS 原生消息宿主 `ftai-browser-host` 操作当前对话的标签页。两档扩展 ID 在 `channels.json`，宿主和主进程编译时都读取。`pnpm build:browser-extension` 输出到 `dist/<档位>`，版本按[扩展说明](../../apps/browser-extension/README.md)独立管理 |
| `packages/client/shell/` | 主进程入口页只引用启动壳 `@ftai/client-shell`。先装应用自己，再按宿主启动图在根上下文加载和激活界面插件，把 `#root` 交给 `uiRenderer`，开发时按依赖热替换。随应用分发的界面由 `scripts/lib/ui-bundle.mjs` 汇成静态文件 `dist-ui/`，主进程直接提供 |
| `packages/client/app/`、`packages/client/react/` | 0.14 起使用 React。`@ftai/client-app` 的 `src/client/` 是渲染进程。`@ftai/client-react` 提供唯一的 React/ReactDOM 18.3.1 运行时及 JSX 等五个模块，插件不得另带一份 |
| `packages/shared/`、`packages/market-data/` | 前者供主进程、渲染进程和浏览器扩展共享契约与纯逻辑，不是 workspace 包。后者是行情卡片与自选共用的浏览器纯库 `@ftai/market-data` |
| `packages/plugin-runtime/` | 主进程替 Rust 宿主以 `utilityProcess` 启动 `@ftai/plugin-runtime`（入口 `main.ts`，安装插件的 pnpm 是 `pnpm.ts`），加载 TS 插件宿主侧。随应用分发的一方 TS 插件和应用的两行均为其依赖 |
| `packages/plugin-sdk/`、`packages/plugin-host-api/`、`packages/plugin-sdk-internal/` | 分别提供插件开发接口、宿主服务契约和一方插件专用接口。包结构与 SDK 约束见[插件接入](plugins.md) |

## 宿主连接

`apps/rust-host/crates/host/src/daemon.rs` 保证每个数据目录同一时刻只有一个宿主。桌面主进程以 `--managed` 直接起它，经标准输入输出上的 JSON 帧管理起停，主进程侧是 `apps/electron/main/host/engine-process.ts` 与 `host-manager.ts`，宿主侧是 `broker.rs` 与 `lifecycle.rs`。两侧的帧要一起改，不兼容时提高 `SHELL_API_VERSION`。宿主起的长期进程都要在 `crates/process-guard` 登记，否则强杀后会残留。宿主 `install.rs` 从可执行文件旁的安装说明取位置和版本。

`ftai` CLI 随桌面端安装在宿主旁，也可独立安装。它按登记连接已在运行的宿主，之后只用宿主协议。没有在运行的时，命令行安装包起一个后台服务，桌面安装包打开应用。`ftai run` 在这个宿主上运行一次性任务，`ftai app` 为外部应用启动仅加载指定 profile 插件的进程。见 [Linux 与 CLI](../../docs/linux.md)。

## TypeScript 与构建

- `pnpm typecheck` 对三个程序执行 `tsc --noEmit --listFiles`，再核对文件清单。`pnpm build` 先做该检查，再构建插件运行时依赖闭包、启动壳和插件模板。各包的 `tsc` 检查 TS 宿主侧。
- 构建成功再运行 `pnpm check:deps`。`@ftai/plugin-*/types` 按 tsconfig 的 paths 指向源码，其他跨包类型（如 remote 契约）可能依赖生成的声明文件。
- `pnpm test` 先跑 `tests/`，再跑各包的 `test` 脚本。构建和测试由 `scripts/build/run-app-packages.mjs` 选择同一组包，不加载、不构建的包不测。

## Rust 工作区

用 rustup 和各工作区的 `rust-toolchain.toml`。Windows 需 Visual Studio 生成工具的 C++ 工作负载，Linux 需 lld（由 `.cargo/config.toml` 选用）。修改后在根目录运行 `pnpm fmt:rust`，再按表测试。`.githooks/pre-commit` 检查格式。本地禁止 `pnpm test:rust`。

| 改动范围 | 在指定位置执行 |
|---|---|
| 宿主或核心插件 | 根目录运行 `cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate>`，只选受影响 crate |
| Chrome 原生消息宿主 | 根目录运行 `cargo test --manifest-path apps/browser-host/Cargo.toml` |
| macOS 电脑操控 | 在 `apps/computer-use/` 依次运行 `cargo test --workspace --all-features` 和 `cargo test --workspace`。两次分别覆盖开发与正式构建 |

[CI](../../.github/workflows/ci.yml) 在 Linux 检查构建、依赖、TS 测试和 Rust 宿主格式与全量测试。两个 macOS 工作区按路径触发，未命中显示 skipped。e2e 需手动运行。

### macOS 电脑操控

`apps/computer-use/` 包含协议 `cu-protocol`、小程序 `cu-helper`（产物 `ftai-computer-use`，开发特性 `dev-peer`）和自测客户端 `cu-cli`。小程序持有辅助功能与屏幕录制权限，通过本用户临时目录的 Unix socket 按行收发 JSON-RPC。

`pnpm dev:computer-use` 编译、签名并安装到 `~/Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app`。打包由 `scripts/package/prepare-binaries.mjs` 构建 release 版，组装为 `binaries/FtAi Computer Use.app` 随安装包分发。

## 生成文件

- Rust 边界类型变更时，按 `packages/client/app/src/client/types/host/` 的文件头确定 crate，运行 `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate> --test typescript`。不手改生成文件。
- 核心插件方法默认不开放给控制端。确需开放时，注册后显式调用 `remote.open_to_controllers`，再运行 `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-host --test controller_methods`，核对 `apps/rust-host/crates/host/tests/controller-methods.txt`。

## 会话与夹具

会话沿用 dsh 0.2.1-alpha.2 的 v4 格式，0.12 的历史会话应原地可读。自 2026-11-18 起不保证新版写入的会话能退回 0.12.5 打开。ACN 团队服务自 0.14.11 起由插件市场的官方插件提供，旧团队会话仍由 `apps/rust-host/crates/agent/tests/turn.rs` 和对应夹具保护。

写入会话的用例结束时对照 `apps/rust-host/crates/agent/tests/fixtures/session-shapes.json`。超出范围时，先确认变化有意且折叠、投影与界面都能读取，再改夹具。

## 守卫

| 契约 | 检查入口 |
|---|---|
| 文案 | `tests/i18n-messages.test.ts`、`tests/react-plugin-messages.test.ts` |
| UI 风格 | `tests/ui-style-guard.test.ts` |
| 主程序不当 Node 用、打包时关的 Node 开关、不用标准库的锁、不让用户自己排查系统、不直接覆写会再读的文件 | `tests/architecture-guard.test.ts` |
| 内部 SDK 依赖者 | `tests/plugin-sdk-internal.test.ts` |
| 模型可见文本 | `apps/rust-host/crates/host/tests/model_visible.rs`，按[专门步骤](model-visible.md)手动执行 |
| 生成文件与开放清单 | 各 crate 的 `typescript.rs`、`controller_methods.rs` |
| 会话写法 | 上述 `session-shapes.json` 一致性检查 |
