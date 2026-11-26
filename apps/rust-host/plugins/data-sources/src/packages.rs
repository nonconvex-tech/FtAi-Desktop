//! 已安装的数据源包，照 0.12 的 packages.ts（翻译自旧版 `package.rs`、`store.rs` 与 app-server 的 `data_sources_processor.rs`）。
//!
//! 包落在 `$FTAI_HOME/data-sources/<id>/`（manifest.json + catalog.json + docs/ + schemas/），与旧版共用；只按 sourceId 访问，
//! 不接受原始路径。每次调用直读磁盘：包体量小、更新走整目录替换，不做运行时缓存以保证行为可预测。本地变更（清扫、解包替换、
//! 卸载）与读取互斥，下载阶段不持锁。
//!
//! 带 `TS` 的类型经 remote 交给界面，界面的类型由它们生成（tests/typescript.rs）。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_install_source::extract_npm_tarball;
use ftai_install_source::market::{MarketDownloadError, market_download};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha512};
use ts_rs::TS;

use crate::protocol::{
    DataSourceAuth, DataSourceCatalog, DataSourceCatalogNode, DataSourceItemNode, DataSourceLocale,
    DataSourceManifest, DataSourceSelection, DataSourceVisibility, SUPPORTED_PROTOCOL_VERSION,
    count_items, http_provider_of, is_safe_source_id, parse_catalog,
    parse_manifest_with_sso_aliases,
};

/// 单个文档或 schema 的读取上限：超出截断而不是报错，模型仍能读到前半段。
pub const MAX_PACKAGE_FILE_BYTES: usize = 64 * 1024;
/// npm 包的下载上限；数据源包压缩后 MB 级。
const MAX_PACKAGE_BYTES: usize = 64 * 1024 * 1024;
const INSTALL_TIMEOUT: Duration = Duration::from_secs(120);

/// 包读取或安装失败的分类，服务层据此给出稳定错误码；`message` 供日志与运行时告警。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackageErrorKind {
    InvalidArgument,
    NotFound,
    ManifestInvalid,
    CatalogInvalid,
    UnsupportedProtocol(u32),
    PackageInvalid,
    DownloadFailed,
    IntegrityMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageError {
    pub kind: PackageErrorKind,
    pub message: String,
}

