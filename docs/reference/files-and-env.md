---
description: FtAi Desktop 在 macOS、Windows 与 Linux CLI 上的核心本地目录、项目配置文件、公开环境变量优先级及迁移备份建议。
---

# 目录结构与环境变量

FtAi Desktop 采用本机优先的数据布局：对话记录、规则、自动记忆、技能、MCP 配置和插件数据均存放在当前系统用户目录下，桌面端界面数据与日志则按操作系统规范存放在各自的应用数据与日志目录中。本文列出各平台的实际目录位置、项目级配置文件以及面向用户和运维的公开环境变量。

## 核心本地目录总览

| 目录角色 | macOS 桌面端 | Windows 桌面端 | Linux 命令行（CLI） | 对应覆盖变量 |
| --- | --- | --- | --- | --- |
| **用户共用数据目录** | `~/.ftai/` | `%USERPROFILE%\.ftai\` | `~/.ftai/` | `FTAI_HOME` |
| **后台服务运行数据目录** | `~/.ftai/harness/` | `%USERPROFILE%\.ftai\harness\` | `~/.ftai/harness/` | `FTAI_HOST_HOME` |
| **共享 Agents 目录** | `~/.agents/` | `%USERPROFILE%\.agents\` | `~/.agents/` | `FTAI_AGENTS_HOME` |
| **默认对话工作区**（不绑定项目时） | `~/FtAi/` | `%USERPROFILE%\FtAi\` | `~/FtAi/`（`ftai run` 默认使用当前目录，可通过 `-C` 指定） | — |
| **桌面端应用数据目录** | `~/Library/Application Support/FtAi Desktop/` | `%APPDATA%\FtAi Desktop\` | — | — |
| **应用运行日志目录** | `~/Library/Logs/FtAi Desktop/` | `%APPDATA%\FtAi Desktop\logs\` | `~/.ftai/harness/logs/` | — |

> [!NOTE]
> 日志按本地日期每天生成一个文件（`YYYY-MM-DD.log`），最多保留最近 14 天。查看日志与故障诊断命令见 [常见问题与故障排查](./troubleshooting.md)。

## 各目录内容说明

### 1. 用户共用数据目录（`~/.ftai/`）

保存跨版本和桌面端/CLI 共用的用户级扩展与规则文件：

| 路径 | 用途 | 详述文档 |
| --- | --- | --- |
| `skills/` | 手动安装或自行编写的用户级全局 Skills（每个技能一个子目录，内含 `SKILL.md`） | [使用 Skills（技能）](../configuration/skills.md) |
| `rules/` | 自定义命令前缀规则文件（`*.rules`，例如 `default.rules`），修改后即时生效 | [沙箱与权限分级](../security/sandbox-and-permissions.md) |
| `memories/` | 按本机项目目录隔离的项目级自动记忆 | [记忆、个性化与项目规则](../concepts/memory-and-rules.md) |
| `account-memories/` | 按登录账号隔离的账号级全局自动记忆（未登录时使用本机默认空间） | [记忆、个性化与项目规则](../concepts/memory-and-rules.md) |
| `data-sources/` | 内置及从数据源市场安装的数据源包 | [专业数据与来源追溯](../capabilities/data-sources.md) |
| `plugins/cache/` | 从能力包市场或手动安装的能力包（Packs）目录 | [使用插件市场](../configuration/plugins.md) |
| `harness/` | 默认的后台服务运行数据目录（见下节） | — |
| `installation_id` | 本机设备安装标识（从同一镜像克隆多台 Linux 服务器时需清理以防远程连接互顶） | [Linux 服务器](../linux.md) |

### 2. 后台服务运行数据目录（`~/.ftai/harness/`）

同一数据目录下同一时刻只会运行一个后台服务实例。其中面向用户可直接查看或编辑的核心位置包括：

- `AGENTS.md`：在 **「设置 → 个性化 → 自定义指令 → 个人指令」** 中维护的全局个人指令（清空并保存时会移除此文件）。
- `mcp.json`：用户自定义的 MCP 服务器配置文件，可在 **「插件 → MCP」** 界面维护或直接按 JSON 规范编辑，详见 [连接 MCP 服务器](../configuration/mcp.md)。
- **会话与工作区产出目录**：存放对话记录（`sessions/`）、对话附件（`attachments/`）、托管 Git 工作树（`worktrees/`）、已安装第三方插件（`plugins/`）及其数据与缓存，以及文档产物和自动记忆整理前的本地备份。
- `logs/`：仅在 Linux 命令行独立安装模式下存放按日期滚动的运行日志。

该目录下其余由后台服务维护的内部配置与运行状态文件，建议始终通过应用界面管理，避免直接手动修改。

### 3. 共享 Agents 目录（`~/.agents/`）

为了便于与支持统一规范的其他 AI 工具共用个人规则与技能，FtAi 会兼容读取以下位置：

- `~/.agents/AGENTS.md`：存在且非空时自动加载为全局个人指令；FtAi 仅读取并在设置页提示该文件正在生效，不会改写它。
- `~/.agents/skills/`：共享的用户级技能目录；若与 `~/.ftai/skills/` 存在同名技能，后者优先级更高。

### 4. 桌面端应用数据与日志目录

桌面端（macOS 与 Windows）的界面运行数据独立存放在操作系统标准应用数据目录中，与 `~/.ftai/` 相互分离：

- **内置浏览器隔离存储**：独立的 Cookie、缓存、站点数据与浏览历史，不与 Chrome、Safari 或 Edge 共享。可在 **「设置 → 浏览器 → 隐私与数据 → 清除浏览数据」** 清除 Cookie 和登录状态、缓存的图片和文件、网站数据，在 **「设置 → 浏览器 → 浏览历史 → 管理 → 清空浏览历史」** 清空浏览历史。
- **界面偏好与窗口状态**：窗口布局、缩放比例与快捷键覆盖等界面级设置。
- **运行日志**：位于上述各平台日志目录中，供排障或随问题反馈提交。

### 5. 项目级配置文件

将本地目录绑定为项目后，FtAi 会自动识别仓库内的以下约定文件与目录：

| 项目内路径 | 用途与规则 | 详述文档 |
| --- | --- | --- |
| `AGENTS.md` / `CLAUDE.md` | 团队共享的项目级规则与协作说明；从 Git 根目录到当前工作目录逐层加载，越靠近当前目录优先级越高 | [记忆、个性化与项目规则](../concepts/memory-and-rules.md) |
| `AGENTS.local.md` / `CLAUDE.local.md` | 个人本地项目规则，优先级高于同层的 `AGENTS.md` / `CLAUDE.md`，建议加入 `.gitignore` | [记忆、个性化与项目规则](../concepts/memory-and-rules.md) |
| `.ftai/skills/` 与 `.agents/skills/` | 随项目共享的仓库级 Skills 目录，同名时优先于用户级技能 | [使用 Skills（技能）](../configuration/skills.md) |
| `.worktreeinclude` | 位于 Git 仓库根目录，使用 `.gitignore` 语法指定创建托管工作树时需一并复制的本地忽略文件（如 `.env`） | [代码开发与改动审阅](../capabilities/coding-and-git.md) |

> [!NOTE]
> 在沙箱模式下，项目工作区内的 `.git/`、`.agents/` 与 `.ftai/` 目录默认保持只读保护，防止 Agent 未经授权改动仓库元数据或规则配置。

---

## 公开环境变量参考

大多数日常配置建议优先在桌面端界面中完成：网络代理、自定义模型 API Key 与界面语言可在 **「设置」** 中配置（API Key、代理密码等凭据由系统钥匙串安全托管并即时生效）；MCP 服务器则在侧栏 **「插件 → MCP」** 中配置（仅远程 MCP 的 OAuth 令牌由系统钥匙串或本机凭据服务托管，表单里填写的「环境变量」与「标头」明文保存在 `mcp.json` 中）。在 Linux 无头服务器、多实例隔离或自动化脚本场景下，可使用以下公开环境变量。

### 环境变量的生效前提与优先级

- **启动环境与登录 Shell 加载**：在 macOS 和 Linux 上，后台服务启动时会加载用户登录 Shell 中的环境变量（包括 `PATH` 与代理变量等），但不会从 `~/.zshrc`、`~/.bashrc` 等配置文件导入 `FTAI_*` 变量；所有环境变量统一取**后台服务启动那一刻**的值。目录覆盖类变量（`FTAI_*`）需在启动进程时显式传入。
- **已有后台服务与重启生效**：同一数据目录下若已有后台服务在运行，新启动的桌面应用或命令行只会连接已有服务，传入的目录或环境变量不会生效；仅退出桌面应用也不会停止后台服务或重新加载环境变量。如需让新环境变量生效，桌面端建议先重启电脑，或在 **「活动监视器」**（macOS）/ **「任务管理器」**（Windows）中结束后台服务进程（`ftai-rust-host`）后再重开应用；Linux 服务器运行 `ftai restart`（若开启了 Linux 开机自启，配置自启时的 `FTAI_*` 变量值会被写入 systemd 用户服务文件，修改后需重新配置自启）。
- **凭据只读优先**：如果启动环境中已存在被配置引用的凭据环境变量，系统按只读优先读取该变量，不会通过界面写回覆盖它。

### 目录覆盖变量

| 环境变量 | 适用范围 | 默认值 | 作用说明 |
| --- | --- | --- | --- |
| `FTAI_HOME` | 桌面端 / Linux CLI | `~/.ftai`（Windows 为 `%USERPROFILE%\.ftai`） | 指定用户共用数据目录（Skills、命令规则、记忆、数据源与能力包） |
| `FTAI_HOST_HOME` | 桌面端 / Linux CLI | `~/.ftai/harness`（Windows 为 `%USERPROFILE%\.ftai\harness`） | 指定后台服务运行数据目录（会话、附件、MCP、插件与 Linux CLI 日志），独立于 `FTAI_HOME`，多实例隔离时需分别指定 |
| `FTAI_AGENTS_HOME` | 桌面端 / Linux CLI | `~/.agents`（Windows 为 `%USERPROFILE%\.agents`） | 指定跨工具共享的 Agents 目录，影响共享 `AGENTS.md` 与 `skills/` 位置 |

### 网络代理环境变量

| 环境变量 | 适用范围 | 桌面端生效条件与优先级 | Linux CLI 生效条件与优先级 |
| --- | --- | --- | --- |
| `HTTP_PROXY` / `http_proxy` | 桌面端 / Linux CLI | 仅在 **「设置 → 网络」** 为 **「跟随系统」** 模式时生效，作用于 `http://` 目标请求；小写变量优先于大写 | 无界面代理设置入口且不读取系统代理，环境变量为唯一代理配置途径；作用于 `http://` 目标请求，小写优先于大写 |
| `HTTPS_PROXY` / `https_proxy` | 桌面端 / Linux CLI | 同上，作用于 `https://` 目标请求；小写变量优先于大写 | 同上，作用于 `https://` 目标请求；小写优先于大写 |
| `ALL_PROXY` / `all_proxy` | 桌面端 / Linux CLI | 同上，在 `HTTP_PROXY` 或 `HTTPS_PROXY` 未单独设置时补齐对应协议 | 同上，在 `HTTP_PROXY` 或 `HTTPS_PROXY` 未单独设置时补齐对应协议 |
| `NO_PROXY` / `no_proxy` | 桌面端 / Linux CLI | 同上，指定绕过代理的主机名或域名列表（逗号分隔）；未设置代理环境变量而回落读取系统代理时，与系统例外列表一并生效 | 指定绕过代理的主机名或域名列表（逗号分隔），配合上述代理环境变量生效 |

