//! 能力包市场：宿主协议的 `ftaiPacks.market` 与本地状态计算。
//!
//! - 目录由服务端按账号、版本与平台过滤（`GET /api/v1/desktop/pack-market`），经账号插件以可选登录身份取，令牌不出账号插件；
//! - 结果在内存中按登录主体 `(userId, companyId)` 缓存 [`CACHE_TTL`]，切换主体或 `refresh: true` 时强制重取；
//! - 每次读都结合本机已装能力包列表与当前应用版本算出每个条目的兼容版本与状态：
//!   优先匹配 `<name>@market`（市场托管）；其次匹配同名 `@builtin` / `@manual-*`（标为已安装但不标可更新，防止覆盖）；
//!   本机无同名包时按是否存在兼容目标版本判为 `notInstalled` 或 `incompatible`。

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use ftai_plugin_ftai_account::FtaiAccount;
use ftai_remote::RemoteError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

use crate::manifest::{is_valid_segment, is_valid_version};
use crate::store::{BUILTIN_NAMESPACE, InstalledPack, MARKET_NAMESPACE};
use crate::types::PackLocale;

/// 目录在内存中的缓存时长（5 分钟，同 TS 插件市场与数据源市场）。
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
/// 拉取市场目录失败时的稳定错误码。
pub const MARKET_UNAVAILABLE: &str = "ftai-packs/market-unavailable";
/// 市场上不存在该能力包或没有可装的兼容版本。
pub const NOT_IN_MARKET: &str = "ftai-packs/not-in-market";

/// 市场分类（服务端下发，含中英双语名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackMarketCategory {
    pub id: String,
    pub name: BTreeMap<String, String>,
}

/// 市场版本的包体来源：支持 `npm`、`git` 与 `url`（HTTPS Zip）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PackMarketSource {
    Npm {
        package: String,
        integrity: String,
    },
    Git {
        url: String,
        #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reference: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        subpath: Option<String>,
    },
    Url {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        sha256: Option<String>,
    },
}

/// 市场版本的能力预览。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackMarketCapabilities {
    #[serde(default)]
    pub skills: u32,
    #[serde(default)]
    pub mcp_servers: u32,
    #[serde(default)]
    pub apps: u32,
    #[serde(default)]
    pub hooks: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_server_names: Vec<String>,
    /// 该版本是否声明了任何 `stdio` 类型 MCP 服务器（预装硬约束校验用）。
    #[serde(default)]
    pub has_stdio_mcp: bool,
}

/// 市场上的一个能力包版本（服务端下发字段 + 宿主算出的 `compatible`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackMarketVersion {
    pub version: String,
    pub source: PackMarketSource,
    /// 能装这个版本的最低客户端版本。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub min_app_version: Option<String>,
    #[serde(default)]
    pub capabilities: PackMarketCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub published_at: Option<String>,
    /// 已撤回：只标注，不能再从市场新装。
    #[serde(default)]
    pub withdrawn: bool,
    /// 当前客户端版本能否安装该版本（服务端不给，宿主算）。
    #[serde(default)]
    pub compatible: bool,
}

/// 本机看这个市场能力包的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PackMarketStatus {
    /// 未安装，且有可装的兼容版本。
    NotInstalled,
    /// 已安装（市场托管且已是最新兼容版本，或存在同名手动/内置包）。
    Installed,
    /// 已由市场安装（`<name>@market`），且存在更新的兼容版本。
    UpdateAvailable,
    /// 未安装，且没有兼容当前应用版本的可用版本（需更新应用）。
    Incompatible,
}

/// 命中的本机已安装同名能力包的归属范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum InstalledPackScope {
    Market,
    Manual,
    Builtin,
}

