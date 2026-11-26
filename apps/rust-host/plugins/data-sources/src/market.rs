//! 数据源市场（docs/features/data-source-market.md 的「市场与下载规则」）：宿主协议的 `ftaiDataSources.market`。
//!
//! - 目录由服务端按账号、版本与平台算好（`/api/v1/desktop/data-source-market`），经账号插件以登录身份取，令牌不出账号插件；
//!   结果在内存里缓存 [`CACHE_TTL`]，换了登录主体或界面要求刷新时重取。
//! - 每次读都按本机装着的包算出每个源的状态：能装的最新可用版本（没撤回、`minAppVersion` 不高于本版本、协议版本受支持），
//!   以及未安装、已安装、可更新、需更新应用。
//! - 仅内部可见的版本不给外部用户（同已装的源，未知取值按内部处理）；一个版本都不剩的源整条不列。
//! - 安装只按目录走：`installPackage` 只收源 id，装这里算出的那个版本，包名与完整性哈希都取自服务端，不经界面传入。

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use ftai_plugin_ftai_account::FtaiAccount;
use ftai_remote::RemoteError;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

use crate::packages::{DataSourceInstallRequest, DataSourceSummary, SummaryVisibility};
use crate::protocol::{DataSourceLocale, SUPPORTED_PROTOCOL_VERSION, is_safe_source_id};

/// 目录在内存里的缓存时长（产品约束，同 TS 插件市场）。
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
/// 取不到目录时的错误码，界面据此提示并给出重试。
pub const MARKET_UNAVAILABLE: &str = "ftai-data-sources/market-unavailable";
/// 市场上没有这个源，或没有能装的版本。
pub const NOT_IN_MARKET: &str = "ftai-data-sources/not-in-market";

/// 可见范围：只有明确的 `public` 才公开，其余（含以后的新取值）按内部处理。
fn lenient_visibility<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<SummaryVisibility, D::Error> {
    Ok(match Option::<Value>::deserialize(deserializer)? {
        Some(Value::String(value)) if value == "public" => SummaryVisibility::Public,
        _ => SummaryVisibility::Internal,
    })
}

/// 市场上的一个版本（服务端下发的样子，加上本机算出的 `compatible`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceMarketVersion {
    pub version: String,
    /// 完整性哈希：安装时要求下载源上的包就是它。
    pub integrity: String,
    pub protocol_version: u32,
    /// 能装这个版本的最低客户端版本。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub min_app_version: Option<String>,
    #[serde(deserialize_with = "lenient_visibility", default = "internal")]
    pub visibility: SummaryVisibility,
    /// 名称与说明，取自这个版本的 manifest。
    pub locales: BTreeMap<String, DataSourceLocale>,
    /// `enterpriseSso` 源要授权的服务地址（安装确认里列出）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sso_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub item_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size_bytes: Option<u64>,
    /// 在 npm 的发布时间（RFC 3339）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub published_at: Option<String>,
    /// 已撤回：只标注，不能再从市场安装。
    #[serde(default)]
    pub withdrawn: bool,
    /// 能装在本版本上。服务端不给，宿主算。
    #[serde(default)]
    pub compatible: bool,
}

fn internal() -> SummaryVisibility {
    SummaryVisibility::Internal
}

/// 本机看这个源的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DataSourceMarketStatus {
    /// 没装，有能装的版本。
    NotInstalled,
    /// 装着，没有更新的能装的版本。
    Installed,
    /// 装着，有更新的能装的版本。
    UpdateAvailable,
    /// 没装，也没有能装在本版本上的版本（需更新应用）。
    Incompatible,
}

/// 市场上的一个源：服务端下发的信息，加上本机算出的状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceMarketEntry {
    /// 源 id，按它对上已装的源。
    pub id: String,
    /// npm 包名。
    pub package: String,
    /// 可用与已撤回的版本，从新到旧。
    pub versions: Vec<DataSourceMarketVersion>,
    /// 管理端打开了预装：宿主自动安装并保持最新（preinstall.rs）。服务端只在打开时下发。
    #[serde(default)]
    pub preinstalled: bool,
    /// 以下由宿主算出。
    #[serde(default = "not_installed")]
    pub status: DataSourceMarketStatus,
    /// 本机装着的版本；没装时为 null。
    #[serde(default)]
    pub installed_version: Option<String>,
    /// 安装或更新要装的版本：能装的最新可用版本；没有时为 null。
    #[serde(default)]
    pub target_version: Option<String>,
    /// 本机装着的版本在市场上已撤回。
    #[serde(default)]
    pub installed_withdrawn: bool,
}

fn not_installed() -> DataSourceMarketStatus {
    DataSourceMarketStatus::NotInstalled
}

/// `ftaiDataSources.market` 的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DataSourceMarket {
    pub sources: Vec<DataSourceMarketEntry>,
}

/// 登录主体（用户 id 与公司），未登录为 None。
type Subject = Option<(String, Option<String>)>;

struct Cached {
    subject: Subject,
    at: Instant,
    market: DataSourceMarket,
}

/// 目录的缓存。
#[derive(Default)]
pub struct MarketCache {
    /// 取目录期间也拿着锁：并发的读等同一次请求，不重复取。
    cached: tokio::sync::Mutex<Option<Cached>>,
}

