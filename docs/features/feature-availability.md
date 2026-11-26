# 功能的远程开关

管理端通过配置中心键 `desktop:features:availability` 远程控制一方受管控功能的可见性与可用性，无需发版即可按账号、平台或版本放量或止损。实现位于 `apps/rust-host/crates/plugin-host/src/availability.rs`、`stores/react/feature-availability.ts` 与 `composables/react/useFeatureAvailability.ts`。

## 管控范围与规则

- **受管控功能**：在宿主清单（`crates/host/src/lib.rs`）中标为 `gated` 的一方连接类功能（如远程控制；宿主扩展 `HostExtensions` 加入的行同样适用）。内置常开功能与用户安装的第三方插件不受此开关管控。
- **可用判定（服务端 `GET /api/v1/desktop/features` 计算）**：同时满足 `enabled === true`、`platforms` 为空或包含当前平台（`darwin`/`win32`）、客户端 semver 落在 `[min_version, max_version]` 内、且账号满足 `audience`（`all`/`internal`/`external`/`none`）或在 `user_ids` 白名单中。未登录时仅 `audience: "all"` 可能可用；配置中缺少条目的受管控功能默认不可用。
- **「内部」标记**：服务端对 `audience === "internal"` 返回 `internal_only: true`，界面仅向内部用户显示对应标记。

## 桌面端缓存与生效不变量

- **拉取频率**：宿主启动、登录、退出、切换公司时各拉一次，之后每 **15 分钟**轮询一次。
- **本地缓存与失败兜底**：缓存最近一个账号的结果于 `FTAI_HOST_HOME/plugins/availability.json`。拉取失败或离线时沿用同账号上次缓存；全新数据目录首次启动或切换账号在拉到新结果前，所有受管控功能默认不可用。
- **彻底停用且不覆盖用户开关**：远程判定不可用时，整行（入口、功能页、设置页、核心插件与双向远程控制连接）当场撤下，且不出现在「功能与插件」页；但状态独立于 `disabled.json`，远程恢复后还原用户原有的本机功能开关状态。
- **安全定位**：客户端侧开关仅用于灰度与体验管控，不作为对抗本地篡改的安全边界。