关于代理环境变量的注意事项：

- 优先级顺序：桌面端若 **「设置 → 网络」** 设为 **「不使用」** 或 **「手动配置」**，代理环境变量会被忽略；设为 **「跟随系统」** 时，**后台服务启动时的代理环境变量（含 macOS 启动时从登录 Shell 加载的代理变量）优先于操作系统代理设置**，并取后台服务启动那一刻的值。Linux CLI 没有界面代理设置入口，且不读取系统代理，代理环境变量是唯一的代理配置途径。
- FtAi 出网代理仅支持 `http://` 和 `https://` 协议，不支持 SOCKS 代理或 PAC 自动配置脚本。
- 应用内网络代理作用于后台服务发出的模型、账号、联网搜索、网页读取、远程 HTTP MCP、数据源、技能/能力包/插件市场与远程控制请求；内置终端与 Agent 执行的命令子进程仍沿用你自己的终端代理环境变量，本地 `stdio` MCP 子进程默认不自动继承终端代理环境变量（需在配置中显式传入），内置浏览器则使用系统网络栈。详见 [网络、代理与存储管理](../configuration/network-and-storage.md)。

### 命令行与运维环境变量

| 环境变量 | 适用范围 | 作用说明 |
| --- | --- | --- |
| `FTAICLI_LANG` | `ftai` CLI | 临时覆盖命令行输出语言（支持 `zh`、`en`、`zh-CN`、`en-US`）。优先级：`--lang` 参数 > `FTAICLI_LANG` > `ftai language` 已保存偏好 > 系统 locale |
| `NO_COLOR` | `ftai` CLI | 设为任意非空值时关闭终端 ANSI 颜色输出，适合日志采集或自动化脚本 |