impl PackageError {
    fn new(kind: PackageErrorKind, message: impl Into<String>) -> PackageError {
        PackageError {
            kind,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for PackageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

fn unsupported_protocol(version: u32) -> PackageError {
    PackageError::new(
        PackageErrorKind::UnsupportedProtocol(version),
        format!("package protocol version {version} requires a newer app version"),
    )
}

/// catalog 引用的路径必须是包内相对路径：拒绝绝对路径、`..` 与盘符前缀（两种分隔符都认，Windows 上也一样拦得住）。
/// 包在安装时也做过同样校验，读的时候再守一道，以防目录被手工篡改。
pub fn package_relative_segments(rel_path: &str) -> Option<Vec<String>> {
    let bytes = rel_path.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if rel_path.starts_with('/')
        || rel_path.starts_with('\\')
        || drive
        || Path::new(rel_path).is_absolute()
    {
        return None;
    }
    let segments: Vec<String> = rel_path
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .map(str::to_owned)
        .collect();
    (!segments.iter().any(|segment| segment == "..")).then_some(segments)
}

fn join_segments(dir: &Path, segments: &[String]) -> PathBuf {
    segments
        .iter()
        .fold(dir.to_path_buf(), |path, segment| path.join(segment))
}

fn read_json(path: &Path, label: &str, kind: PackageErrorKind) -> Result<Value, PackageError> {
    let text = std::fs::read_to_string(path).map_err(|error| {
        PackageError::new(kind.clone(), format!("failed to read {label}: {error}"))
    })?;
    serde_json::from_str(&text)
        .map_err(|error| PackageError::new(kind, format!("failed to parse {label}: {error}")))
}

pub fn read_manifest(dir: &Path) -> Result<DataSourceManifest, PackageError> {
    read_manifest_with_sso_aliases(dir, &[])
}

pub fn read_manifest_with_sso_aliases(
    dir: &Path,
    sso_aliases: &[&str],
) -> Result<DataSourceManifest, PackageError> {
    let raw = read_json(
        &dir.join("manifest.json"),
        "manifest.json",
        PackageErrorKind::ManifestInvalid,
    )?;
    parse_manifest_with_sso_aliases(&raw, sso_aliases).map_err(|error| {
        PackageError::new(
            PackageErrorKind::ManifestInvalid,
            format!("failed to parse manifest.json: {error}"),
        )
    })
}

pub fn read_catalog(dir: &Path) -> Result<DataSourceCatalog, PackageError> {
    let raw = read_json(
        &dir.join("catalog.json"),
        "catalog.json",
        PackageErrorKind::CatalogInvalid,
    )?;
    parse_catalog(&raw).map_err(|error| {
        PackageError::new(
            PackageErrorKind::CatalogInvalid,
            format!("failed to parse catalog.json: {error}"),
        )
    })
}

/// 读一个已安装包。manifest.id 必须与目录名一致；协议版本不受支持时 catalog 格式不可假设，不解析，只留 manifest 供界面提示升级。
pub fn read_installed(
    dir: &Path,
    source_id: &str,
) -> Result<(DataSourceManifest, Option<DataSourceCatalog>), PackageError> {
    read_installed_with_sso_aliases(dir, source_id, &[])
}

pub fn read_installed_with_sso_aliases(
    dir: &Path,
    source_id: &str,
    sso_aliases: &[&str],
) -> Result<(DataSourceManifest, Option<DataSourceCatalog>), PackageError> {
    let manifest = read_manifest_with_sso_aliases(dir, sso_aliases)?;
    if manifest.id != source_id {
        return Err(PackageError::new(
            PackageErrorKind::ManifestInvalid,
            format!(
                "manifest id `{}` does not match directory `{source_id}`",
                manifest.id
            ),
        ));
    }
    if manifest.protocol_version > SUPPORTED_PROTOCOL_VERSION {
        return Ok((manifest, None));
    }
    let catalog = read_catalog(dir)?;
    Ok((manifest, Some(catalog)))
}

/// 引用必须是包内相对路径，且指向普通文件（不跟随符号链接）。
fn require_file(dir: &Path, rel_path: &str, label: &str) -> Result<(), PackageError> {
    let invalid = |message: String| PackageError::new(PackageErrorKind::PackageInvalid, message);
    let segments = package_relative_segments(rel_path)
        .ok_or_else(|| invalid(format!("{label} `{rel_path}` escapes the package")))?;
    let metadata = std::fs::symlink_metadata(join_segments(dir, &segments))
        .map_err(|_| invalid(format!("{label} `{rel_path}` is missing from the package")))?;
    if !metadata.is_file() {
        return Err(invalid(format!(
            "{label} `{rel_path}` is not a regular file"
        )));
    }
    Ok(())
}

fn check_referenced_files(dir: &Path, nodes: &[DataSourceCatalogNode]) -> Result<(), PackageError> {
    for node in nodes {
        match node {
            DataSourceCatalogNode::Category(category) => {
                check_referenced_files(dir, &category.children)?
            }
            DataSourceCatalogNode::Item(item) => {
                require_file(dir, &item.doc_path, "docPath")?;
                if let Some(path) = &item.request_schema_path {
                    require_file(dir, path, "requestSchemaPath")?;
                }
                if let Some(path) = &item.response_schema_path {
                    require_file(dir, path, "responseSchemaPath")?;
                }
            }
        }
    }
    Ok(())
}

/// 安装前的结构校验（协议 §10）：manifest 与市场条目一致（防止索引与包错位或被替换）、协议版本受支持、引用的文件都是包内的
/// 普通文件。
pub fn validate_package(
    dir: &Path,
    expected_id: &str,
    expected_version: &str,
) -> Result<(), PackageError> {
    validate_package_with_sso_aliases(dir, expected_id, expected_version, &[])
}

pub fn validate_package_with_sso_aliases(
    dir: &Path,
    expected_id: &str,
    expected_version: &str,
    sso_aliases: &[&str],
) -> Result<(), PackageError> {
    let manifest = read_manifest_with_sso_aliases(dir, sso_aliases)?;
    let invalid = |message: String| PackageError::new(PackageErrorKind::PackageInvalid, message);
    if manifest.id != expected_id {
        return Err(invalid(format!(
            "manifest id `{}` does not match market entry `{expected_id}`",
            manifest.id
        )));
    }
    if manifest.version != expected_version {
        return Err(invalid(format!(
            "manifest version `{}` does not match market entry `{expected_version}`",
            manifest.version
        )));
    }
    if manifest.protocol_version > SUPPORTED_PROTOCOL_VERSION {
        return Err(unsupported_protocol(manifest.protocol_version));
    }
    check_referenced_files(dir, &read_catalog(dir)?.roots)
}

/// http provider `baseUrl` 的规范 origin：`enterpriseSso` 源查询前必须命中 SSO 授权名单的那一项，与查询时的判定同一口径。
pub fn sso_origin(manifest: &DataSourceManifest) -> Option<String> {
    let provider = http_provider_of(manifest)?;
    let url = url::Url::parse(&provider.base_url).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// manifest `auth` 的界面视图。未知形态（含 headers 的字段名为空）归为 `unsupported`：静态内容照常可用，凭据配置需要新版本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DataSourceAuthDeclaration {
    None,
    /// `optional` 为 true 时上游允许无凭据调用（免费额度），未配置不算缺失。
    BearerToken {
        optional: bool,
    },
    Headers {
        names: Vec<String>,
        optional: bool,
    },
    /// 用宿主持有的 SSO 身份；`origin` 是查询前必须命中 SSO 授权名单的那一项，没有合法的 http provider 时缺省。
    EnterpriseSso {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        origin: Option<String>,
    },
    Unsupported,
}

fn auth_declaration(manifest: &DataSourceManifest) -> DataSourceAuthDeclaration {
    match &manifest.auth {
        DataSourceAuth::None => DataSourceAuthDeclaration::None,
        DataSourceAuth::BearerToken { optional } => DataSourceAuthDeclaration::BearerToken {
            optional: *optional,
        },
        // 字段名为空的声明无从填写，交由新版本处理
        DataSourceAuth::Headers { names, optional }
            if !names.is_empty() && names.iter().all(|name| !name.is_empty()) =>
        {
            DataSourceAuthDeclaration::Headers {
                names: names.clone(),
                optional: *optional,
            }
        }
        DataSourceAuth::Headers { .. } | DataSourceAuth::Unsupported(_) => {
            DataSourceAuthDeclaration::Unsupported
        }
        DataSourceAuth::EnterpriseSso => DataSourceAuthDeclaration::EnterpriseSso {
            origin: sso_origin(manifest),
        },
    }
}

/// 摘要里的可见范围：只有明确的 public（含缺省）才算公开，未知取值宁可少露、归并为 internal。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SummaryVisibility {
    Public,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceCategorySummary {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    pub item_count: usize,
}

/// 已安装包的摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceSummary {
    pub id: String,
    pub version: String,
    pub protocol_version: u32,
    /// 当前客户端能否解析该包；false 时界面提示升级，且不解析 catalog。
    pub supported: bool,
    /// 按 manifest 里的顺序输出（界面在首选语言都没有时取第一个）。
    #[serde(with = "ordered_locales")]
    #[ts(as = "std::collections::HashMap<String, DataSourceLocale>")]
    pub locales: Vec<(String, DataSourceLocale)>,
    pub auth: DataSourceAuthDeclaration,
    pub visibility: SummaryVisibility,
    /// 一级分类概要；不受支持的包恒为空。
    pub categories: Vec<DataSourceCategorySummary>,
    /// 顶层直接挂的叶子条目数（不属于任何一级分类，仅整源勾选可见）。
    pub top_level_item_count: usize,
    pub total_item_count: usize,
}

/// 语言表按 manifest 的顺序写成 JSON 对象：标准库的映射会重排或打乱键序，这里直接逐项写出。
mod ordered_locales {
    use serde::Serializer;

    use crate::protocol::DataSourceLocale;

    pub fn serialize<S: Serializer>(
        locales: &[(String, DataSourceLocale)],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.collect_map(locales.iter().map(|(tag, locale)| (tag, locale)))
    }
}

/// 一个已安装包的摘要与完整目录树。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct DataSourceCatalogView {
    pub source: DataSourceSummary,
    pub catalog: DataSourceCatalog,
}

/// 已安装包的摘要。
pub fn summarize(
    manifest: &DataSourceManifest,
    catalog: Option<&DataSourceCatalog>,
) -> DataSourceSummary {
    let roots: &[DataSourceCatalogNode] = catalog.map_or(&[], |catalog| &catalog.roots);
    let categories = roots
        .iter()
        .filter_map(|node| match node {
            DataSourceCatalogNode::Category(category) => Some(DataSourceCategorySummary {
                id: category.id.clone(),
                title: category.title.clone(),
                description: category.description.clone(),
                item_count: count_items(&category.children),
            }),
            DataSourceCatalogNode::Item(_) => None,
        })
        .collect();
    DataSourceSummary {
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        protocol_version: manifest.protocol_version,
        supported: manifest.protocol_version <= SUPPORTED_PROTOCOL_VERSION,
        locales: manifest.locales.clone(),
        auth: auth_declaration(manifest),
        visibility: if manifest.visibility == DataSourceVisibility::Public {
            SummaryVisibility::Public
        } else {
            SummaryVisibility::Internal
        },
        categories,
        top_level_item_count: roots
            .iter()
            .filter(|node| matches!(node, DataSourceCatalogNode::Item(_)))
            .count(),
        total_item_count: count_items(roots),
    }
}

/// 按会话勾选裁剪后的一个包。
#[derive(Debug, Clone)]
pub struct LoadedSource {
    pub dir: PathBuf,
    pub manifest: DataSourceManifest,
    pub visible_roots: Vec<DataSourceCatalogNode>,
}

impl LoadedSource {
    /// 在可见子树内按 id 找条目（叶子）。
    pub fn find_item(&self, node_id: &str) -> Option<&DataSourceItemNode> {
        fn walk<'a>(
            nodes: &'a [DataSourceCatalogNode],
            id: &str,
        ) -> Option<&'a DataSourceItemNode> {
            nodes.iter().find_map(|node| match node {
                DataSourceCatalogNode::Item(item) => (item.id == id).then_some(item),
                DataSourceCatalogNode::Category(category) => walk(&category.children, id),
            })
        }
        walk(&self.visible_roots, node_id)
    }

    /// 在可见子树内按 id 找分类，返回它的直接子节点。
    pub fn find_category_children(&self, category_id: &str) -> Option<&[DataSourceCatalogNode]> {
        fn walk<'a>(
            nodes: &'a [DataSourceCatalogNode],
            id: &str,
        ) -> Option<&'a [DataSourceCatalogNode]> {
            nodes.iter().find_map(|node| match node {
                DataSourceCatalogNode::Item(_) => None,
                DataSourceCatalogNode::Category(category) if category.id == id => {
                    Some(category.children.as_slice())
                }
                DataSourceCatalogNode::Category(category) => walk(&category.children, id),
            })
        }
        walk(&self.visible_roots, category_id)
    }

    /// 读包内相对路径引用的文件，超过上限时在 UTF-8 字符边界截断。越界或读不到时的说明直接给模型。
    pub fn read_package_file(&self, rel_path: &str) -> Result<(String, bool), String> {
        let segments = package_relative_segments(rel_path)
            .ok_or_else(|| format!("package path `{rel_path}` escapes the package"))?;
        let bytes = std::fs::read(join_segments(&self.dir, &segments))
            .map_err(|error| format!("failed to read package file `{rel_path}`: {error}"))?;
        let truncated = bytes.len() > MAX_PACKAGE_FILE_BYTES;
        let mut end = if truncated {
            MAX_PACKAGE_FILE_BYTES
        } else {
            bytes.len()
        };
        // 截断点落在多字节字符中间时往前退到字符起点（续字节是 10xxxxxx）
        if truncated {
            while end > 0 && bytes[end] & 0b1100_0000 == 0b1000_0000 {
                end -= 1;
            }
        }
        Ok((
            String::from_utf8_lossy(&bytes[..end]).into_owned(),
            truncated,
        ))
    }
}

