//! TS 插件市场：宿主协议的 `tsPlugins.market`。
//!
//! - 目录由服务端按账号、版本与平台算好（`/api/v1/desktop/plugin-market`），经账号插件以登录身份取，令牌不出账号插件；
//!   结果在内存里缓存 [`CACHE_TTL`]，换了登录主体或界面要求刷新时重取。
//! - 每次读都按本机现在装着的插件（插件目录的 lockfile）与本版本实现的契约算出每个插件的状态：用安装门禁的同一套规则
//!   （[`contract_satisfied`] 与组合提供的行）挑出能装的最新可用版本。随应用分发的一方插件同名的条目不列。
//! - 市场只负责挑选、钉版本与展示：安装仍走 `tsPlugins.install`（「全部更新」走 `tsPlugins.installBatch`），带上这里给的精确版本
//!   与完整性哈希。
//! - 详情页的 README：`tsPlugins.marketReadme` 取服务端处理过的那个版本的 README，
//!   不放进目录、也不缓存，只在打开详情时取；`tsPlugins.installedReadme` 读本机装着的包里的 README，不改写相对路径。
//! - 来源由市场管理员标注，原样转给界面，只是展示，不影响安装与权限。

use std::cmp::Ordering;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ftai_framework::Context;
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, FtaiAccount};
use ftai_plugin_packages::{CONTRACT_VERSION, InspectError, contract_satisfied};
use ftai_remote::{Remote, RemoteError};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::packages::Packages;

/// 目录在内存里的缓存时长。
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
/// 取不到目录时的错误码，界面据此提示并给出重试。
const MARKET_UNAVAILABLE: &str = "market_unavailable";
/// 取不到市场上的 README 时的错误码。
const README_UNAVAILABLE: &str = "readme_unavailable";
/// 本机 README 的上限，与服务端读包时的上限一致（产品约束）。
const MAX_README_BYTES: u64 = 256 * 1024;

/// 中英两份文案，键是界面的语言 id。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MarketLocalized {
    #[serde(rename = "zh-CN")]
    pub zh_cn: String,
    #[serde(rename = "en-US")]
    pub en_us: String,
}

/// 分类。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MarketCategory {
    pub id: String,
    pub name: MarketLocalized,
}

/// 市场上的一个版本（服务端下发的样子，加上本机算出的 `compatible`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MarketVersion {
    pub version: String,
    /// 完整性哈希：从市场安装时要求源上的这个版本就是它。
    pub integrity: String,
    /// 插件要求的契约版本范围（`^X.Y.Z`）。
    pub contract: String,
    /// 界面一半引用的应用共享行。
    #[serde(default)]
    pub client_external: Vec<String>,
    /// 有插件后端（会改 Agent 行为）。
    pub host: bool,
    /// 有插件前端（加界面）。
    pub client: bool,
    /// 在 npm 的发布时间（RFC 3339）。
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub release_notes: Option<MarketLocalized>,
    /// 已撤回：只标注，不能再从市场安装。
    #[serde(default)]
    pub withdrawn: bool,
    /// 这个版本有 README，`tsPlugins.marketReadme` 取得到。
    #[serde(default)]
    pub has_readme: bool,
    /// 这个版本在 package.json 里写的 `ftai.capabilities`（原样的字符串，服务端加版本时读下的快照）；没写时为 None。要不要
    /// 声明看契约下限（2.3.0 起），由界面按 `contract` 判断（docs/plugins/capabilities.md）。
    #[serde(default)]
    pub capabilities: Option<Vec<String>>,
    /// 这个版本能装在本版本上：没撤回、契约满足、界面一半引用的行都由本产品组合提供。服务端不给，宿主算。
    #[serde(default)]
    pub compatible: bool,
}

/// 本机看这个插件的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MarketStatus {
    /// 没装，有能装的版本。
    NotInstalled,
    /// 装着，没有更新的能装的版本。
    Installed,
    /// 装着，有更新的能装的版本。
    UpdateAvailable,
    /// 没装，也没有能装在本版本上的版本（需更新应用）。
    Incompatible,
}

/// 插件的来源，由市场管理员标注。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MarketOrigin {
    /// FtAi 开发维护。
    Official,
    /// 社区开发或移植：详情页列出原版仓库与 Fork 仓库，并显示免责声明。
    Community,
}