### MCP 配置中引用的环境变量

在 `mcp.json` 或 **「插件 → MCP」** 界面中，你可以通过以下字段安全引用后台服务启动时的环境变量，而不必把密钥明文写进配置文件（详见 [连接 MCP 服务器](../configuration/mcp.md)）：

- **远程 HTTP MCP**：使用 `bearer_token_env_var` 指定携带 Bearer 令牌的变量名，或使用 `env_http_headers` 将指定环境变量映射为请求头。
- **本地 `stdio` MCP**：子进程默认只继承少数系统变量（如 `PATH`、`HOME` 等），不会自动暴露其他敏感环境变量；如需传入额外变量，在配置中通过 `env_vars` 显式列出变量名。

---

## 迁移、备份与清理建议

### 查看占用与安全清理

- **应用内分类清理（推荐）**：前往 **「设置 → 存储空间」**，可按对话、附件、托管工作树、插件、技能与能力包、数据源、内置浏览器、应用缓存和日志查看磁盘占用，并跳转对应入口安全清理不再需要的数据，详见 [网络、代理与存储管理](../configuration/network-and-storage.md)。
- **清理内置浏览器数据**：前往 **「设置 → 浏览器 → 隐私与数据 → 清除浏览数据」** 按需清除 Cookie 和登录状态、缓存的图片和文件、网站数据；如需清空浏览历史，前往 **「设置 → 浏览器 → 浏览历史 → 管理 → 清空浏览历史」**。
- **数据迁移与配置导入**：从其他 AI 工具或旧版客户端迁移数据时，请参阅 [数据迁移与配置导入](../guide/import.md)。