/// 设置页对一个源的启用状态：停用的源与分类不出现在数据菜单里，模型也看不到。没有记录时为启用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceEnablement {
    pub enabled: bool,
    pub disabled_category_ids: Vec<String>,
}

impl Default for DataSourceEnablement {
    fn default() -> DataSourceEnablement {
        DataSourceEnablement {
            enabled: true,
            disabled_category_ids: Vec::new(),
        }
    }
}

/// 加载会话勾选时要遵守的设置：每个源的启用状态，以及当前用户能不能看到仅内部可见的源。
pub struct SelectionPolicy {
    pub enablement: std::collections::HashMap<String, DataSourceEnablement>,
    pub allow_internal: bool,
}

impl SelectionPolicy {
    fn enablement_of(&self, source_id: &str) -> DataSourceEnablement {
        self.enablement.get(source_id).cloned().unwrap_or_default()
    }
}

/// 一个源按勾选与启用状态看得到哪些一级分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effective {
    /// 整源（含顶层条目）。
    Whole,
    Categories(Vec<String>),
    /// 这个源不参与。
    Hidden,
}

/// 会话勾选与设置页启用状态的交集（同旧版界面的 `selectionForSource` 与 `sanitizeSessionSelections`）。
pub fn effective_categories(
    selection: &DataSourceSelection,
    roots: &[DataSourceCatalogNode],
    enablement: &DataSourceEnablement,
) -> Effective {
    let category_ids: Vec<&str> = roots
        .iter()
        .filter_map(|node| match node {
            DataSourceCatalogNode::Category(category) => Some(category.id.as_str()),
            DataSourceCatalogNode::Item(_) => None,
        })
        .collect();
    let disabled = |id: &str| {
        enablement
            .disabled_category_ids
            .iter()
            .any(|item| item == id)
    };
    // 设置页允许的分类：没有关掉任何现存分类时是整源
    let allowed: Option<Vec<&str>> = category_ids.iter().any(|id| disabled(id)).then(|| {
        category_ids
            .iter()
            .copied()
            .filter(|id| !disabled(id))
            .collect()
    });
    if allowed.as_ref().is_some_and(Vec::is_empty) {
        return Effective::Hidden;
    }
    let Some(selected) = &selection.category_ids else {
        return match allowed {
            None => Effective::Whole,
            Some(allowed) => {
                Effective::Categories(allowed.into_iter().map(str::to_owned).collect())
            }
        };
    };
    let ids: Vec<String> = selected
        .iter()
        .filter(|id| {
            allowed
                .as_ref()
                .is_none_or(|allowed| allowed.contains(&id.as_str()))
        })
        .cloned()
        .collect();
    if ids.is_empty() {
        Effective::Hidden
    } else {
        Effective::Categories(ids)
    }
}

