# 文档

本目录只维护**改代码时必须同步读取与更新的现行文档**（全局硬规范、现行架构与契约、现行产品不变量），不放历史方案、阶段报告与施工记录。

| 目录 | 定位与准入 |
|---|---|
| [specs/](specs/) | 全局强约束规范：[界面风格](specs/UI-STYLE-GUIDE.md)（主文档 + `specs/ui/` 领域子规范，改界面前必读）、[URL Scheme](specs/URL-SCHEMES.md)（对外 `ftai://` Deep Link 唯一来源） |
| [rust-host/](rust-host/README.md) | 现行宿主与插件架构、协议、CLI、工具加载与生成式 SDK 契约。改宿主或插件前先读 |
| [features/](#功能) | 现行功能的产品不变量卡（边界数值、口径与刻意不做；不含施工方案与实现细节） |

## 功能

| 范围 | 文档 |
|---|---|
| 侧边栏 | [侧边栏会话列表](features/sidebar-session-list.md) |
| 对话 | [执行轨迹的步骤分组](features/chat-activity-groups.md)、[模型请求失败](features/chat-errors.md)、[摘要卡片与来源](features/chat-sources.md)、[表格复制与导出](features/chat-table-export.md)、[消息导航条](features/chat-turn-rail.md)、[每轮的模型与用量](features/chat-turn-usage.md)、[内联可视化](features/visualize.md) |
| 已安排 | [已安排任务](features/automations.md) |
| 浏览器 | [新标签页的「FtAi 中启动的网页」](features/browser-local-services.md) |
| 功能与插件 | [功能页与「更多」菜单](features/feature-pages.md)、[功能的远程开关](features/feature-availability.md)、[新功能引导](features/feature-tips.md)、[TS 插件市场](features/ts-plugin-market.md)、[数据源市场](features/data-source-market.md) |
| 模型与账号 | [模型列表的标识、说明与能力](features/model-list-metadata.md)、[使用自己的 API Key（BYOK）](features/model-providers-byok.md) |
| 设置与帮助 | [个性化](features/personalization.md)、[存储空间](features/storage-usage.md)、[问题反馈](features/feedback.md) |
| 性能 | [渲染性能的约束](features/render-performance.md) |
| 一方功能 | [自选股与行情详情](features/watchlist.md)、[远程控制](features/remote-control.md)、[主动助理](features/superagent.md) |

## 文档维护约定

- 新增现行文档放进对应子目录并同步登记到本索引（或 `docs/rust-host/README.md`、`docs/specs/UI-STYLE-GUIDE.md`），由 `tests/docs-integrity.test.ts` 校验索引覆盖、断链与源码引用存在性。
- 单模块局部实现约定放各自模块目录（如 `apps/rust-host/plugins/importer/README.md`、`apps/computer-use/README.md`、`apps/browser-extension/README.md`）。
- 禁止在已提交代码、测试或文档中引用未入库的本地草稿路径。
