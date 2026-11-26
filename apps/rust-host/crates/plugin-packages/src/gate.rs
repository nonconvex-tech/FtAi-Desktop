//! 按 lockfile 核对来源、白名单与契约。顺序与结论同 0.12 门禁：先核对全部包的来源与白名单，不符的一起列出后拒绝，
//! 不再去源上查契约；再逐个取直接安装的包的 package.json 核对契约，「不是为 FtAi 开发的插件」先于「与本版本不兼容」报出。
//! 契约满足的再核对界面一半引用的行都由本产品组合提供（[`Policy::app_rows`]），不提供的最后报出。

use std::collections::HashSet;

use futures::future::{BoxFuture, join_all};
use serde_json::Value;

use crate::capabilities::declared_capabilities;
use crate::contract::{ContractCheck, check_contract, unavailable_rows};
use crate::lockfile::{Direct, Lockfile, Resolution};

/// 本地包文件在插件目录里的位置（[`Policy::local_tarballs`]）：`file:` 之后的路径以它开头。
pub(crate) const TARBALLS: &str = "tarballs";

/// 白名单的一项：审核通过的具体包文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Allowed {
    pub name: String,
    pub version: String,
    pub integrity: String,
}

/// 门禁的策略。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    /// 唯一允许的 npm 源（http(s) 地址，以 `/` 结尾）。
    pub registry: String,
    /// 开启白名单时的白名单；`None` 表示不核对白名单。开启了却拉不到时调用方给空表（一律拒绝），不要给 `None`。
    pub allowlist: Option<Vec<Allowed>>,
    /// 本版本实现的契约版本。
    pub contract: String,
    /// 本产品组合里应用自己的行（宿主组合清单里写明的那一组，如 `@ftai/client-vue`、`@ftai/client-app`）：插件界面一半的
    /// `ftai.client.external` 只能引用其中的行。同一个契约版本的不同组合可以提供不同的行，所以由组合给出，不随契约版本推断。
    pub app_rows: Vec<String>,
    /// 直接安装的插件可以是插件目录 `tarballs/` 里的本地包文件（命令行往 profile 里装外部应用自带的插件包）。只放行插件
    /// 本身：它依赖的包照常只认源上的；要有完整性哈希；开启白名单时照样要在白名单里，本地包文件不在其中，所以一律拒绝。
    pub local_tarballs: bool,
}

impl Policy {
    /// 源地址统一以 `/` 结尾，tarball 地址按前缀比对。只认 http(s)。
    pub fn new(
        registry: &str,
        allowlist: Option<Vec<Allowed>>,
        contract: &str,
        app_rows: Vec<String>,
    ) -> anyhow::Result<Policy> {
        anyhow::ensure!(
            registry.starts_with("https://") || registry.starts_with("http://"),
            "registry must be an http(s) URL"
        );
        let registry = if registry.ends_with('/') {
            registry.to_owned()
        } else {
            format!("{registry}/")
        };
        Ok(Policy {
            registry,
            allowlist,
            contract: contract.to_owned(),
            app_rows,
            local_tarballs: false,
        })
    }
}

/// 取一个直接安装的包的完整 package.json：已装着同一版本的读本地文件（卸载、重装其余插件不必联网），否则向源取；
/// 本地包文件（[`Direct::tarball`]）从包文件里读，不向源取（源上同名同版本的可能是另一个包）。调用时来源已核对过，版本号都在。
pub trait ManifestSource: Send + Sync {
    fn manifest(&self, plugin: &Direct) -> BoxFuture<'_, anyhow::Result<Value>>;
}