/// 安装用 `<id>.tmp-<pid>` 临时目录原子替换；进程中途被杀会留下残留。
pub fn is_install_temp_dir(name: &str) -> bool {
    name.rfind(".tmp-").is_some_and(|at| {
        let pid = &name[at + 5..];
        !pid.is_empty() && pid.bytes().all(|byte| byte.is_ascii_digit())
    })
}

/// 从市场安装的参数：市场目录里这个源能装的版本（服务层从目录取，不经界面传入）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataSourceInstallRequest {
    pub source_id: String,
    /// npm 包名。
    pub package: String,
    /// 精确版本。
    pub version: String,
    /// 市场记的完整性哈希（`sha512-<base64>`，同 npm 元数据的 `dist.integrity`）。
    pub integrity: String,
}

/// npm 包名（同 npm 的规则，只收小写）：可选的 `@scope/`，名字由小写字母、数字与 `-._~` 组成，不以 `.` 或 `_` 开头，
/// 总长不超过 214。要拼进下载地址，所以从严。
pub fn is_npm_package_name(name: &str) -> bool {
    let part = |value: &str| {
        !value.is_empty()
            && !value.starts_with(['.', '_'])
            && value.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"-._~".contains(&byte)
            })
    };
    if name.len() > 214 {
        return false;
    }
    match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, rest)| part(scope) && part(rest)),
        None => part(name),
    }
}