impl MarketCache {
    /// 当前主体的目录（状态没算）：缓存没过期就用缓存，`refresh` 时一定重取。
    pub async fn catalog(
        &self,
        account: &FtaiAccount,
        refresh: bool,
    ) -> Result<DataSourceMarket, RemoteError> {
        let subject = account.current_subject();
        let mut cached = self.cached.lock().await;
        if !refresh
            && let Some(hit) = cached
                .as_ref()
                .filter(|hit| hit.subject == subject && hit.at.elapsed() < CACHE_TTL)
        {
            return Ok(hit.market.clone());
        }
        let value = account
            .desktop_data_source_market()
            .await
            .map_err(|error| {
                tracing::warn!(
                    "ftai-data-sources: the market was not fetched: {}: {}",
                    error.code,
                    error.message
                );
                unavailable(format!("{}: {}", error.code, error.message))
            })?;
        let market = parse(value).map_err(|error| {
            tracing::warn!("ftai-data-sources: the market response is malformed: {error:#}");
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
    RemoteError::new(MARKET_UNAVAILABLE, message).with_details(json!({}))
}

/// 服务端的响应 `{ sources }`。形状不对或 id、包名不安全的单个源跳过并记日志，不连累其余的；整体不是这个形状时报错。
pub fn parse(value: Value) -> anyhow::Result<DataSourceMarket> {
    let Some(Value::Array(items)) = value.get("sources") else {
        anyhow::bail!("response has no sources list");
    };
    let sources = items
        .iter()
        .filter_map(|item| {
            serde_json::from_value::<DataSourceMarketEntry>(item.clone())
                .inspect_err(|error| {
                    tracing::warn!("ftai-data-sources: skipping a malformed market source: {error}")
                })
                .ok()
        })
        .filter(|entry| {
            let safe = is_safe_source_id(&entry.id)
                && crate::packages::is_npm_package_name(&entry.package);
            if !safe {
                tracing::warn!(
                    "ftai-data-sources: skipping the market source {:?} ({:?})",
                    entry.id,
                    entry.package
                );
            }
            safe
        })
        .collect();
    Ok(DataSourceMarket { sources })
}

/// 按 semver 比较版本号；解析不了的排在能解析的后面，彼此按文本比（同 TS 插件市场）。
pub fn compare_versions(left: &str, right: &str) -> Ordering {
    match (semver::Version::parse(left), semver::Version::parse(right)) {
        (Ok(left), Ok(right)) => left.cmp(&right),
        (Ok(_), Err(_)) => Ordering::Greater,
        (Err(_), Ok(_)) => Ordering::Less,
        (Err(_), Err(_)) => left.cmp(right),
    }
}

/// 这个版本能不能装在本版本上。不知道本版本（开发与测试的组合没给）时不按 `minAppVersion` 拦，服务端另按版本区间过滤。
fn compatible(version: &DataSourceMarketVersion, app_version: Option<&str>) -> bool {
    let new_enough = match (version.min_app_version.as_deref(), app_version) {
        (Some(min), Some(app)) => compare_versions(app, min) != Ordering::Less,
        _ => true,
    };
    !version.withdrawn && version.protocol_version <= SUPPORTED_PROTOCOL_VERSION && new_enough
}

/// 按本机算一个源的状态；外部用户看不到内部版本，一个版本都不剩时为 None。
fn assess(
    mut entry: DataSourceMarketEntry,
    installed: Option<&str>,
    app_version: Option<&str>,
    allow_internal: bool,
) -> Option<DataSourceMarketEntry> {
    entry
        .versions
        .retain(|version| allow_internal || version.visibility == SummaryVisibility::Public);
    if entry.versions.is_empty() {
        return None;
    }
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
    entry.installed_withdrawn = installed.is_some_and(|installed| {
        entry
            .versions
            .iter()
            .any(|version| version.version == installed && version.withdrawn)
    });
    entry.status = match (installed, &target) {
        (None, Some(_)) => DataSourceMarketStatus::NotInstalled,
        (None, None) => DataSourceMarketStatus::Incompatible,
        (Some(installed), Some(target))
            if compare_versions(target, installed) == Ordering::Greater =>
        {
            DataSourceMarketStatus::UpdateAvailable
        }
        (Some(_), _) => DataSourceMarketStatus::Installed,
    };
    entry.installed_version = installed.map(str::to_owned);
    entry.target_version = target;
    Some(entry)
}

/// 目录加上本机状态：按装着的包算每个源的状态。
pub fn with_local_state(
    market: DataSourceMarket,
    installed: &[DataSourceSummary],
    app_version: Option<&str>,
    allow_internal: bool,
) -> DataSourceMarket {
    let sources = market
        .sources
        .into_iter()
        .filter_map(|entry| {
            let version = installed
                .iter()
                .find(|summary| summary.id == entry.id)
                .map(|summary| summary.version.as_str());
            assess(entry, version, app_version, allow_internal)
        })
        .collect();
    DataSourceMarket { sources }
}

/// 一个源要装的版本：市场上有、算出了能装的版本时给出安装参数，否则为 None。
pub fn install_request(
    market: &DataSourceMarket,
    source_id: &str,
) -> Option<DataSourceInstallRequest> {
    let entry = market.sources.iter().find(|entry| entry.id == source_id)?;
    let target = entry.target_version.as_deref()?;
    let version = entry
        .versions
        .iter()
        .find(|version| version.version == target)?;
    Some(DataSourceInstallRequest {
        source_id: entry.id.clone(),
        package: entry.package.clone(),
        version: version.version.clone(),
        integrity: version.integrity.clone(),
    })
}

/// 没有能装的版本时给界面的错误。
pub fn not_in_market(source_id: &str) -> RemoteError {
    RemoteError::new(
        NOT_IN_MARKET,
        format!("the market has no installable version of `{source_id}`"),
    )
    .with_details(json!({ "sourceId": source_id }))
}