/// 来源：没给（旧版服务端）或认不出（以后的服务端加了新的取值）时当作没标，不让整份目录解析失败。
fn lenient_origin<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<MarketOrigin>, D::Error> {
    Ok(Option::<Value>::deserialize(deserializer)?
        .and_then(|value| serde_json::from_value(value).ok()))
}

/// 市场上的一个插件：服务端下发的信息，加上本机算出的状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MarketPlugin {
    /// npm 包名，按它对上已装的插件。
    pub package: String,
    pub name: MarketLocalized,
    pub summary: MarketLocalized,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    /// 精选排序，小的在前；不精选时为 null。
    #[serde(default)]
    pub featured: Option<i32>,
    /// 只对内部账号开放。
    #[serde(default)]
    pub internal_only: bool,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub homepage: Option<String>,
    /// package.json 里的仓库。
    #[serde(default)]
    pub repository: Option<String>,
    /// 来源；没标时为 null，界面不标来源，仓库照旧显示 `repository`。
    #[serde(default, deserialize_with = "lenient_origin")]
    pub origin: Option<MarketOrigin>,
    /// 社区插件的原版仓库。
    #[serde(default)]
    pub upstream_repository: Option<String>,
    /// 社区插件的 Fork 仓库；没有 Fork 时为 null。
    #[serde(default)]
    pub fork_repository: Option<String>,
    /// 可用与已撤回的版本，从新到旧。
    pub versions: Vec<MarketVersion>,
    /// 以下由宿主算出。
    #[serde(default = "not_installed")]
    pub status: MarketStatus,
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

/// 反序列化服务端的条目时状态字段的占位，读完马上按本机重算。
fn not_installed() -> MarketStatus {
    MarketStatus::NotInstalled
}

/// `tsPlugins.market` 的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PluginMarket {
    pub categories: Vec<MarketCategory>,
    pub plugins: Vec<MarketPlugin>,
}

/// 登录主体（用户 id 与公司），未登录为 None。
type Subject = Option<(String, Option<String>)>;

/// 上一次取到的目录（状态没算）与它属于的主体。
struct Cached {
    subject: Subject,
    at: Instant,
    market: PluginMarket,
}

/// 目录的缓存。
#[derive(Default)]
struct Market {
    /// 取目录期间也拿着锁：并发的读等同一次请求，不重复取。
    cached: tokio::sync::Mutex<Option<Cached>>,
}

impl Market {
    /// 当前主体的目录：缓存没过期就用缓存，`refresh` 时一定重取。
    async fn catalog(
        &self,
        account: &FtaiAccount,
        refresh: bool,
    ) -> Result<PluginMarket, RemoteError> {
        let subject = account.current_subject();
        let mut cached = self.cached.lock().await;
        if !refresh
            && let Some(hit) = cached
                .as_ref()
                .filter(|hit| hit.subject == subject && hit.at.elapsed() < CACHE_TTL)
        {
            return Ok(hit.market.clone());
        }
        let value = account.desktop_plugin_market().await.map_err(|error| {
            tracing::warn!(
                "plugin market was not fetched: {}: {}",
                error.code,
                error.message
            );
            RemoteError::new(
                MARKET_UNAVAILABLE,
                format!("{}: {}", error.code, error.message),
            )
        })?;
        let market = parse(value).map_err(|error| {
            tracing::warn!("plugin market response is malformed: {error:#}");
            RemoteError::new(MARKET_UNAVAILABLE, format!("{error:#}"))
        })?;
        *cached = Some(Cached {
            subject,
            at: Instant::now(),
            market: market.clone(),
        });
        Ok(market)
    }
}

/// 服务端的响应 `{ categories, plugins }`。形状不对的单个插件或分类跳过并记日志，不连累其余的；整体不是这个形状时报错。
fn parse(value: Value) -> anyhow::Result<PluginMarket> {
    let list = |key: &str| -> anyhow::Result<Vec<Value>> {
        match value.get(key) {
            Some(Value::Array(items)) => Ok(items.clone()),
            _ => anyhow::bail!("response has no {key} list"),
        }
    };
    Ok(PluginMarket {
        categories: list("categories")?
            .into_iter()
            .filter_map(|item| keep(item, "category"))
            .collect(),
        plugins: list("plugins")?
            .into_iter()
            .filter_map(|item| keep(item, "plugin"))
            .collect(),
    })
}