/// 门禁的拒绝：稳定的错误码与列出的包，界面据此翻译（同 0.12 的三种前缀，另加组合不提供界面一半所引用的行）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rejection {
    /// 来源或白名单不允许（含策略本身不可用）；列出「包名@版本」或包名。
    NotAllowed { packages: Vec<String> },
    /// 不是为 FtAi 开发的插件（含取不到 package.json 的）；列出「包名@版本」与原因。
    Unsupported { packages: Vec<String> },
    /// 声明了契约范围但本版本不满足；列出「包名@版本」与它要求的范围。
    Incompatible { packages: Vec<(String, String)> },
    /// 契约满足，但界面一半引用了本产品组合不提供的行（如 0.14 撤掉的 `@ftai/client-vue`），要升级到引用现有行的版本；
    /// 列出「包名@版本」与它引用、组合不提供的行。
    ClientUnavailable {
        packages: Vec<(String, Vec<String>)>,
    },
    /// 契约下限不低于 2.3.0、`ftai.capabilities` 写法不对（不是字符串的列表、有不认识的能力名）；列出「包名@版本」与原因。
    InvalidCapabilities { packages: Vec<(String, String)> },
}

impl Rejection {
    pub fn code(&self) -> &'static str {
        match self {
            Rejection::NotAllowed { .. } => "package_not_allowed",
            Rejection::Unsupported { .. } => "plugin_unsupported",
            Rejection::Incompatible { .. } => "plugin_incompatible",
            Rejection::ClientUnavailable { .. } => "plugin_client_unavailable",
            Rejection::InvalidCapabilities { .. } => "plugin_capabilities_invalid",
        }
    }

    /// 列出的包；不兼容的带上它要求的范围。组合不提供行的只有「包名@版本」，行另由 [`Self::rows`] 给出，界面不用拆字符串。
    pub fn packages(&self) -> Vec<String> {
        match self {
            Rejection::NotAllowed { packages } | Rejection::Unsupported { packages } => {
                packages.clone()
            }
            Rejection::Incompatible { packages } | Rejection::InvalidCapabilities { packages } => {
                packages
                    .iter()
                    .map(|(package, detail)| format!("{package} ({detail})"))
                    .collect()
            }
            Rejection::ClientUnavailable { packages } => packages
                .iter()
                .map(|(package, _)| package.clone())
                .collect(),
        }
    }

    /// 组合不提供、被列出的包引用的行：几个包的取并集，去重后排序（输出稳定，与包的顺序无关）；其余拒绝没有。
    pub fn rows(&self) -> Option<Vec<String>> {
        let Rejection::ClientUnavailable { packages } = self else {
            return None;
        };
        let rows: std::collections::BTreeSet<&String> =
            packages.iter().flat_map(|(_, rows)| rows).collect();
        Some(rows.into_iter().cloned().collect())
    }
}

impl std::fmt::Display for Rejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let packages = match self {
            // 给日志看：每个包带上它引用、组合不提供的行
            Rejection::ClientUnavailable { packages } => packages
                .iter()
                .map(|(package, rows)| format!("{package} ({})", rows.join(", ")))
                .collect(),
            _ => self.packages(),
        };
        write!(f, "{}: {}", self.code(), packages.join(", "))
    }
}

impl std::error::Error for Rejection {}

/// 核对通过的直接依赖：包名、版本与它的 package.json（加载插件时用其中的 `ftai.host`）。
#[derive(Debug, Clone, PartialEq)]
pub struct Verified {
    pub name: String,
    pub version: String,
    pub manifest: Value,
}

/// 来源可核对的注册表包：有完整性哈希，没有 git、目录等类型；带 tarball 地址时必须在策略的源下。
fn from_registry(resolution: &Resolution, registry: &str) -> bool {
    resolution.kind.is_none()
        && resolution.integrity.is_some()
        && resolution
            .tarball
            .as_deref()
            .is_none_or(|tarball| tarball.starts_with(registry))
}

/// `file:` 之后的路径是插件目录 `tarballs/` 下的一个 `.tgz`：不能有子目录、不能借 `..` 跳出去。
fn in_tarballs(path: &str) -> bool {
    path.strip_prefix(TARBALLS)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|file| {
            file.ends_with(".tgz") && !file.starts_with('.') && !file.contains(['/', '\\'])
        })
}

/// 放行的本地包文件（[`Policy::local_tarballs`]）：直接安装、在 `tarballs/` 下的插件的键。
fn local_plugins(lockfile: &Lockfile, policy: &Policy) -> HashSet<String> {
    if !policy.local_tarballs {
        return HashSet::new();
    }
    lockfile
        .direct
        .iter()
        .filter(|direct| direct.tarball.as_deref().is_some_and(in_tarballs))
        .filter_map(Direct::id)
        .collect()
}

