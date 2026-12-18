# FtAi-开源金融终端（FtAi Desktop）文档

本目录维护 **FtAi-开源金融终端**（FtAi Desktop）面向用户、插件开发者与开源贡献者的公开文档。

## 用户使用指南

| 分类 | 文档 | 说明 |
|---|---|---|
| 开始使用 | [产品概览](guide/overview.md) | 核心能力与适用场景 |
| 开始使用 | [安装与启动](getting-started.md) | 下载安装、登录或自定义模型配置与首次对话 |
| 开始使用 | [常见工作流与提示词示例](guide/workflows.md) | 投研、办公文档、代码开发、浏览器与自动化实操范例 |
| 开始使用 | [数据迁移与配置导入](guide/import.md) | 从其他 AI 工具迁移规则/技能/MCP/模型，以及旧版（0.12 之前）数据自动导入 |
| 核心概念 | [Agent 如何工作](concepts/how-it-works.md) | 对话循环、插话排队、提问、Todo、Goal、子 Agent、编排与压缩分叉 |
| 核心概念 | [工作区、会话与上下文](concepts/workspaces-and-sessions.md) | 项目绑定、默认工作区、侧栏整理与批量管理、侧边对话、上下文压缩、编辑与分叉 |
| 核心概念 | [记忆、个性化与项目规则](concepts/memory-and-rules.md) | 回复风格、个人指令、项目规则文件（`AGENTS.md` / `CLAUDE.md`）与双层自动记忆 |
| 核心概念 | [扩展能力怎么选](concepts/extending.md) | 个人/项目指令、自动记忆、Skills、MCP、能力包、插件与定时任务对比 |
| 核心功能 | [专业数据与来源追溯](capabilities/data-sources.md) | 接入 FTShare 等数据源、按会话勾选分类与「来源」核验 |
| 核心功能 | [图表可视化与交互工具](capabilities/visualization.md) | 内联图表、示意图、交互推演与右侧文档/幻灯片批注导出 |
| 核心功能 | [自选与市场行情](capabilities/market-and-watchlist.md) | A 股自选分组与多布局、K 线与指标详情、市场指数/行业热力与置顶小窗盯盘 |
| 核心功能 | [代码开发与改动审阅](capabilities/coding-and-git.md) | 项目绑定、审阅面板 Diff 与 Git 操作、工作树并行开发 |
| 核心功能 | [内置终端](capabilities/terminal.md) | 在右侧面板打开和切换终端标签、跨平台 Shell 及与 Agent 执行环境的分工 |
| 核心功能 | [Office 文档与 PDF](capabilities/documents.md) | Word、Excel、PPT 与 PDF 的导入、预览、读写编辑及扫描件处理建议 |
| 核心功能 | [联网搜索与网页读取](capabilities/web-search.md) | 联网搜索开关与账号前提、公开网页读取边界、来源核验及与浏览器对比 |
| 核心功能 | [内置浏览器与浏览器扩展](capabilities/browser.md) | 内置隔离浏览器与 Chrome 扩展安装、标签页分组隔离、站点授权与停止方式 |
| 核心功能 | [电脑操控（Computer Use）](capabilities/computer-use.md) | macOS 14+ 桌面应用操控、三项系统权限、逐应用授权与安全中断机制 |
| 核心功能 | [远程控制与多端协作](capabilities/remote-control.md) | 微信小程序与多电脑互联、接入 Linux 服务器与端到端加密配对 |
| 核心功能 | [定时任务](capabilities/schedule.md) | 一次性与周期任务、会话模式、离线补跑规则与通知管理 |
| 模型配置 | [模型接入指南](configuration/providers.md) | 内置模型与自有 API Key（BYOK）、订阅套餐及本机推理服务总览与平台导览 |
| 模型配置 | [自定义服务与本地模型](configuration/providers/custom-and-local.md) | 4 种协议拼接规则、Ollama / LM Studio 与其他兼容服务配置、模型参数与排错 |
| 模型配置 | 各平台接入教程：[OpenRouter](configuration/providers/openrouter.md)、[OpenAI](configuration/providers/openai.md)、[Anthropic](configuration/providers/anthropic.md)、[Google Gemini](configuration/providers/gemini.md)、[DeepSeek](configuration/providers/deepseek.md)、[阿里云百炼](configuration/providers/bailian.md)、[腾讯云](configuration/providers/tencent.md)、[智谱 GLM](configuration/providers/glm.md)、[Kimi](configuration/providers/kimi.md)、[MiniMax](configuration/providers/minimax.md) | 按品牌分步介绍账号开通、API Key 创建、按量与 Token Plan / Coding Plan 接入参数 |
| 配置与扩展 | [使用 Skills（技能）](configuration/skills.md) | 技能触发方式、多来源安装、目录优先级与自定义 `SKILL.md` 编写指南 |
| 配置与扩展 | [连接 MCP 服务器](configuration/mcp.md) | `stdio` 与 Streamable HTTP 接入、JSON 导入、鉴权、单工具审批与 MCP App |
| 配置与扩展 | [使用插件市场](configuration/plugins.md) | 插件与能力包安装更新、下载源设置、能力授权弹窗与插件开发入口 |
| 配置与扩展 | [网络、代理与存储管理](configuration/network-and-storage.md) | 代理模式、绕过规则、生效范围、下载源配置与本地存储空间清理 |
| 安全与权限 | [沙箱与权限分级](security/sandbox-and-permissions.md) | 三种权限模式、跨平台命令沙箱、命令规则与后台自动审批 |
| 安全与权限 | [凭据、数据与隐私](security/privacy-and-credentials.md) | 系统钥匙串凭据存储、本地与云端数据边界、扩展信任模型与浏览器/远程隐私 |
| 平台指南 | [macOS 权限与环境](platforms/macos.md) | macOS 13+（Apple 芯片）系统要求、隐私权限授权、卸载清理、Shell 环境与常见问题 |
| 平台指南 | [Windows 使用指南](platforms/windows.md) | 64 位 Windows 安装卸载、终端与 Shell、危险命令权限、Git 工作树与常见问题 |
| 平台指南 | [Linux 服务器](linux.md) | 在无桌面环境的 Linux 服务器上安装与使用 `ftai` 命令行工具 |
| 参考与排障 | [快捷键与命令行参考](reference/commands-and-shortcuts.md) | 桌面端快捷键自定义与一览、输入框斜杠命令/`@` 引用及 `ftai` CLI 参考 |
| 参考与排障 | [目录结构与环境变量](reference/files-and-env.md) | 全平台数据与日志目录、项目配置文件、公开环境变量与迁移备份建议 |
| 参考与排障 | [术语表](reference/glossary.md) | 核心概念、工作区、扩展体系、安全机制与专业功能术语速查 |
| 参考与排障 | [常见问题与故障排查](reference/troubleshooting.md) | 全平台日志路径、安装/登录/代理/扩展/沙箱/远程故障排查与反馈 |