/// 读一个条目；形状不对时跳过并记日志。
fn keep<T: serde::de::DeserializeOwned>(item: Value, kind: &str) -> Option<T> {
    serde_json::from_value(item)
        .inspect_err(|error| tracing::warn!("skipping a malformed market {kind}: {error}"))
        .ok()
}

/// 按 semver 比较版本号；解析不了的排在能解析的后面，彼此按文本比。
fn compare_versions(left: &str, right: &str) -> Ordering {
    match (semver::Version::parse(left), semver::Version::parse(right)) {
        (Ok(left), Ok(right)) => left.cmp(&right),
        (Ok(_), Err(_)) => Ordering::Greater,
        (Err(_), Ok(_)) => Ordering::Less,
        (Err(_), Err(_)) => left.cmp(right),
    }
}

/// 按本机算一个插件的状态。`installed` 是插件目录里装着的版本，`implemented` 是本版本实现的契约版本，`app_rows` 是本产品
/// 组合提供的行。
fn assess(
    mut plugin: MarketPlugin,
    installed: Option<&str>,
    implemented: &str,
    app_rows: &[String],
) -> MarketPlugin {
    for version in &mut plugin.versions {
        version.compatible = !version.withdrawn
            && contract_satisfied(&version.contract, implemented)
            && version
                .client_external
                .iter()
                .all(|row| app_rows.contains(row));
    }
    plugin
        .versions
        .sort_by(|left, right| compare_versions(&right.version, &left.version));
    let target = plugin
        .versions
        .iter()
        .find(|version| version.compatible)
        .map(|version| version.version.clone());
    plugin.installed_withdrawn = installed.is_some_and(|installed| {
        plugin
            .versions
            .iter()
            .any(|version| version.version == installed && version.withdrawn)
    });
    plugin.status = match (installed, &target) {
        (None, Some(_)) => MarketStatus::NotInstalled,
        (None, None) => MarketStatus::Incompatible,
        (Some(installed), Some(target))
            if compare_versions(target, installed) == Ordering::Greater =>
        {
            MarketStatus::UpdateAvailable
        }
        (Some(_), _) => MarketStatus::Installed,
    };
    plugin.installed_version = installed.map(str::to_owned);
    plugin.target_version = target;
    plugin
}

/// 目录加上本机状态：去掉与一方插件同名的条目，按插件目录装着的版本算状态。
async fn with_local_state(
    market: PluginMarket,
    packages: &Packages,
) -> Result<PluginMarket, RemoteError> {
    let installed = packages
        .installer
        .installed_versions()
        .await
        .map_err(RemoteError::internal)?;
    let app_rows = packages.installer.app_rows();
    let plugins = market
        .plugins
        .into_iter()
        .filter(|plugin| !packages.is_bundled_name(&plugin.package))
        .map(|plugin| {
            let version = installed
                .iter()
                .find(|(name, _)| *name == plugin.package)
                .map(|(_, version)| version.clone());
            assess(plugin, version.as_deref(), CONTRACT_VERSION, &app_rows)
        })
        .collect();
    Ok(PluginMarket {
        categories: market.categories,
        plugins,
    })
}

/// 本机装着的包根目录里的 README.md（文件名不分大小写）。没有、超过上限或不是 UTF-8 时为空：只是看不到说明，不算出错。
async fn read_readme(dir: &Path) -> std::io::Result<Option<String>> {
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    while let Some(entry) = entries.next_entry().await? {
        let named = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.eq_ignore_ascii_case("readme.md"));
        if !named || !entry.file_type().await?.is_file() {
            continue;
        }
        let size = entry.metadata().await?.len();
        if size > MAX_README_BYTES {
            tracing::warn!(
                "{} is {size} bytes, over the README limit",
                entry.path().display()
            );
            return Ok(None);
        }
        return Ok(String::from_utf8(tokio::fs::read(entry.path()).await?).ok());
    }
    Ok(None)
}

