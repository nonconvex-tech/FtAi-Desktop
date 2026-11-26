# 数据源市场

数据源以标准 npm 包（`@ftai-data-sources/<源 id>`，内含 `manifest.json`、`catalog.json` 等）发布，由单一官方后端市场下发，桌面宿主负责安装、预装与自动更新。

## 市场与下载规则（`apps/rust-host/plugins/data-sources`）

- **单一官方市场**：不再支持私有数据源市场，亦不再处理 `ftai://data-sources/market/add`（见 [URL-SCHEMES.md](../specs/URL-SCHEMES.md)）。历史通过私有市场安装的源照常可用，标「未上架」且不提示更新。
- **状态与缓存**：`ftaiDataSources.market` 缓存 **5 分钟**（可手动刷新），宿主按 `minAppVersion` 与 `protocolVersion` 挑选当前可装的最新可用版本，状态为「未安装 / 已安装 / 可更新 / 需更新应用」；已撤回版本仅标注，不删除已装源且禁止新装。
- **下载与解包**：与 TS 插件共用设置「网络 → 下载源」（默认 `npmmirror`，`FTAI_PLUGIN_REGISTRY` 优先；无 TS 插件进程的 CLI 宿主默认用 `npmmirror`）。宿主直接拉取 `.tgz`、校验 `sha512` 完整性哈希后安全解包（拒绝越界/绝对路径与软硬链接，不经 pnpm，无 24 小时冷却）。
- **权限与可见性**：受众之外的账号看不到条目；`visibility: internal` 仅限内部用户；`enterpriseSso` 数据源安装时须确认授权其 `ssoOrigin`；名称与说明唯一来源于包内 `manifest.json` `locales`。

## 预装与自动更新

由宿主后台驱动（含无界面 CLI 宿主），界面通过订阅 `ftaiDataSources.watch` 实时刷新：

- **检查时机**：宿主启动时、之后每 **6 小时**、以及设置页手动刷新时检查；目录拉取失败 10 分钟后重试；同一时刻至多一次检查。
- **一次性预装**：管理端标记 `preinstalled: true` 且处于受众内的源（未登录时也会预装受众为「所有人」的源），若本机未装且未预装过，自动安装最新可用版本并记入 `FTAI_HOST_HOME/data-sources.json` 的 `preinstalled`（首次自动迁移旧版偏好 `data-sources:provisioned`）。**用户卸载后不再自动装回**；用户手动重装后恢复自动更新。
- **自动更新边界**：仅对标记 `preinstalled` 的已装源自动更新；不降级；若新版本 `ssoOrigin` 变化且不在用户白名单，则停止自动更新并停在「可更新」等用户手动确认（预装与自动更新绝不替用户授权 `ssoOrigin`）。后台安装/更新静默执行，失败仅记日志。
- **固定查询参数**：数据包可通过 http provider 的 `fixedQuery` 声明附加查询参数（如 FtShare 的 `utm_*`），由宿主在每次查询时统一附加，不在宿主按域名硬编码。

## 刻意不做

私有数据源市场、分类/图标/精选/README 与更新说明展示、自建鉴权源。