## 架构与公开协议

| 文档 | 说明 |
|---|---|
| [URL Scheme 规范](url-schemes.md) | 对外 `ftai://` Deep Link 语法与路由规范 |
| [架构总览](architecture.md) | Electron 容器、Rust 宿主、TS 插件进程、Agent 核心与渲染进程分层架构 |
| [UI 视觉体系与开发指南](ui-system.md) | 三大视觉域决策表、明暗表面阶梯、组合原语选型、样板源码索引与跨平台约束 |

## 插件开发文档

| 分类 | 文档 |
|---|---|
| 入门 | [插件开发概览](plugins/index.md)、[快速开始](plugins/quickstart.md)、[在 FtAi 中开发插件](plugins/develop.md)、[使用 AI 编程助手开发](plugins/agents.md)、[DeepSeek Harness 插件的兼容与迁移](plugins/deepseek-harness.md) |
| 开发指南 | [插件后端](plugins/host.md)、[插件前端](plugins/ui.md)、[前后端通信](plugins/remote.md)、[能力声明与授权](plugins/capabilities.md)、[发布与安装](plugins/publish.md)、[故障排查](plugins/troubleshooting.md)、[移植指南](plugins/porting.md) |
| API 参考 | [package.json](plugins/reference/manifest.md)、[宿主服务与扩展点](plugins/reference/host-services.md)、[挂载点](plugins/reference/slots.md)、[应用组件与 API](plugins/reference/app-api.md)、[SDK 与命令行工具](plugins/reference/sdk.md)、[版本兼容性](plugins/reference/compatibility.md) |

## 文档维护约定

- 新增公开文档放进对应目录并同步登记到本索引，由 `tests/docs-integrity.test.ts` 校验索引覆盖、断链与源码引用存在性。
- 单模块局部实现说明放各自模块目录（如 `apps/rust-host/plugins/importer/README.md`、`apps/computer-use/README.md`、`apps/browser-extension/README.md`）。
- 禁止在已提交代码、测试或文档中引用未入库的本地草稿路径。