/// 本机装着的插件的 README。只认插件目录直接安装的包名（lockfile 里的），别的名字不拼路径，免得被用来读任意目录。
async fn installed_readme(packages: &Packages, name: &str) -> Result<Option<String>, RemoteError> {
    let installed = packages
        .installer
        .installed_versions()
        .await
        .map_err(RemoteError::internal)?;
    if !installed.iter().any(|(installed, _)| installed == name) {
        return Ok(None);
    }
    let dir = packages.installer.dir().join("node_modules").join(name);
    read_readme(&dir).await.map_err(RemoteError::internal)
}

/// `tsPlugins.marketReadme` 的参数：市场上的包名与版本。
#[derive(Deserialize)]
struct MarketReadmeParams {
    package: String,
    version: String,
}

/// `tsPlugins.installedReadme` 的参数：本机装着的包名。
#[derive(Deserialize)]
struct InstalledReadmeParams {
    name: String,
}

#[derive(Deserialize)]
struct MarketParams {
    /// 不用缓存，重取目录。
    #[serde(default)]
    refresh: bool,
}

/// `tsPlugins.inspect`：按包名安装之前向源取的发布信息，商店外的插件在安装确认与检查更新里用（docs/plugins/capabilities.md
/// 「按包名安装的强提示」）。取不到的项没有。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PublishedPlugin {
    pub name: String,
    /// 要看的精确版本；只写了包名、范围或标签、或源上没有该版本时没有，下面版本才有的几项也没有。
    pub version: Option<String>,
    /// 源上这个包的 `dist-tags.latest` 最新版本号。
    #[serde(default)]
    pub latest_version: Option<String>,
    /// 发布这个版本的 npm 账号；没有版本时是包的第一个维护者。
    pub publisher: Option<String>,
    /// 这个版本在 npm 的发布时间（RFC 3339）。
    pub published_at: Option<String>,
    /// 这个版本的 `ftai.contract` 与原样的 `ftai.capabilities`。
    pub contract: Option<String>,
    pub capabilities: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct InspectParams {
    name: String,
    #[serde(default)]
    version: Option<String>,
}

