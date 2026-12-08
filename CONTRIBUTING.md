# 参与开发 FtAi-开源金融终端（FtAi Desktop）

简体中文 | [English](./CONTRIBUTING.en.md)

本文介绍 **FtAi-开源金融终端**（FtAi Desktop）的本地开发环境、常用命令、仓库结构、自己打包的方法与贡献许可。产品介绍见 [README](./README.md)。

## 本地开发

应用由 **Electron 容器 + Rust 宿主** 组成：业务能力在宿主的插件里，核心插件用 Rust 写、编进宿主，其余是 TS 插件，跑在宿主起的插件进程里；界面用 React 18、TypeScript 与 Vite，由页面的启动壳按宿主给的启动图加载。

开发与构建开始前请准备：

- macOS：Xcode Command Line Tools；Windows：C++ Build Tools；Linux：C/C++ 编译工具链与 lld（`.cargo/config.toml` 让 Linux 目标用 `-fuse-ld=lld` 链接）
- Node.js 22.18 或更高版本
- Corepack：按 `package.json` 的 `packageManager` 准备对应版本的 pnpm
- 通过 rustup 安装的 Rust：`pnpm dev:electron` 与打包会编译 Rust 宿主（`apps/rust-host/`），macOS 打包还要编译 Chrome 原生消息宿主（`apps/browser-host/`）与电脑操控小程序（`apps/computer-use/`）；各 Cargo 工作区固定的工具链版本见各自目录的 `rust-toolchain.toml`，首次构建时由 rustup 自动安装。Windows 上 Rust 用默认的 MSVC 工具链，链接器来自上面的 C++ Build Tools

在仓库根目录运行：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm dev:electron
```

开发环境具备 Electron 主进程热重启与前端就地更新能力：前端以开发模式持续构建，产物由页面的启动壳就地换上，页面不刷新；Rust 宿主、TS 插件与启动壳只在启动时构建，改动后需重跑。命令行上多给的参数原样传给 Electron（如 `--user-data-dir=<目录>`）。服务地址已有默认值；如需切换环境，可将 `.env.example` 复制为 `.env.local` 后修改。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev:electron` | 启动完整桌面应用（Rust 宿主 + 前端持续构建与就地更新、Electron 主进程/Preload 热重载） |
| `pnpm build:electron` | 检查 TypeScript 类型并构建完整桌面应用（TS 插件与前端 + Electron 主进程 + Preload） |
| `pnpm typecheck` | 检查渲染进程、主进程/preload 与 `packages/shared` 的类型，并校验进程边界 |
| `pnpm check:deps` | 校验渲染进程分层与循环依赖（dependency-cruiser，规则见 `.dependency-cruiser.cjs`），要在 `pnpm build` 之后跑 |
| `pnpm build` | 类型检查并按依赖顺序构建插件运行时带的 TS 插件、前端 `@ftai/client-app`、启动壳与插件模板 |
| `pnpm build:rust-host` | 编译 Rust 宿主（debug）与主进程代读钥匙串用的原生模块，放进 `binaries/`（`pnpm dev:electron` 启动时也会做） |
| `pnpm prepare:host-runtime` | 从根锁文件部署打包用的宿主运行时到 `dist-host-runtime/`（`pnpm package*` 会自动执行，须在目标平台上运行） |
| `pnpm test` | 运行根目录 `tests/` 的单元测试（vitest），再跑各包自己的测试 |
| `pnpm test:watch` | 以监听模式运行 vitest |
| `pnpm fmt:rust` | 格式化三个 Cargo 工作区（`apps/rust-host/`、`apps/browser-host/`、`apps/computer-use/`） |
| `pnpm package:mac` | 打包 macOS DMG 与 ZIP 安装包 |
| `pnpm package:win` | 打包 Windows NSIS 安装包 |
| `pnpm package` | 执行桌面应用全平台打包（结合当前系统） |
| `pnpm package:dir` | 只打目录包，用于本地验证；不自动找钥匙串里的证书，没给 `CSC_LINK` 时不签名 |
| `pnpm prepare:binaries` | 准备并装配随包二进制（Rust 宿主 `ftai-rust-host`、macOS 的 `ftai-browser-host` 与电脑操控小程序、officecli）至 `binaries/` |