/// 放行的本地包文件的来源：有完整性哈希，包文件就是键里写的那个。
fn from_local(id: &str, resolution: &Resolution) -> bool {
    let Some((_, path)) = id.rsplit_once("@file:") else {
        return false;
    };
    resolution.kind.is_none()
        && resolution.integrity.is_some()
        && resolution.tarball.as_deref() == Some(format!("file:{path}").as_str())
}

/// 来源与白名单：不符的一起列出。
fn check_sources(lockfile: &Lockfile, policy: &Policy) -> Result<(), Rejection> {
    let local = local_plugins(lockfile, policy);
    let mut rejected: Vec<String> = Vec::new();
    for (id, resolution) in &lockfile.packages {
        let allowed = match &policy.allowlist {
            None => true,
            Some(allowlist) => allowlist.iter().any(|entry| {
                format!("{}@{}", entry.name, entry.version) == *id
                    && resolution.integrity.as_deref() == Some(entry.integrity.as_str())
            }),
        };
        let source = if local.contains(id) {
            from_local(id, resolution)
        } else {
            from_registry(resolution, &policy.registry)
        };
        if !source || !allowed {
            rejected.push(id.clone());
        }
    }
    // 不是普通版本号的直接依赖（link: 不进 packages 表，别名的包名与插件目录里的名字不同）同样按来源拒绝；本地包文件
    // 没放行（策略不许，或不在 `tarballs/` 下）的也是
    rejected.extend(
        lockfile
            .direct
            .iter()
            .filter(|direct| {
                direct.version.is_none()
                    || (direct.tarball.is_some()
                        && !direct.id().is_some_and(|id| local.contains(&id)))
            })
            .map(|direct| direct.name.clone()),
    );
    if rejected.is_empty() {
        Ok(())
    } else {
        Err(Rejection::NotAllowed { packages: rejected })
    }
}

/// 一个直接依赖的契约核对结论。
enum Contract {
    Ok(Verified),
    /// 「包名@版本」，取不到 package.json 时带上原因。
    Unsupported(String),
    /// 「包名@版本」与它要求的范围。
    Incompatible(String, String),
    /// 「包名@版本」与它的界面一半引用、组合不提供的行。
    ClientUnavailable(String, Vec<String>),
    /// 「包名@版本」与能力声明写错的原因。
    InvalidCapabilities(String, String),
}

impl Contract {
    fn rejection(self) -> Result<Verified, Rejection> {
        match self {
            Contract::Ok(plugin) => Ok(plugin),
            Contract::Unsupported(package) => Err(Rejection::Unsupported {
                packages: vec![package],
            }),
            Contract::Incompatible(package, range) => Err(Rejection::Incompatible {
                packages: vec![(package, range)],
            }),
            Contract::ClientUnavailable(package, rows) => Err(Rejection::ClientUnavailable {
                packages: vec![(package, rows)],
            }),
            Contract::InvalidCapabilities(package, reason) => Err(Rejection::InvalidCapabilities {
                packages: vec![(package, reason)],
            }),
        }
    }
}