/// 市场上的一个能力包条目：服务端下发的展示元数据与版本列表，加上宿主算出的本机状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackMarketEntry {
    pub name: String,
    #[serde(default)]
    pub locales: BTreeMap<String, PackLocale>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub homepage: Option<String>,
    /// 管理端开启了预装（服务端未开启时可省略，默认 false）。
    #[serde(default)]
    pub preinstalled: bool,
    /// 管理端标记为精选（服务端未开启时可省略，默认 false）。
    #[serde(default)]
    pub featured: bool,
    /// 可用与已撤回的版本，宿主计算后会按 semver 从新到旧排序。
    pub versions: Vec<PackMarketVersion>,
    // ── 以下由宿主结合本机已装能力包算出 ──
    #[serde(default = "not_installed")]
    pub status: PackMarketStatus,
    /// 是否由官方市场托管（即本机装的是 `<name>@market`）。
    #[serde(default)]
    pub managed_by_market: bool,
    /// 命中的本机能力包 id（`<name>@market`、`<name>@builtin` 或 `<name>@manual-*`）。
    #[serde(default)]
    pub installed_id: Option<String>,
    /// 命中的本机能力包归属范围。
    #[serde(default)]
    pub installed_scope: Option<InstalledPackScope>,
    /// 命中的本机能力包版本。
    #[serde(default)]
    pub installed_version: Option<String>,
    /// 安装或更新将要安装的目标版本（最新兼容可用版本）；无可用版本时为 null。
    #[serde(default)]
    pub target_version: Option<String>,
    /// 已由市场安装的版本在市场目录中是否已撤回。
    #[serde(default)]
    pub installed_withdrawn: bool,
}

fn not_installed() -> PackMarketStatus {
    PackMarketStatus::NotInstalled
}

/// `ftaiPacks.market` 的返回结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackMarket {
    pub categories: Vec<PackMarketCategory>,
    pub packs: Vec<PackMarketEntry>,
}

/// 登录主体（用户 id 与公司 id），未登录为 None。
type Subject = Option<(String, Option<String>)>;

struct Cached {
    subject: Subject,
    at: Instant,
    market: PackMarket,
}

/// 市场目录缓存：按登录主体隔离，持锁期间并发读取复用同一次请求。
#[derive(Default)]
pub struct MarketCache {
    cached: tokio::sync::Mutex<Option<Cached>>,
}

impl MarketCache {
    /// 获取当前主体的市场目录（不含本机状态）；缓存未过期直接复用，`refresh` 时强制重取。
    pub async fn catalog(
        &self,
        account: &FtaiAccount,
        refresh: bool,
    ) -> Result<PackMarket, RemoteError> {
        let subject = account.current_subject();
        let mut cached = self.cached.lock().await;
        if !refresh
            && let Some(hit) = cached
                .as_ref()
                .filter(|hit| hit.subject == subject && hit.at.elapsed() < CACHE_TTL)
        {
            return Ok(hit.market.clone());
        }
        let value = account.desktop_pack_market().await.map_err(|error| {
            tracing::warn!(
                "ftai-packs: the market was not fetched: {}: {}",
                error.code,
                error.message
            );
            unavailable(format!("{}: {}", error.code, error.message))
        })?;
        let market = parse(value).map_err(|error| {
            tracing::warn!("ftai-packs: the market response is malformed: {error:#}");
            unavailable(format!("{error:#}"))
        })?;
        *cached = Some(Cached {
            subject,
            at: Instant::now(),
            market: market.clone(),
        });
        Ok(market)
    }
}

pub fn unavailable(message: String) -> RemoteError {
    RemoteError::new(MARKET_UNAVAILABLE, &message).with_details(json!({ "message": message }))
}

pub fn not_in_market(name: &str) -> RemoteError {
    RemoteError::new(
        NOT_IN_MARKET,
        format!("the market has no installable version of `{name}`"),
    )
    .with_details(json!({ "name": name }))
}

/// 解析服务端响应 `{ categories?, packs }`；单个畸形条目或非法 `name` 记告警并跳过，整体缺少 `packs` 数组时报错。
pub fn parse(value: Value) -> anyhow::Result<PackMarket> {
    let Some(Value::Array(items)) = value.get("packs") else {
        anyhow::bail!("response has no packs list");
    };
    let categories = value
        .get("categories")
        .and_then(Value::as_array)
        .map(|raw_categories| {
            raw_categories
                .iter()
                .filter_map(|item| {
                    serde_json::from_value::<PackMarketCategory>(item.clone())
                        .inspect_err(|error| {
                            tracing::warn!(
                                "ftai-packs: skipping a malformed market category: {error}"
                            )
                        })
                        .ok()
                })
                .filter(|category| !category.id.trim().is_empty())
                .collect()
        })
        .unwrap_or_default();

    let packs = items
        .iter()
        .filter_map(|item| {
            serde_json::from_value::<PackMarketEntry>(item.clone())
                .inspect_err(|error| {
                    tracing::warn!("ftai-packs: skipping a malformed market pack: {error}")
                })
                .ok()
        })
        .filter_map(|mut entry| {
            if !is_valid_segment(&entry.name) {
                tracing::warn!(
                    "ftai-packs: skipping market pack with invalid name {:?}",
                    entry.name
                );
                return None;
            }
            entry
                .versions
                .retain(|version| is_valid_version(&version.version));
            if entry.versions.is_empty() {
                tracing::warn!(
                    "ftai-packs: skipping market pack {:?} with no valid versions",
                    entry.name
                );
                return None;
            }
            Some(entry)
        })
        .collect();

    Ok(PackMarket { categories, packs })
}