### 备份与跨机迁移

1. **先停止后台服务**：仅退出桌面应用不会停止后台服务，服务仍会在后台持续读写数据目录。备份、清理或迁移数据目录前，桌面端建议先重启电脑，或在 **「活动监视器」**（macOS）/ **「任务管理器」**（Windows）中结束后台服务进程（`ftai-rust-host`）后再操作；Linux 服务器运行 `ftai stop`，避免拷贝到写入中的半截数据。
2. **优先备份用户资产**：跨机重建工作环境时，建议重点备份 `~/.ftai/skills/`、`~/.ftai/rules/`、`~/.ftai/memories/`、`~/.ftai/account-memories/`、`~/.ftai/harness/AGENTS.md` 与 `~/.ftai/harness/mcp.json`。注意：若在 MCP 表单中直接填写了「环境变量」或「标头」，`mcp.json` 可能包含明文密钥，备份和跨机传输时请妥善保管。
3. **其余凭据不随目录拷贝**：桌面端的账号登录令牌、自定义模型 API Key、代理密码、数据源凭证、远程控制本机私钥以及远程 MCP 的 OAuth 令牌保存在操作系统钥匙串（macOS Keychain / Windows 凭据管理器）中，迁移到新电脑后需重新登录并填入密钥，详见 [凭据、数据与隐私](../security/privacy-and-credentials.md)。
4. **避免克隆设备标识**：切勿将 `~/.ftai/installation_id` 原样复制到多台同时在线的设备上，否则远程控制连接会互相顶掉；克隆系统镜像后请按 [Linux 服务器](../linux.md) 指引停止服务并删除旧标识后重启。

## 延伸阅读

- [网络、代理与存储管理](../configuration/network-and-storage.md)：配置代理模式、下载源以及使用「存储空间」释放磁盘。
- [凭据、数据与隐私](../security/privacy-and-credentials.md)：了解钥匙串凭据保护、本地与云端数据边界及隐私策略。
- [macOS 权限与环境](../platforms/macos.md) / [Windows 使用指南](../platforms/windows.md)：查看各桌面平台的系统集成与专属注意事项。
- [常见问题与故障排查](./troubleshooting.md)：按平台日志路径排查启动、钥匙串、代理与沙箱问题。