/// 逐个核对直接依赖的契约，结论按直接依赖的顺序排列（输出稳定）。来源已核对过：直接依赖都有版本。
async fn check_contracts(
    lockfile: &Lockfile,
    policy: &Policy,
    manifests: &dyn ManifestSource,
) -> Vec<(String, Contract)> {
    join_all(lockfile.direct.iter().map(|direct| async move {
        let version = direct.version.clone().unwrap_or_default();
        let label = format!("{}@{version}", direct.name);
        let contract = match manifests.manifest(direct).await {
            // 取不到 package.json 就无法确认，按不支持处理
            Err(error) => Contract::Unsupported(format!("{label} ({error:#})")),
            Ok(manifest) => match check_contract(&manifest, &policy.contract) {
                Err(error) => Contract::Unsupported(format!("{label} ({error:#})")),
                Ok(ContractCheck::Unsupported) => Contract::Unsupported(label),
                Ok(ContractCheck::Incompatible) => {
                    let range = manifest
                        .pointer("/ftai/contract")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    Contract::Incompatible(label, range)
                }
                // 契约满足的再看界面一半引用的行：组合不提供的，界面一半执行不了，整包不装、不加载
                Ok(ContractCheck::Ok) => {
                    let rows = unavailable_rows(&manifest, &policy.app_rows);
                    if !rows.is_empty() {
                        Contract::ClientUnavailable(label, rows)
                    } else if let Err(reason) = declared_capabilities(&manifest) {
                        Contract::InvalidCapabilities(label, reason)
                    } else {
                        Contract::Ok(Verified {
                            name: direct.name.clone(),
                            version,
                            manifest,
                        })
                    }
                }
            },
        };
        (direct.name.clone(), contract)
    }))
    .await
}

/// 安装前核对 pnpm 解析出的 lockfile：全部通过时给出直接依赖与它们的 package.json。
pub async fn verify(
    lockfile: &Lockfile,
    policy: &Policy,
    manifests: &dyn ManifestSource,
) -> Result<Vec<Verified>, Rejection> {
    check_sources(lockfile, policy)?;
    let mut unsupported = Vec::new();
    let mut incompatible = Vec::new();
    let mut client_unavailable = Vec::new();
    let mut invalid_capabilities = Vec::new();
    let mut verified = Vec::new();
    for (_, contract) in check_contracts(lockfile, policy, manifests).await {
        match contract {
            Contract::Ok(plugin) => verified.push(plugin),
            Contract::Unsupported(package) => unsupported.push(package),
            Contract::Incompatible(package, range) => incompatible.push((package, range)),
            Contract::ClientUnavailable(package, rows) => client_unavailable.push((package, rows)),
            Contract::InvalidCapabilities(package, reason) => {
                invalid_capabilities.push((package, reason))
            }
        }
    }
    // 「不是为 FtAi 开发的插件」先于「与本版本不兼容」报出，组合不提供行的、能力声明写错的最后（契约满足的才核对这两项）
    if !unsupported.is_empty() {
        return Err(Rejection::Unsupported {
            packages: unsupported,
        });
    }
    if !incompatible.is_empty() {
        return Err(Rejection::Incompatible {
            packages: incompatible,
        });
    }
    if !client_unavailable.is_empty() {
        return Err(Rejection::ClientUnavailable {
            packages: client_unavailable,
        });
    }
    if !invalid_capabilities.is_empty() {
        return Err(Rejection::InvalidCapabilities {
            packages: invalid_capabilities,
        });
    }
    Ok(verified)
}

/// 启动时对已装插件的再核对。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Rechecked {
    pub verified: Vec<Verified>,
    /// 核对不过、这次不加载的直接依赖：包名与拒绝。
    pub rejected: Vec<(String, Rejection)>,
}

/// 启动时按插件目录的 lockfile 与已装的 package.json 再核对一遍（桌面端升级后契约可能变了）。契约逐个核对，不过的只跳过它
/// 自己；来源不符时整份不加载——安装时核对过的 lockfile 不会出现这种情况，出现了说明插件目录被改过。
pub async fn recheck(
    lockfile: &Lockfile,
    policy: &Policy,
    manifests: &dyn ManifestSource,
) -> Rechecked {
    if let Err(rejection) = check_sources(lockfile, policy) {
        return Rechecked {
            verified: Vec::new(),
            rejected: lockfile
                .direct
                .iter()
                .map(|direct| (direct.name.clone(), rejection.clone()))
                .collect(),
        };
    }
    let mut rechecked = Rechecked {
        verified: Vec::new(),
        rejected: Vec::new(),
    };
    for (name, contract) in check_contracts(lockfile, policy, manifests).await {
        match contract.rejection() {
            Ok(plugin) => rechecked.verified.push(plugin),
            Err(rejection) => rechecked.rejected.push((name, rejection)),
        }
    }
    rechecked
}