/// 版本号只收 semver 用到的字符：要拼进下载地址。
fn is_plain_version(version: &str) -> bool {
    !version.is_empty()
        && version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
}

/// 完整性哈希里的 SHA-512 摘要（64 字节）；不是 `sha512-<base64>` 时为 None。npm 的 `dist.integrity` 可以有多段，市场只记一段。
fn sha512_of_integrity(integrity: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let encoded = integrity.trim().strip_prefix("sha512-")?;
    let digest = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    (digest.len() == 64).then_some(digest)
}

/// 包在下载源上的地址：npm 源的标准布局 `<源>/<包名>/-/<不带 scope 的名字>-<版本>.tgz`（npmjs 与 npmmirror 都是）。
fn tarball_url(registry: &str, package: &str, version: &str) -> Option<url::Url> {
    let base = if registry.ends_with('/') {
        registry.to_owned()
    } else {
        format!("{registry}/")
    };
    let base = url::Url::parse(&base).ok()?;
    if !matches!(base.scheme(), "http" | "https") || !base.username().is_empty() {
        return None;
    }
    let file = package.rsplit('/').next()?;
    base.join(&format!("{package}/-/{file}-{version}.tgz")).ok()
}

/// 按需查询可选 SSO 插件声明的历史 `auth.type` 别名，避免受插件注册顺序影响。
pub type SsoAliasesLookup = Arc<dyn Fn() -> &'static [&'static str] + Send + Sync>;

