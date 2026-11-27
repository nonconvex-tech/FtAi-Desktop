# FtAi Desktop 文档

本目录维护面向用户、插件开发者与开源贡献者的公开文档。

## 使用指南与公开协议

| 文档 | 说明 |
|---|---|
| [Linux 服务器](linux.md) | 在无桌面环境的 Linux 服务器上安装与使用 `ftai` 命令行工具 |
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