/// 宿主协议的 `tsPlugins.market`、`tsPlugins.marketReadme`、`tsPlugins.installedReadme` 与 `tsPlugins.inspect`。账号插件不在时取不到目录
/// （`market_unavailable`）与市场上的 README（`readme_unavailable`）。
pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    packages: &Arc<Packages>,
) -> anyhow::Result<()> {
    let market = Arc::new(Market::default());
    let (home, owned) = (ctx.clone(), packages.clone());
    remote.call(
        ctx,
        "tsPlugins.market",
        move |params: Option<MarketParams>| {
            let (home, packages, market) = (home.clone(), owned.clone(), market.clone());
            async move {
                let account = home.get(FTAI_ACCOUNT).ok_or_else(|| {
                    RemoteError::new(MARKET_UNAVAILABLE, "the account service is not running")
                })?;
                let refresh = params.is_some_and(|params| params.refresh);
                let catalog = market.catalog(&account, refresh).await?;
                with_local_state(catalog, &packages).await
            }
        },
    )?;
    let home = ctx.clone();
    remote.call(
        ctx,
        "tsPlugins.marketReadme",
        move |params: MarketReadmeParams| {
            let home = home.clone();
            async move {
                let account = home.get(FTAI_ACCOUNT).ok_or_else(|| {
                    RemoteError::new(README_UNAVAILABLE, "the account service is not running")
                })?;
                let value = account
                    .desktop_plugin_market_readme(&params.package, &params.version)
                    .await
                    .map_err(|error| {
                        tracing::warn!(
                            "README of {}@{} was not fetched: {}: {}",
                            params.package,
                            params.version,
                            error.code,
                            error.message
                        );
                        RemoteError::new(
                            README_UNAVAILABLE,
                            format!("{}: {}", error.code, error.message),
                        )
                    })?;
                value
                    .get("readme")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| RemoteError::new(README_UNAVAILABLE, "response has no readme"))
            }
        },
    )?;
    let owned = packages.clone();
    remote.call(
        ctx,
        "tsPlugins.installedReadme",
        move |params: InstalledReadmeParams| {
            let packages = owned.clone();
            async move { installed_readme(&packages, &params.name).await }
        },
    )?;
    let owned = packages.clone();
    remote.call(ctx, "tsPlugins.inspect", move |params: InspectParams| {
        let packages = owned.clone();
        async move {
            let published = packages
                .installer
                .inspect(&params.name, params.version.as_deref())
                .await
                .map_err(|error| match error {
                    InspectError::NotFound(name) => RemoteError::new(
                        "package_not_found",
                        format!("package {name} was not found on the registry"),
                    )
                    .with_details(serde_json::json!({ "packages": [name] })),
                    InspectError::AuthRequired(name) => RemoteError::new(
                        "registry_auth_required",
                        format!("authentication required to inspect {name}"),
                    )
                    .with_details(serde_json::json!({ "packages": [name] })),
                    InspectError::RegistryUnreachable(err) => {
                        RemoteError::new("registry_unreachable", format!("{err:#}"))
                    }
                    InspectError::Failed(err) => {
                        RemoteError::new("inspect_failed", format!("{err:#}"))
                    }
                })?;
            Ok::<_, RemoteError>(PublishedPlugin {
                name: params.name,
                version: published.version,
                latest_version: published.latest_version,
                publisher: published.publisher,
                published_at: published.published_at,
                contract: published.contract,
                capabilities: published.capabilities,
            })
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn localized(text: &str) -> Value {
        json!({ "zh-CN": text, "en-US": text })
    }

    fn version(version: &str, contract: &str, external: &[&str], withdrawn: bool) -> Value {
        json!({
            "version": version,
            "integrity": format!("sha512-{version}"),
            "contract": contract,
            "clientExternal": external,
            "host": true,
            "client": !external.is_empty(),
            "publishedAt": null,
            "releaseNotes": null,
            "withdrawn": withdrawn,
        })
    }

    fn served(versions: Vec<Value>) -> MarketPlugin {
        serde_json::from_value(json!({
            "package": "@acme/hello",
            "name": localized("Hello"),
            "summary": localized("Says hello"),
            "details": localized(""),
            "icon": null,
            "category": null,
            "tags": [],
            "featured": null,
            "internalOnly": false,
            "author": null,
            "homepage": null,
            "versions": versions,
        }))
        .unwrap()
    }

    fn rows() -> Vec<String> {
        vec![
            "@ftai/client-react".to_owned(),
            "@ftai/client-app".to_owned(),
        ]
    }

    /// 来源原样转给界面；旧版服务端没给、或给了认不出的取值时当作没标，目录照常解析。
    #[test]
    fn origin_is_optional_and_lenient() {
        let with = |extra: Value| -> MarketPlugin {
            let mut served = serde_json::to_value(served(Vec::new())).unwrap();
            served
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value(served).unwrap()
        };
        let community = with(json!({
            "origin": "community",
            "upstreamRepository": "https://github.com/upstream/hello",
            "forkRepository": "https://github.com/us/hello",
        }));
        assert_eq!(community.origin, Some(MarketOrigin::Community));
        assert_eq!(
            community.upstream_repository.as_deref(),
            Some("https://github.com/upstream/hello")
        );
        assert_eq!(
            community.fork_repository.as_deref(),
            Some("https://github.com/us/hello")
        );
        assert_eq!(
            with(json!({ "origin": "official" })).origin,
            Some(MarketOrigin::Official)
        );
        assert_eq!(served(Vec::new()).origin, None);
        assert_eq!(with(json!({ "origin": "partner" })).origin, None);
        assert_eq!(with(json!({ "origin": 1 })).origin, None);
    }

    #[test]
    fn picks_the_newest_compatible_version() {
        let plugin = served(vec![
            version("1.2.0", "^2.0.0", &["@ftai/client-react"], false),
            version("1.10.0", "^3.0.0", &[], false),
            version("1.9.0", "^2.0.0", &["@ftai/client-vue"], false),
            version("1.3.0", "^2.0.0", &[], true),
        ]);
        let assessed = assess(plugin, None, "2.2.0", &rows());
        let order: Vec<_> = assessed
            .versions
            .iter()
            .map(|v| v.version.as_str())
            .collect();
        assert_eq!(order, ["1.10.0", "1.9.0", "1.3.0", "1.2.0"]);
        let compatible: Vec<_> = assessed.versions.iter().map(|v| v.compatible).collect();
        // 契约太新、引用了组合不提供的行、已撤回的都不能装
        assert_eq!(compatible, [false, false, false, true]);
        assert_eq!(assessed.target_version.as_deref(), Some("1.2.0"));
        assert_eq!(assessed.status, MarketStatus::NotInstalled);
    }

    #[test]
    fn status_follows_the_installed_version() {
        let versions = || {
            vec![
                version("1.1.0", "^2.0.0", &[], false),
                version("1.0.0", "^2.0.0", &[], true),
            ]
        };
        let update = assess(served(versions()), Some("1.0.0"), "2.2.0", &rows());
        assert_eq!(update.status, MarketStatus::UpdateAvailable);
        assert_eq!(update.installed_version.as_deref(), Some("1.0.0"));
        assert!(update.installed_withdrawn);

        let current = assess(served(versions()), Some("1.1.0"), "2.2.0", &rows());
        assert_eq!(current.status, MarketStatus::Installed);
        assert!(!current.installed_withdrawn);

        // 手动装了比市场更新的版本：不提示「更新」到旧版本
        let newer = assess(served(versions()), Some("2.0.0"), "2.2.0", &rows());
        assert_eq!(newer.status, MarketStatus::Installed);

        // 没有能装的版本：没装时需更新应用，装着时照旧是已安装
        let none = assess(served(versions()), None, "3.0.0", &rows());
        assert_eq!(none.status, MarketStatus::Incompatible);
        assert_eq!(none.target_version, None);
        let kept = assess(served(versions()), Some("1.1.0"), "3.0.0", &rows());
        assert_eq!(kept.status, MarketStatus::Installed);
    }

    #[test]
    fn readme_flag_defaults_to_absent() {
        // 旧服务端不发 hasReadme，也还发着已不用的 details：照常解析，当作没有 README
        let mut with_readme = version("1.1.0", "^2.0.0", &[], false);
        with_readme["hasReadme"] = json!(true);
        let plugin = served(vec![with_readme, version("1.0.0", "^2.0.0", &[], false)]);
        let flags: Vec<_> = plugin.versions.iter().map(|v| v.has_readme).collect();
        assert_eq!(flags, [true, false]);
    }

    #[tokio::test]
    async fn reads_the_package_readme() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            read_readme(&dir.path().join("missing")).await.unwrap(),
            None
        );
        assert_eq!(read_readme(dir.path()).await.unwrap(), None);

        // 文件名不分大小写
        std::fs::write(dir.path().join("ReadMe.md"), "# Hello").unwrap();
        assert_eq!(
            read_readme(dir.path()).await.unwrap().as_deref(),
            Some("# Hello")
        );

        // 叫这个名字的目录不算（macOS 的文件名不分大小写，所以放在另一个目录里）
        let folder = tempfile::tempdir().unwrap();
        std::fs::create_dir(folder.path().join("README.md")).unwrap();
        assert_eq!(read_readme(folder.path()).await.unwrap(), None);

        let big = tempfile::tempdir().unwrap();
        std::fs::write(
            big.path().join("README.md"),
            vec![b'a'; MAX_README_BYTES as usize + 1],
        )
        .unwrap();
        assert_eq!(read_readme(big.path()).await.unwrap(), None);

        let binary = tempfile::tempdir().unwrap();
        std::fs::write(binary.path().join("README.md"), [0xff, 0xfe]).unwrap();
        assert_eq!(read_readme(binary.path()).await.unwrap(), None);
    }

    #[test]
    fn malformed_entries_are_skipped() {
        let market = parse(json!({
            "categories": [{ "id": "dev", "name": localized("Dev") }, { "id": 1 }],
            "plugins": [
                serde_json::to_value(served(vec![version("1.0.0", "^2.0.0", &[], false)])).unwrap(),
                { "package": "broken" },
            ],
        }))
        .unwrap();
        assert_eq!(market.categories.len(), 1);
        assert_eq!(market.plugins.len(), 1);
        assert!(parse(json!({ "plugins": [] })).is_err());
    }
}