pub struct PackageStore {
    root: PathBuf,
    lock: tokio::sync::Mutex<()>,
    sso_aliases: SsoAliasesLookup,
}

impl PackageStore {
    pub fn new(root: PathBuf) -> PackageStore {
        Self::with_sso_aliases(root, Arc::new(|| &[][..]))
    }

    pub fn with_sso_aliases(root: PathBuf, sso_aliases: SsoAliasesLookup) -> PackageStore {
        PackageStore {
            root,
            lock: tokio::sync::Mutex::new(()),
            sso_aliases,
        }
    }

    fn sso_aliases(&self) -> &'static [&'static str] {
        (self.sso_aliases)()
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 已安装且 id 合法的包目录；不存在时按未安装处理。
    fn installed_dir(&self, source_id: &str) -> Result<PathBuf, PackageError> {
        if !is_safe_source_id(source_id) {
            return Err(PackageError::new(
                PackageErrorKind::InvalidArgument,
                "invalid source id",
            ));
        }
        let dir = self.root.join(source_id);
        let is_dir = std::fs::symlink_metadata(&dir).is_ok_and(|metadata| metadata.is_dir());
        if !is_dir {
            return Err(PackageError::new(
                PackageErrorKind::NotFound,
                format!("data source `{source_id}` is not installed"),
            ));
        }
        Ok(dir)
    }

    /// 列出已安装包，按 id 排序；单个包损坏只告警跳过。不跟随符号链接：只认安装流程写下的真实目录。
    pub async fn list(&self) -> Vec<DataSourceSummary> {
        let _lock = self.lock.lock().await;
        let mut sources: Vec<(String, DataSourceSummary)> = Vec::new();
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return Vec::new();
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if !is_dir || !is_safe_source_id(&name) {
                continue;
            }
            match read_installed_with_sso_aliases(&entry.path(), &name, self.sso_aliases()) {
                Ok((manifest, catalog)) => {
                    sources.push((name, summarize(&manifest, catalog.as_ref())))
                }
                Err(error) => {
                    tracing::warn!("ftai-data-sources: skipping the broken package {name}: {error}")
                }
            }
        }
        sources.sort_by(|a, b| a.0.cmp(&b.0));
        sources.into_iter().map(|(_, summary)| summary).collect()
    }

    /// 一个已安装包的摘要与完整目录树；协议版本不受支持时拒绝。
    pub async fn catalog(&self, source_id: &str) -> Result<DataSourceCatalogView, PackageError> {
        let _lock = self.lock.lock().await;
        let (manifest, catalog) = read_installed_with_sso_aliases(
            &self.installed_dir(source_id)?,
            source_id,
            self.sso_aliases(),
        )?;
        let catalog = catalog.ok_or_else(|| unsupported_protocol(manifest.protocol_version))?;
        Ok(DataSourceCatalogView {
            source: summarize(&manifest, Some(&catalog)),
            catalog,
        })
    }

    /// 从市场安装（或更新）：从下载源 `registry` 取这个版本的 npm 包 → 按完整性哈希核对 → 解包到临时目录 → 结构校验 → 原子替换。
    /// 只解包，不装依赖、不跑脚本。任何一步失败都不碰现有安装。
    pub async fn install(
        &self,
        client: &reqwest::Client,
        registry: &str,
        request: &DataSourceInstallRequest,
    ) -> Result<DataSourceSummary, PackageError> {
        let invalid =
            || PackageError::new(PackageErrorKind::InvalidArgument, "invalid install request");
        if !is_safe_source_id(&request.source_id)
            || !is_npm_package_name(&request.package)
            || !is_plain_version(&request.version)
        {
            return Err(invalid());
        }
        let expected = sha512_of_integrity(&request.integrity).ok_or_else(invalid)?;
        let url = tarball_url(registry, &request.package, &request.version).ok_or_else(|| {
            PackageError::new(PackageErrorKind::InvalidArgument, "invalid registry URL")
        })?;
        let href = url.to_string();
        let archive = market_download(client, url, None, INSTALL_TIMEOUT, MAX_PACKAGE_BYTES)
            .await
            .map_err(|error| {
                let message = match error {
                    MarketDownloadError::Status(status) => format!("HTTP {status} for {href}"),
                    MarketDownloadError::TooLarge(limit) => {
                        format!("package exceeds the {limit} byte limit")
                    }
                    MarketDownloadError::Timeout(timeout) => {
                        format!("download timed out after {}ms", timeout.as_millis())
                    }
                    MarketDownloadError::Network(message) => message,
                };
                PackageError::new(PackageErrorKind::DownloadFailed, message)
            })?;
        if Sha512::digest(&archive).as_slice() != expected.as_slice() {
            return Err(PackageError::new(
                PackageErrorKind::IntegrityMismatch,
                format!(
                    "the package for `{}` does not match its integrity",
                    request.source_id
                ),
            ));
        }
        let _lock = self.lock.lock().await;
        self.replace(&request.source_id, &request.version, &archive)
    }

    /// 解包到 `<id>.tmp-<pid>`，校验通过后整目录替换旧安装；失败时只清理临时目录。持锁时任何 `.tmp-<pid>` 都是此前中断安装的残留。
    fn replace(
        &self,
        source_id: &str,
        version: &str,
        archive: &[u8],
    ) -> Result<DataSourceSummary, PackageError> {
        let io = |error: std::io::Error| {
            PackageError::new(PackageErrorKind::PackageInvalid, error.to_string())
        };
        std::fs::create_dir_all(&self.root).map_err(io)?;
        if let Ok(entries) = std::fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                if is_install_temp_dir(&entry.file_name().to_string_lossy()) {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
        }
        let installed = self.root.join(source_id);
        let temp = self
            .root
            .join(format!("{source_id}.tmp-{}", std::process::id()));
        let aliases = self.sso_aliases();
        let staged = (|| {
            extract_npm_tarball(archive, &temp)
                .map_err(|error| PackageError::new(PackageErrorKind::PackageInvalid, error.0))?;
            validate_package_with_sso_aliases(&temp, source_id, version, aliases)?;
            if installed.exists() {
                std::fs::remove_dir_all(&installed).map_err(io)?;
            }
            std::fs::rename(&temp, &installed).map_err(io)
        })();
        if let Err(error) = staged {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(error);
        }
        let (manifest, catalog) = read_installed_with_sso_aliases(&installed, source_id, aliases)?;
        Ok(summarize(&manifest, catalog.as_ref()))
    }

    /// 卸载（删除本地目录，可随时从市场重装）。凭据由服务层另行清除。
    pub async fn uninstall(&self, source_id: &str) -> Result<(), PackageError> {
        let _lock = self.lock.lock().await;
        let dir = self.installed_dir(source_id)?;
        std::fs::remove_dir_all(dir)
            .map_err(|error| PackageError::new(PackageErrorKind::PackageInvalid, error.to_string()))
    }

    /// 按会话勾选加载包，与设置页的启用状态、可见范围取交集（旧版由界面在每次发送前过滤）。勾选粒度是「源 + 一级分类」：
    /// 整源勾选保留全部根节点；部分勾选只保留命中的一级分类，顶层散落的条目一并隐藏（可预测且不放大上下文）。停用、不受支持
    /// 与当前用户看不到的源静默跳过（同旧版界面的过滤）；损坏的源（缺文件、解析失败）只产生告警。
    pub fn load_selected(
        &self,
        selections: &[DataSourceSelection],
        policy: &SelectionPolicy,
    ) -> (Vec<LoadedSource>, Vec<String>) {
        let mut sources = Vec::new();
        let mut warnings = Vec::new();
        for selection in selections {
            let source_id = &selection.source_id;
            let loaded = (|| -> Result<Option<LoadedSource>, String> {
                // 勾选值可能被指到包根之外，先校验是单段安全标识符
                if !is_safe_source_id(source_id) {
                    return Err(format!("package path `{source_id}` escapes the package"));
                }
                let enablement = policy.enablement_of(source_id);
                if !enablement.enabled {
                    return Ok(None);
                }
                let dir = self.root.join(source_id);
                let manifest = read_manifest_with_sso_aliases(&dir, self.sso_aliases())
                    .map_err(|error| error.message)?;
                if manifest.protocol_version > SUPPORTED_PROTOCOL_VERSION {
                    return Ok(None);
                }
                // 可见范围的未知取值按内部处理：宁可少露
                if manifest.visibility != DataSourceVisibility::Public && !policy.allow_internal {
                    return Ok(None);
                }
                if manifest.id != *source_id {
                    return Err(format!(
                        "manifest id `{}` does not match directory `{source_id}`",
                        manifest.id
                    ));
                }
                let roots = read_catalog(&dir).map_err(|error| error.message)?.roots;
                let visible: Vec<DataSourceCatalogNode> =
                    match effective_categories(selection, &roots, &enablement) {
                        Effective::Hidden => return Ok(None),
                        Effective::Whole => roots,
                        Effective::Categories(ids) => roots
                            .into_iter()
                            .filter(|node| {
                                matches!(node, DataSourceCatalogNode::Category(category) if ids.contains(&category.id))
                            })
                            .collect(),
                    };
                if visible.is_empty() {
                    return Err(String::new());
                }
                Ok(Some(LoadedSource {
                    dir,
                    manifest,
                    visible_roots: visible,
                }))
            })();
            match loaded {
                Ok(Some(source)) => sources.push(source),
                Ok(None) => {}
                Err(message) if message.is_empty() => warnings.push(format!(
                    "data source `{source_id}` has no visible content for the current selection"
                )),
                Err(message) => warnings.push(format!(
                    "data source `{source_id}` is unavailable: {message}"
                )),
            }
        }
        (sources, warnings)
    }
}
