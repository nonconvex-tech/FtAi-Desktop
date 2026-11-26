//! 数据源协议（内容打包模型）的类型与解析，照 0.12 的 protocol.ts（翻译自旧版 `protocol/src/data_sources.rs`）；规范在
//! ft-ai-data-sources 仓库的 `ft-ai-data-sources/docs/data-source-protocol.md`。包 = manifest.json + catalog.json + docs/ + schemas/。
//!
//! 前向兼容约束（协议 §8，不可回退）：未知字段一律忽略；auth 与 provider 遇到未知 `type`（或已知 type 但形状不对）落到
//! `Unsupported` 并保留原始 JSON，该能力标为「需要新版本」，包内静态内容照常可用；可见范围的未知取值按内部处理。
//!
//! 带 `TS` 的类型也经 remote 交给界面，界面的类型由它们生成（tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ts_rs::TS;

/// 当前客户端能解析的协议版本。
pub const SUPPORTED_PROTOCOL_VERSION: u32 = 1;

/// 会话勾选集里的一条：一个源（`categoryIds` 缺省），或源内若干一级分类。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceSelection {
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub category_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DataSourceLocale {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DataSourceAuth {
    None,
    BearerToken { optional: bool },
    Headers { names: Vec<String>, optional: bool },
    EnterpriseSso,
    Unsupported(Value),
}

#[derive(Debug, Clone, PartialEq)]
pub struct DataSourceHttpProvider {
    pub base_url: String,
    pub request: Option<Value>,
    /// 这个源的每个查询请求都附加的固定查询参数（协议 §7.1 的 `fixedQuery`，如 FtShare 要求的 utm 渠道参数）。
    pub fixed_query: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DataSourceQueryProvider {
    Http(DataSourceHttpProvider),
    Unsupported(Value),
}

/// 可见范围；`Unknown` 是未知取值，按内部处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataSourceVisibility {
    Public,
    Internal,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DataSourceManifest {
    pub protocol_version: u32,
    pub id: String,
    pub version: String,
    /// 语言标签到名称与说明，按 JSON 里的顺序。
    pub locales: Vec<(String, DataSourceLocale)>,
    pub auth: DataSourceAuth,
    /// `query.provider`；没有 `query` 时为 None。
    pub query: Option<DataSourceQueryProvider>,
    pub visibility: DataSourceVisibility,
}

/// 目录树的节点（界面拿到的形状同 0.12）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DataSourceCatalogNode {
    Category(DataSourceCategoryNode),
    Item(DataSourceItemNode),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DataSourceCategoryNode {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    pub children: Vec<DataSourceCatalogNode>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceItemNode {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    /// 开放枚举，当前只定义 `interface`；未知值按通用文档条目处理。
    pub item_kind: String,
    /// 打包时刻源侧声明的可用状态。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub available: Option<bool>,
    /// 包内相对路径，指向 markdown 文档。
    pub doc_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_schema_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub response_schema_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceCatalog {
    pub format_version: u32,
    pub roots: Vec<DataSourceCatalogNode>,
}

fn field<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a Value, String> {
    object
        .get(key)
        .ok_or_else(|| format!("missing field `{key}`"))
}

fn string(object: &Map<String, Value>, key: &str) -> Result<String, String> {
    field(object, key)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("`{key}` must be a string"))
}

fn u32_field(object: &Map<String, Value>, key: &str) -> Result<u32, String> {
    field(object, key)?
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| format!("`{key}` must be an integer between 0 and 4294967295"))
}

fn parse_auth(raw: &Value, sso_aliases: &[&str]) -> DataSourceAuth {
    let unsupported = || DataSourceAuth::Unsupported(raw.clone());
    let Some(object) = raw.as_object() else {
        return unsupported();
    };
    // 可选的布尔字段：给了却不是布尔时整个形状不对
    let optional = match object.get("optional") {
        None => Some(false),
        Some(Value::Bool(value)) => Some(*value),
        Some(_) => None,
    };
    match (object.get("type").and_then(Value::as_str), optional) {
        (Some("none"), _) => DataSourceAuth::None,
        (Some("bearerToken"), Some(optional)) => DataSourceAuth::BearerToken { optional },
        (Some("headers"), Some(optional)) => {
            let names = object
                .get("names")
                .and_then(Value::as_array)
                .and_then(|names| {
                    names
                        .iter()
                        .map(|name| name.as_str().map(str::to_owned))
                        .collect::<Option<Vec<_>>>()
                });
            match names {
                Some(names) => DataSourceAuth::Headers { names, optional },
                None => unsupported(),
            }
        }
        // 标准协议名为 enterpriseSso；可选 SSO 插件可额外声明历史别名以兼容旧包
        (Some("enterpriseSso"), _) => DataSourceAuth::EnterpriseSso,
        (Some(kind), _) if sso_aliases.contains(&kind) => DataSourceAuth::EnterpriseSso,
        _ => unsupported(),
    }
}

fn parse_provider(raw: &Value) -> DataSourceQueryProvider {
    let http = raw.as_object().and_then(|object| {
        if object.get("type").and_then(Value::as_str) != Some("http") {
            return None;
        }
        Some(DataSourceHttpProvider {
            base_url: object.get("baseUrl")?.as_str()?.to_owned(),
            request: object.get("request").cloned(),
            fixed_query: parse_fixed_query(object.get("fixedQuery")),
        })
    });
    match http {
        Some(http) => DataSourceQueryProvider::Http(http),
        None => DataSourceQueryProvider::Unsupported(raw.clone()),
    }
}

/// `fixedQuery`：只留键非空、值是字符串的项，其余丢弃。形状由打包侧的自检拦住，这里只保证不发出形状不对的参数，
/// 也不因为这一项让整个源的查询不可用。
fn parse_fixed_query(raw: Option<&Value>) -> Vec<(String, String)> {
    raw.and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(name, _)| !name.is_empty())
        .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
        .collect()
}

/// 解析 manifest.json 的内容；形状不对（缺字段、类型不符）时报错。
pub fn parse_manifest(raw: &Value) -> Result<DataSourceManifest, String> {
    parse_manifest_with_sso_aliases(raw, &[])
}

/// 解析 manifest.json，并将 `sso_aliases` 中声明的历史 `auth.type` 别名一并归入 [`DataSourceAuth::EnterpriseSso`]。
pub fn parse_manifest_with_sso_aliases(
    raw: &Value,
    sso_aliases: &[&str],
) -> Result<DataSourceManifest, String> {
    let object = raw.as_object().ok_or("manifest must be an object")?;
    let locales = field(object, "locales")?
        .as_object()
        .ok_or("`locales` must be an object")?
        .iter()
        .map(|(tag, locale)| {
            serde_json::from_value::<DataSourceLocale>(locale.clone())
                .map(|locale| (tag.clone(), locale))
                .map_err(|error| format!("locale `{tag}`: {error}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let query = match object.get("query") {
        None => None,
        Some(query) => {
            let query = query.as_object().ok_or("`query` must be an object")?;
            Some(parse_provider(
                query.get("provider").unwrap_or(&Value::Null),
            ))
        }
    };
    let visibility = match object.get("visibility") {
        None => DataSourceVisibility::Public,
        Some(Value::String(value)) if value == "public" => DataSourceVisibility::Public,
        Some(Value::String(value)) if value == "internal" => DataSourceVisibility::Internal,
        Some(_) => DataSourceVisibility::Unknown,
    };
    Ok(DataSourceManifest {
        protocol_version: u32_field(object, "protocolVersion")?,
        id: string(object, "id")?,
        version: string(object, "version")?,
        locales,
        auth: object
            .get("auth")
            .map_or(DataSourceAuth::None, |raw| parse_auth(raw, sso_aliases)),
        query,
        visibility,
    })
}

/// 解析 catalog.json 的内容；形状不对时报错。
pub fn parse_catalog(raw: &Value) -> Result<DataSourceCatalog, String> {
    let object = raw.as_object().ok_or("catalog must be an object")?;
    let format_version = u32_field(object, "formatVersion")?;
    let roots = serde_json::from_value(field(object, "roots")?.clone())
        .map_err(|error| error.to_string())?;
    Ok(DataSourceCatalog {
        format_version,
        roots,
    })
}

/// manifest 声明的 http 查询 provider；没有 query 或 provider 是未知类型（需要新版本）时为 None。
pub fn http_provider_of(manifest: &DataSourceManifest) -> Option<&DataSourceHttpProvider> {
    match &manifest.query {
        Some(DataSourceQueryProvider::Http(http)) => Some(http),
        _ => None,
    }
}

/// 一棵子树内的条目（叶子）总数。
pub fn count_items(nodes: &[DataSourceCatalogNode]) -> usize {
    nodes
        .iter()
        .map(|node| match node {
            DataSourceCatalogNode::Item(_) => 1,
            DataSourceCatalogNode::Category(category) => count_items(&category.children),
        })
        .sum()
}

/// 叶子条目本身是否具备通过 `data_query` 实时查询的条件（源是否提供 http provider 另由调用方判断）：
/// 必须是 `interface` 且随包带了 `requestSchemaPath`；旧包里误标为 `interface` 但无 schema 的说明页会落回文档项。
pub fn is_queryable_item(item: &DataSourceItemNode) -> bool {
    item.item_kind == "interface" && item.request_schema_path.is_some()
}

/// 一棵子树内具备实时查询条件的条目数。
pub fn count_queryable_items(nodes: &[DataSourceCatalogNode]) -> usize {
    nodes
        .iter()
        .map(|node| match node {
            DataSourceCatalogNode::Item(item) => usize::from(is_queryable_item(item)),
            DataSourceCatalogNode::Category(category) => count_queryable_items(&category.children),
        })
        .sum()
}

/// sourceId 同时是安装目录名、凭据条目名：只允许单段安全标识符（首字符 ASCII 字母或数字，其余再加 `_`、`-`），杜绝路径片段
/// 之类的值逃出包根或写进凭据存储。
pub fn is_safe_source_id(source_id: &str) -> bool {
    let mut chars = source_id.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

/// 注入英文系统提示词与模型工具输出时优先取 `en-US`，缺失时再回退到 `zh-CN` 或按语言标签排序的第一个可用项。
fn locale_of(manifest: &DataSourceManifest) -> Option<&DataSourceLocale> {
    let find = |tag: &str| {
        manifest
            .locales
            .iter()
            .find(|(key, _)| key == tag)
            .map(|(_, locale)| locale)
    };
    find("en-US").or_else(|| find("zh-CN")).or_else(|| {
        manifest
            .locales
            .iter()
            .min_by(|a, b| a.0.cmp(&b.0))
            .map(|(_, locale)| locale)
    })
}

/// 展示名：都没有时用 id。
pub fn display_name(manifest: &DataSourceManifest) -> String {
    locale_of(manifest).map_or_else(|| manifest.id.clone(), |locale| locale.name.clone())
}

/// 说明：都没有时为空。
pub fn display_description(manifest: &DataSourceManifest) -> String {
    locale_of(manifest).map_or_else(String::new, |locale| locale.description.clone())
}
