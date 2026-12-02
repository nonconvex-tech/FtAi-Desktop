# FtAi Desktop 文档

本目录维护面向用户、插件开发者与开源贡献者的公开文档。

## 用户使用指南

| 分类 | 文档 | 说明 |
|---|---|---|
| 开始使用 | [产品概览](guide/overview.md) | 核心能力、界面布局与适用场景 |
| 开始使用 | [安装与启动](getting-started.md) | 下载安装、登录或自定义模型配置与首次对话 |
| 开始使用 | [常见工作流与提示词示例](guide/workflows.md) | 投研、办公文档、代码开发、浏览器与自动化实操范例 |
| 开始使用 | [Linux 服务器](linux.md) | 在无桌面环境的 Linux 服务器上安装与使用 `ftai` 命令行工具 |
| 核心概念 | [Agent 如何工作](concepts/how-it-works.md) | 对话循环、插话排队、提问、Todo、Goal、子 Agent、编排与压缩分叉 |
| 核心概念 | [扩展能力怎么选](concepts/extending.md) | 个人/项目指令、自动记忆、Skills、MCP、能力包、插件与定时任务对比 |
| 核心功能 | [专业数据与来源追溯](capabilities/data-sources.md) | 接入 FTShare 等数据源、按会话勾选分类与「来源」核验 |
| 核心功能 | [图表可视化与交互工具](capabilities/visualization.md) | 内联图表、示意图、交互推演与右侧文档/幻灯片批注导出 |
| 核心功能 | [代码开发与改动审阅](capabilities/coding-and-git.md) | 项目绑定、审阅面板 Diff 与 Git 操作、工作树并行开发 |
| 核心功能 | [远程控制与多端协作](capabilities/remote-control.md) | 微信小程序与多电脑互联、接入 Linux 服务器与端到端加密配对 |
| 核心功能 | [定时任务](capabilities/schedule.md) | 一次性与周期任务、会话模式、离线补跑规则与通知管理 |
| 安全与权限 | [沙箱与权限分级](security/sandbox-and-permissions.md) | 三种权限模式、跨平台命令沙箱、命令规则与 Guardian 自动审批 |
| 参考与排障 | [常见问题与故障排查](reference/troubleshooting.md) | 全平台日志路径、安装/登录/代理/扩展/沙箱/远程故障排查与反馈 |

## 架构与公开协议

| 文档 | 说明 |
|---|---|
| [URL Scheme 规范](url-schemes.md) | 对外 `ftai://` Deep Link 语法与路由规范 |
| [架构总览](architecture.md) | Electron 容器、Rust 宿主、TS 插件进程、Agent 核心与渲染进程分层架构 |

## 插件开发文档

| 分类 | 文档 |
|---|---|
| 入门 | [插件开发概览](plugins/index.md)、[快速开始](plugins/quickstart.md)、[使用 AI 编程助手开发](plugins/agents.md)、[DeepSeek Harness 插件的兼容与迁移](plugins/deepseek-harness.md) |
| 开发指南 | [插件后端](plugins/host.md)、[插件前端](plugins/ui.md)、[前后端通信](plugins/remote.md)、[能力声明与授权](plugins/capabilities.md)、[发布与安装](plugins/publish.md)、[故障排查](plugins/troubleshooting.md)、[移植指南](plugins/porting.md) |
| API 参考 | [package.json](plugins/reference/manifest.md)、[宿主服务与扩展点](plugins/reference/host-services.md)、[挂载点](plugins/reference/slots.md)、[应用组件与 API](plugins/reference/app-api.md)、[SDK 与命令行工具](plugins/reference/sdk.md)、[版本兼容性](plugins/reference/compatibility.md) |

## 文档维护约定

- 新增公开文档放进对应目录并同步登记到本索引，由 `tests/docs-integrity.test.ts` 校验索引覆盖、断链与源码引用存在性。
- 单模块局部实现说明放各自模块目录（如 `apps/rust-host/plugins/importer/README.md`、`apps/computer-use/README.md`、`apps/browser-extension/README.md`）。
- 禁止在已提交代码、测试或文档中引用未入库的本地草稿路径。