/// 按 semver 比较版本号；无法解析的排在合法 semver 之后，彼此按字典序比较（同数据源市场与 TS 插件市场）。
pub fn compare_versions(left: &str, right: &str) -> Ordering {
    match (semver::Version::parse(left), semver::Version::parse(right)) {
        (Ok(left), Ok(right)) => left.cmp(&right),
        (Ok(_), Err(_)) => Ordering::Greater,
        (Err(_), Ok(_)) => Ordering::Less,
        (Err(_), Err(_)) => left.cmp(right),
    }
}

/// 版本是否兼容当前客户端版本；开发/测试未给 `app_version` 时不按 `minAppVersion` 拦截。
fn compatible(version: &PackMarketVersion, app_version: Option<&str>) -> bool {
    let new_enough = match (version.min_app_version.as_deref(), app_version) {
        (Some(min), Some(app)) => compare_versions(app, min) != Ordering::Less,
        _ => true,
    };
    !version.withdrawn && new_enough
}

/// 结合本机已装能力包与当前客户端版本，算出每个市场条目的本地状态与目标版本。
pub fn with_local_state(
    market: PackMarket,
    installed: &[InstalledPack],
    app_version: Option<&str>,
) -> PackMarket {
    let packs = market
        .packs
        .into_iter()
        .map(|mut entry| {
            for version in &mut entry.versions {
                version.compatible = compatible(version, app_version);
            }
            entry
                .versions
                .sort_by(|left, right| compare_versions(&right.version, &left.version));
            let target = entry
                .versions
                .iter()
                .find(|version| version.compatible)
                .map(|version| version.version.clone());

            // 本地匹配优先级：1. `<name>@market`；2. `<name>@builtin`；3. 第一个 `<name>@manual-*`
            let market_pack = installed
                .iter()
                .find(|pack| pack.name == entry.name && pack.namespace == MARKET_NAMESPACE);
            if let Some(pack) = market_pack {
                entry.managed_by_market = true;
                entry.installed_id = Some(pack.id.clone());
                entry.installed_scope = Some(InstalledPackScope::Market);
                entry.installed_version = Some(pack.version.clone());
                entry.installed_withdrawn = entry
                    .versions
                    .iter()
                    .any(|version| version.version == pack.version && version.withdrawn);
                entry.status = match &target {
                    Some(target_ver)
                        if compare_versions(target_ver, &pack.version) == Ordering::Greater =>
                    {
                        PackMarketStatus::UpdateAvailable
                    }
                    _ => PackMarketStatus::Installed,
                };
            } else if let Some(pack) = installed
                .iter()
                .find(|pack| pack.name == entry.name && pack.namespace == BUILTIN_NAMESPACE)
                .or_else(|| installed.iter().find(|pack| pack.name == entry.name))
            {
                entry.managed_by_market = false;
                entry.installed_id = Some(pack.id.clone());
                entry.installed_scope = Some(if pack.namespace == BUILTIN_NAMESPACE {
                    InstalledPackScope::Builtin
                } else {
                    InstalledPackScope::Manual
                });
                entry.installed_version = Some(pack.version.clone());
                entry.installed_withdrawn = false;
                // 非市场托管的同名包一律标为已安装，不标可更新，防止误导或覆盖用户手动/内置包
                entry.status = PackMarketStatus::Installed;
            } else {
                entry.managed_by_market = false;
                entry.installed_id = None;
                entry.installed_scope = None;
                entry.installed_version = None;
                entry.installed_withdrawn = false;
                entry.status = if target.is_some() {
                    PackMarketStatus::NotInstalled
                } else {
                    PackMarketStatus::Incompatible
                };
            }

            entry.target_version = target;
            entry
        })
        .collect();

    PackMarket {
        categories: market.categories,
        packs,
    }
}

/// 查出市场条目要安装的目标版本（最新兼容可用版本）。
pub fn target_version<'a>(market: &'a PackMarket, name: &str) -> Option<&'a PackMarketVersion> {
    let entry = market.packs.iter().find(|entry| entry.name == name)?;
    let target = entry.target_version.as_deref()?;
    entry
        .versions
        .iter()
        .find(|version| version.version == target)
}
