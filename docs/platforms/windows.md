---
description: 64 位（x64）Windows 系统的安装更新与卸载、内置终端与 Shell 环境、命令审批差异、路径与 Git 注意事项、平台功能边界及常见问题排查。
---

# Windows 使用指南

本指南汇总 FtAi Desktop 在 Windows 平台上的系统要求、安装更新与卸载、命令行环境、命令审批差异、文件与 Git 注意事项、平台功能边界及常见问题排查。

## 系统要求、安装更新与卸载

### 系统要求与安装

- **操作系统**：64 位（x64）Windows 系统（推荐 Windows 10 / 11）。当前仅提供 64 位（x64）安装程序。
- **安装方式**：下载 64 位 `.exe` 安装程序后按向导完成安装，默认面向当前用户安装并支持自定义安装目录，安装完成后会自动创建桌面与开始菜单快捷方式。完整下载、安装与首次登录流程见 [安装与启动](../getting-started.md)。
- **文档视觉渲染环境**：在 Windows 上对 Office 文档进行视觉页面渲染时，应用会调用系统已安装的 Microsoft Edge。如果系统移除了 Edge，文档文本读取不受影响，但 Agent 的 Office 视觉页面读取与排版检查可能会报错（Office 文档相关能力参见 [Office 文档与 PDF](../capabilities/documents.md)）。

### 窗口与系统托盘

- 应用在 Windows 上采用无边框窗口设计，并在 Windows 11 上自动启用原生云母（Mica）视觉材质。
- 点击右上角关闭按钮默认将窗口收起到系统托盘；关闭窗口或从托盘退出桌面端仅断开界面连接，**不会停止后台服务（`ftai-rust-host`）**。
- 单击或双击任务栏托盘图标可重新唤起并置顶主窗口；右键点击托盘图标可查看运行中或最近对话、快速发起 **「新建对话」**、点击 **「打开 <应用名>」** 或 **「退出 <应用名>」**（`<应用名>` 随当前安装版本的显示名而定，当前 Beta 版显示为 `FtAi Desktop Beta`）。

### 自动更新

前往 **「设置 → 软件更新」**，可以手动点击 **「检查更新」**、开启 **「自动下载更新」**，或按需开关 **「接收 Beta 版本」**（具体更新通道与推送策略由服务端决定）。

新版本下载完成后，点击 **「立即重启」**，应用会先安全停止后台服务，再由安装程序完成更新并重新启动。从开源仓库自行编译且未配置更新源的版本不会连接远端更新服务器。

### 卸载与卸载后数据留存

- **卸载应用**：前往 Windows **「设置 → 应用 → 已安装的应用」**（或「控制面板 → 卸载程序」），找到 **FtAi Desktop** 执行卸载。卸载前建议先退出桌面端，并在 **「任务管理器」** 中结束 `ftai-rust-host` 后台服务进程（如有运行）。
- **卸载后数据留存**：卸载程序仅移除应用本体与快捷方式，不会删除用户数据目录（对话记录、规则、技能、MCP 配置、后台服务运行数据等）、桌面端应用数据（含内置浏览器数据）与日志，也不会自动清除 Windows **凭据管理器（Credential Manager）** 中保存的敏感凭据。各目录完整路径见 [目录结构与环境变量](../reference/files-and-env.md)，日常空间清理见 [网络、代理与存储管理](../configuration/network-and-storage.md)；如需彻底清理，可按上述路径手动删除对应目录并在 Windows「凭据管理器」中按需移除凭据条目。

## 命令行环境与内置终端

在 Windows 上，**内置终端**与 **Agent 对话内命令执行**各有明确的 Shell 规则（交互操作、拖放路径转义与完整分工见 [内置终端](../capabilities/terminal.md)）：

### 内置终端（供你交互使用）

新建内置终端时，FtAi Desktop 按以下固定顺序自动探测可用的 Shell：