Rust 测试按改动范围跑：Rust 宿主跑受影响的 crate（`cargo test --manifest-path apps/rust-host/Cargo.toml -p <crate>`），Chrome 原生消息宿主跑 `cargo test --manifest-path apps/browser-host/Cargo.toml`，电脑操控小程序在 `apps/computer-use/` 里带与不带 `--all-features` 各跑一遍 `cargo test --workspace`。`pnpm test:rust` 会串行跑完三个工作区的全部测试，耗时很长，全量测试交给 CI。

## 目录结构

```text
apps/electron/          Electron 容器层（主进程、Preload、IPC 路由与宿主子进程管理）
apps/rust-host/         Rust 宿主（自成一个 Cargo 工作区）：宿主本身在 crates/，核心插件在 plugins/，内置 Skill 与能力包在 builtin/
apps/browser-host/      macOS 的 Chrome 原生消息宿主（Rust，自成一个 Cargo 工作区）
apps/browser-extension/ Chrome 扩展，让模型操作 Chrome 里的标签页
apps/computer-use/      macOS 的电脑操控小程序（Rust，自成一个 Cargo 工作区）
packages/client/app/    渲染进程：React 18 前端、Zustand 状态管理、UI 组件与服务层（源码在 src/client/）
packages/client/        页面的启动壳（shell/）与全进程唯一的 React 运行时（react/）
packages/plugins/       一方 TS 插件，以及核心插件的界面一半
packages/plugin-*/      插件 SDK、插件后端的接口、TS 插件进程的运行时与一方插件的内部接口
packages/market-data/   行情的浏览器端纯库
packages/shared/        主进程与渲染进程共用的 IPC 契约与纯逻辑
resources/              应用图标（resources/icons/）、macOS 权限配置与 README 配图（resources/readme/）
docs/                   现行的架构、契约与规范文档（入口 docs/README.md）
tests/                  Vitest 单元测试与 Playwright e2e（tests/e2e/）
scripts/                构建、开发、打包与发布脚本（索引见 scripts/README.md）
binaries/               构建时生成的随包二进制，不入库
```

## 自己打包与 fork

- **不签名也能打包**：找不到签名证书时 electron-builder 跳过签名，公证只给出警告，打出的包可以在本机安装运行。电脑操控与 Chrome 扩展会核对对端的签名团队，要用这两项，需要用自己的 Developer ID 证书签名，并在构建时设 `FTAI_APPLE_TEAM_ID`（见 `.env.example`），否则正式核对一律拒绝。
- **fork 要换掉应用身份**，否则会和官方版共用数据目录：
  - `electron-builder.yml` 的 `appId`（`apps/browser-host/src/identity.rs` 的 `FTAI_BUNDLE_ID` 要同步改，有测试核对两边一致）、`productName` 与 `mac.extendInfo` 里的显示名；
  - `packages/shared/app-name.ts` 的内部名与显示名：Electron 的 userData 目录按内部名命名，macOS 的 `CFBundleName` 与它一致；
  - `publish.url`：改成自己的发布地址。
  - 宿主的数据目录（默认 `~/.ftai/harness`）与 `~/.ftai` 不随上面的改动变化；和官方版装在同一台机器上时，启动时用 `FTAI_HOST_HOME`、`FTAI_HOME` 指到别的目录。
- **更新与上报**：只有构建时设了 `FTAI_UPDATE_FEED_URL`，打出的包才检查更新，不设就不检查；崩溃上报只在配了 Sentry DSN 时开启。
- **服务**：默认连 FtAi 的官方服务（`.env.example` 的 `VITE_FTAI_BASE_URL`、`VITE_ACCOUNT_BASE_URL`）；只用自己的模型时可以不登录直接使用（`FTAI_ALLOW_SKIP_LOGIN`）。

## 贡献许可（DCO）

本项目采用 [Developer Certificate of Origin](https://developercertificate.org/)（DCO）。每个提交的说明末尾都要带 `Signed-off-by` 行，表示你确认有权按本项目的许可提交这些改动，名字与邮箱要与提交作者一致。提交时加 `-s` 即可自动带上：

```bash
git commit -s
```

忘了加时，最近一个提交用 `git commit --amend -s` 补上，整个分支用 `git rebase --signoff <基准分支>` 补上。

`pnpm install` 会把 Git 钩子指向 `.githooks/`：提交前检查作者与提交者的邮箱是有效的公开邮箱，并检查暂存的 Rust 文件已经格式化。

更完整的开发约定见 [AGENTS.md](./AGENTS.md)，公开文档与插件开发指南见 [docs/README.md](docs/README.md)，版本变化见 [CHANGELOG.md](./CHANGELOG.md)。