1. **PowerShell 7**：优先使用标准安装目录 `%ProgramFiles%\PowerShell\7\pwsh.exe`。
2. **Windows PowerShell**：未找到 PowerShell 7 时，使用系统自带的 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`。
3. **命令提示符（CMD）**：上述两者均不可用时回退到系统默认 `%ComSpec%`（`cmd.exe`），并在启动时自动切换到 UTF-8 代码页以减少中文乱码。

当前内置终端界面自动按上述顺序启动默认 Shell，暂未提供图形界面的 Shell 切换菜单。如需临时在内置终端内使用 Git Bash、WSL 或其他命令行环境，可直接在终端提示符中输入对应命令（例如 `bash` 或 `wsl`）进入子 Shell。

### Agent 命令执行与环境变量

- **PowerShell 执行与编码**：Agent 在对话中通过 PowerShell 执行命令，每次调用均不加载个人 PowerShell Profile 脚本，并自动将输出编码设为 UTF-8，确保中文内容与路径正常回传。
- **环境变量生效方式**：后台服务启动时会继承系统和当前用户的环境变量。由于关闭窗口或从托盘退出桌面端不会停止后台服务，直接重开应用不会刷新环境变量；你在 Windows「环境变量」设置中新增或修改 `PATH` 后，如需让新环境变量在后台服务中生效，建议 **重启电脑**，或在 **「任务管理器」** 中结束后台服务进程（`ftai-rust-host`）后再重新打开应用。
- Windows 常用操作快捷键见 [命令与快捷键](../reference/commands-and-shortcuts.md)。

## Windows 命令执行权限差异

Windows 平台目前不提供操作系统级命令沙箱，Agent 运行命令的安全控制与 macOS 有明显区别（完整权限模式、文件围栏、命令前缀规则与审批机制见 [沙箱与权限分级](../security/sandbox-and-permissions.md)）：

- **命令默认逐条经审批**：除 **「完全访问权限」** 模式外，Agent 在 Windows 上执行的**每一条未命中允许规则的命令**都会先经过审批——在 **「请求批准」** 模式下弹窗请你确认，在 **「替我审批」** 模式下交由 **后台自动审批**。
- **文件围栏依然生效**：内置文件读写、目录检索与文档编辑工具仍受当前工作区可写边界约束，项目内的 `.git`、`.agents`、`.ftai` 保持只读保护。
- **Windows 专属危险命令识别**：除常规检查外，应用还内置了针对 Windows 的高风险命令识别，包括 PowerShell 与 CMD 的强制删除写法（如 `Remove-Item -Force`、`del /f`、`rd /s /q`），以及通过 `Start-Process`、`start`、浏览器或 `explorer` 直接打开外部网址的命令。该识别**仅在「请求批准」和「替我审批」模式下生效**（命中时会进入弹窗确认或 **后台自动审批**），在 **「完全访问权限」** 模式下不会触发拦截，会直接执行。
- **减少重复确认的实用建议**：日常保持默认的 **「替我审批」** 即可兼顾效率与安全；如果在 **「请求批准」** 模式下反复执行可信的构建或测试命令，可在审批卡片中选择 **「始终允许以 `<命令前缀>` 开头的命令」**，或在 `%USERPROFILE%\.ftai\rules\` 下编写命令前缀规则。

## 文件路径、编码与 Git 工作树注意事项

### 路径与文件资源管理器集成

- **路径格式**：支持标准盘符绝对路径（如 `C:\Users\me\project`）与网络共享（UNC）路径；路径匹配遵循 Windows 不区分大小写的习惯。
- **在文件资源管理器中显示**：在右侧文件面板与产物卡片上定位本地文件或文件夹时，界面显示 **「在文件资源管理器中显示」**。
- **外部应用打开**：点击项目顶栏或文件上的 **「在…打开」** 时，应用会自动探测本机标准安装位置的常用软件，包括文件资源管理器、Visual Studio Code、Cursor、Windsurf、Zed、Sublime Text、IntelliJ IDEA / PyCharm / WebStorm / GoLand、Terminal（优先打开 Windows Terminal，未安装时回退命令提示符）、常见浏览器以及 Microsoft Office / WPS Office / LibreOffice。
- **容量显示习惯**：在 **「设置 → 存储空间」** 中，文件与目录占用空间按 1024 进位换算，与 Windows 文件资源管理器的显示习惯保持一致。

### 编码注意点

- FtAi Desktop 的内置文件读写工具统一使用 UTF-8 编码，Agent 执行 PowerShell 命令及 CMD 回退终端也会自动启用 UTF-8 输出。
- 如果你运行的第三方命令行工具或遗留脚本仍按系统传统代码页输出中文，可在对应脚本中显式指定 UTF-8 输出，或在 Windows「区域设置」中检查是否已启用「使用 Unicode UTF-8 提供全球语言支持」。

### Git 与工作树（Worktree）注意点

- **安装 Git for Windows**：审阅面板 Diff、提交、分支切换与工作树并行开发均调用系统 `PATH` 中的 `git`。请先安装 Git for Windows 并确保勾选将其命令行工具加入 `PATH`。
- **包含符号链接的仓库**：创建工作树或携带未跟踪文件时，FtAi 会按原样复刻符号链接。Windows 普通账户默认可能没有创建符号链接的权限；如果仓库包含符号链接，建议在 Windows **「设置 → 系统 → 开发者选项」** 中开启 **「开发人员模式」**。
- **长路径与行尾符**：前端或大型代码仓库目录层级较深时，建议在 Git 中启用长路径支持（`git config --global core.longpaths true`），并按团队约定配置行尾符（`core.autocrlf`），避免跨平台提交产生多余 Diff。完整代码审阅与工作树用法见 [代码开发与改动审阅](../capabilities/coding-and-git.md)。

## 系统凭据与平台功能边界

- **系统凭据存储**：Windows 端通过系统 **凭据管理器（Credential Manager）** 托管敏感凭据，不与普通配置文件混放；完整凭据范围与隐私边界详见 [凭据、数据与隐私](../security/privacy-and-credentials.md)。
- **本地数据与日志路径**：各平台完整目录说明、公开环境变量与清理指引见 [目录结构与环境变量](../reference/files-and-env.md) 与 [网络、代理与存储管理](../configuration/network-and-storage.md)。

FtAi Desktop 的绝大多数能力在 Windows 与 macOS 上体验一致；以下列出来源于平台能力的实际差异：

| 功能 | Windows 支持情况 | 说明 |
| --- | --- | --- |
| **电脑操控（Computer Use）** | 暂不支持 | 当前仅支持 macOS 14 及以上，Windows 设置侧边栏不会显示该入口（详见 [电脑操控](../capabilities/computer-use.md)） |
| **Google Chrome 浏览器扩展** | 暂不支持 | 当前仅支持 macOS 上的 Google Chrome；Windows 端可直接使用隔离存储的 **内置浏览器**（详见 [内置浏览器与浏览器扩展](../capabilities/browser.md)） |
| **操作系统级命令沙箱** | 暂不支持 | Windows 下 Agent 命令改为逐条审批或 **后台自动审批**，内置文件工具仍受工作区围栏保护（详见 [沙箱与权限分级](../security/sandbox-and-permissions.md)） |
| **其他核心功能** | 完整支持 | 对话、自定义与本机模型、内置浏览器、内置终端、代码审阅与 Git 工作树、Office / PDF 文档处理、数据与行情、Skills / MCP / 插件、定时任务与远程控制均正常可用 |

## Windows 常见问题速查

以下聚焦 Windows 平台特有排查动作；通用故障现象、日志收集与反馈方法见 [常见问题与故障排查](../reference/troubleshooting.md)。

### 1. 提示「后台服务无法启动」或被安全软件拦截

Windows 智能应用控制（Smart App Control）、Windows Defender 或企业终端安全软件可能拦截后台服务组件。请打开 Windows 安全中心或对应安全软件的拦截历史，放行被拦截程序并将 FtAi Desktop 安装目录加入排除项后点击 **「重试启动」**（详见 [常见问题与故障排查](../reference/troubleshooting.md)）。

### 2. 运行 `.ps1` 脚本提示「在此系统上禁止运行脚本」

Windows 默认的 PowerShell 执行策略限制运行未签名的本地脚本。以当前用户身份打开 PowerShell，放宽当前用户执行策略后重试：

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

### 3. 找不到 `git`、`node`、`python` 等命令

先在系统 PowerShell 中确认命令可执行；若刚安装工具或修改过系统 / 用户 `PATH`，由于退出桌面端不会停止后台服务，请 **重启电脑**，或在 **「任务管理器」** 中结束后台服务进程（`ftai-rust-host`）后再重新打开应用，以刷新后台服务环境。对于本地命令行（`stdio`）MCP 服务器，必要时可在配置中直接填写可执行文件的绝对路径。

### 4. Windows 代理与浏览器登录回调异常

- FtAi 在 **「设置 → 网络」** 选择「跟随系统」时，会**先检查代理环境变量，未设置时才读取 Windows「Internet 设置」** 中的 HTTP / HTTPS 代理。应用暂不支持自动代理脚本（PAC）与 SOCKS 代理，且 Windows 的 **「自动检测设置」** 不会被读取也不会显示提示；如需使用此类代理，请在「设置 → 网络」切换为 **「手动配置」** 并用 **「测试连接」** 验证（详见 [网络、代理与存储管理](../configuration/network-and-storage.md)）。
- 浏览器完成登录后若一直停在等待状态，请确认 Windows 防火墙未拦截本机 `127.0.0.1` 回环连接，且系统或浏览器代理已绕过 `localhost` 与 `127.0.0.1`（通用排查见 [常见问题与故障排查](../reference/troubleshooting.md)）。

### 5. 凭据管理器写入失败

若登录或保存密钥提示「无法访问系统钥匙串」，请检查 Windows「凭据管理器」服务状态及企业组策略限制，必要时注销并重新登录 Windows 账户后重试；多安装目录占用提示的处理方式见 [常见问题与故障排查](../reference/troubleshooting.md)。
