//! 能力包清单（照 0.12 的 manifest.ts，规则翻译自旧版 `core-plugins/src/manifest.rs` 与 `store.rs`）：
//! - 清单按 `.ftai-plugin/plugin.json`、`.codex-plugin/plugin.json`、`.claude-plugin/plugin.json` 的顺序找第一个；
//! - `name` 为空时取根目录名；显示名取 `interface.displayName`，其次是顶层的 `displayName`，都没有时是名字；官方能力包
//!   写在顶层的 `locales`（多语言的显示名、简介、标签）与 `icon` 一并读出；
//! - 路径字段必须以 `./` 开头、不能是 `./` 本身、不能含 `..`、不能是绝对路径或盘符，解析后仍在根目录内；不合规的忽略，
//!   `skills` 全部无效时与没写一样用默认的 `./skills`；
//! - 名字与命名空间只许 ASCII 字母、数字、`_`、`-`；版本只许再加 `.`、`+`，不能是 `.` 或 `..`，没写时是 `local`；
//! - 生效的版本：有 `local` 时用它，否则取最高的 semver（两边不都是 semver 时按字符串比）。

use std::cmp::Ordering;
use std::path::{Component, Path, PathBuf};

use indexmap::IndexMap;
use serde_json::{Map, Value};

use crate::types::PackLocale;

/// 认得的清单位置，按顺序找第一个。
pub const MANIFEST_PATHS: [&str; 3] = [
    ".ftai-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".claude-plugin/plugin.json",
];
/// 清单没写版本时的版本目录名（同旧版）。
pub const DEFAULT_VERSION: &str = "local";

/// 清单读不了或写错；内容是技术说明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestError(pub String);

/// 清单里的 MCP 服务器：另一个文件，或写在清单里。
#[derive(Debug, Clone, PartialEq)]
pub enum ManifestServers {
    Path(PathBuf),
    Inline(Map<String, Value>),
}

/// 清单里的钩子：文件，或写在清单里的 `{ hooks: … }`。
#[derive(Debug, Clone, PartialEq)]
pub enum ManifestHooks {
    Paths(Vec<PathBuf>),
    Inline(Vec<Value>),
}

/// 读出的清单（路径字段已解析成绝对路径）。
#[derive(Debug, Clone, PartialEq)]
pub struct Manifest {
    pub name: String,
    /// 去掉首尾空白，空的当作没写。
    pub version: Option<String>,
    pub description: Option<String>,
    pub display_name: String,
    pub developer_name: Option<String>,
    /// 各语言的显示名、简介与标签，按清单里的顺序。
    pub locales: Option<IndexMap<String, PackLocale>>,
    pub icon: Option<String>,
    /// 清单给的 Skill 目录；没给或都不合规时为空（用默认的 `./skills`）。
    pub skills: Vec<PathBuf>,
    /// 没给时用默认的 `./.mcp.json`。
    pub mcp_servers: Option<ManifestServers>,
    /// App 声明文件；没给时用默认的 `./.app.json`。
    pub apps: Option<PathBuf>,
    /// 没给时用默认位置。
    pub hooks: Option<ManifestHooks>,
}

/// 名字或命名空间（目录名与 id 的一段）合不合规。
pub fn is_valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// 版本目录名合不合规。
pub fn is_valid_version(version: &str) -> bool {
    version != "."
        && version != ".."
        && !version.is_empty()
        && version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._+-".contains(&byte))
}

fn has_drive(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// 解析清单里的路径（同旧版 `resolve_manifest_path`）：根目录下的绝对路径；不合规时为 None。
pub fn resolve_manifest_path(root: &Path, value: &Value) -> Option<PathBuf> {
    let relative = value.as_str()?.strip_prefix("./")?;
    if relative.is_empty() || relative.split(['/', '\\']).any(|part| part == "..") {
        return None;
    }
    if relative.starts_with(['/', '\\']) || has_drive(relative) {
        return None;
    }
    // 同 Node 的 path.join：去掉 `.` 与空段；结果必须在根目录之下（不能就是根目录）
    let mut resolved = root.to_path_buf();
    let mut below = false;
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(part) => {
                resolved.push(part);
                below = true;
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    below.then_some(resolved)
}

/// 顶层的 `locales`：语言 → 显示名、简介、标签，写错的字段丢掉。
fn parse_locales(value: Option<&Value>) -> Option<IndexMap<String, PackLocale>> {
    let text = |entry: &Map<String, Value>, key: &str| {
        entry.get(key).and_then(Value::as_str).map(str::to_owned)
    };
    let mut locales = IndexMap::new();
    for (locale, entry) in value?.as_object()? {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let tags = entry.get("tags").and_then(Value::as_array).map(|tags| {
            tags.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
        locales.insert(
            locale.clone(),
            PackLocale {
                display_name: text(entry, "displayName"),
                description: text(entry, "description"),
                tags,
            },
        );
    }
    (!locales.is_empty()).then_some(locales)
}

fn resolve_paths(root: &Path, value: Option<&Value>) -> Vec<PathBuf> {
    match value {
        Some(Value::String(_)) => resolve_manifest_path(root, value.unwrap())
            .into_iter()
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| resolve_manifest_path(root, item))
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_hooks(root: &Path, value: Option<&Value>) -> Option<ManifestHooks> {
    match value? {
        Value::String(_) => {
            resolve_manifest_path(root, value?).map(|path| ManifestHooks::Paths(vec![path]))
        }
        Value::Object(_) => Some(ManifestHooks::Inline(vec![value?.clone()])),
        Value::Array(items) if !items.is_empty() => {
            if items.iter().all(Value::is_string) {
                let paths = resolve_paths(root, value);
                (!paths.is_empty()).then_some(ManifestHooks::Paths(paths))
            } else if items.iter().all(Value::is_object) {
                Some(ManifestHooks::Inline(items.clone()))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// 找清单文件；没有时为 None。
pub fn find_manifest(root: &Path) -> Option<PathBuf> {
    MANIFEST_PATHS
        .iter()
        .map(|relative| root.join(relative))
        .find(|path| std::fs::metadata(path).is_ok_and(|info| info.is_file()))
}

fn optional_string(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_owned)
}

/// 解析清单（`root` 是能力包的根目录）；不是合法的 JSON 对象时报错。
pub fn parse_manifest(root: &Path, text: &str) -> Result<Manifest, ManifestError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| ManifestError(format!("plugin.json is not valid JSON: {error}")))?;
    let Value::Object(value) = value else {
        return Err(ManifestError(
            "plugin.json must contain a JSON object".into(),
        ));
    };
    let raw_name = optional_string(value.get("name")).unwrap_or_default();
    let name = if raw_name.trim().is_empty() {
        root.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default()
    } else {
        raw_name
    };
    let empty = Map::new();
    let ui = value
        .get("interface")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let servers = value.get("mcpServers");
    Ok(Manifest {
        version: optional_string(value.get("version"))
            .map(|version| version.trim().to_owned())
            .filter(|version| !version.is_empty()),
        description: optional_string(value.get("description")),
        display_name: optional_string(ui.get("displayName"))
            .or_else(|| optional_string(value.get("displayName")))
            .unwrap_or_else(|| name.clone()),
        developer_name: optional_string(ui.get("developerName")),
        locales: parse_locales(value.get("locales")),
        icon: optional_string(value.get("icon")),
        skills: resolve_paths(root, value.get("skills")),
        mcp_servers: match servers {
            Some(Value::Object(inline)) => Some(ManifestServers::Inline(inline.clone())),
            Some(path) => resolve_manifest_path(root, path).map(ManifestServers::Path),
            None => None,
        },
        apps: value
            .get("apps")
            .and_then(|apps| resolve_manifest_path(root, apps)),
        hooks: parse_hooks(root, value.get("hooks")),
        name,
    })
}

/// 读清单：没有清单时为 None；读不了或写错时报错。
pub fn read_manifest(root: &Path) -> Result<Option<Manifest>, ManifestError> {
    let Some(path) = find_manifest(root) else {
        return Ok(None);
    };
    let text = std::fs::read_to_string(&path)
        .map_err(|error| ManifestError(format!("cannot read {}: {error}", path.display())))?;
    parse_manifest(root, &text).map(Some)
}

/// 安装时取版本（同旧版 `plugin_version_for_source`，比列表时严格）：写了就必须是不空白、只含允许字符的字符串。
pub fn install_version(text: &str) -> Result<String, ManifestError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| ManifestError(format!("plugin.json is not valid JSON: {error}")))?;
    let raw = match value.get("version") {
        None | Some(Value::Null) => return Ok(DEFAULT_VERSION.into()),
        Some(Value::String(raw)) => raw,
        Some(_) => {
            return Err(ManifestError(
                "invalid plugin version in plugin.json: expected string".into(),
            ));
        }
    };
    let version = raw.trim();
    if version.is_empty() {
        return Err(ManifestError(
            "invalid plugin version in plugin.json: must not be blank".into(),
        ));
    }
    if !is_valid_version(version) {
        return Err(ManifestError(format!(
            "invalid plugin version \"{version}\": only ASCII letters, digits, \".\", \"+\", \"_\" and \"-\" are allowed"
        )));
    }
    Ok(version.to_owned())
}

/// semver 2.0：主、次、修订号（不能有前导零）与预发布标识符；构建元数据只校验不比较。
fn semver(version: &str) -> Option<([&str; 3], Option<Vec<&str>>)> {
    let identifiers = |text: &str| {
        text.split('.').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    };
    let (rest, build) = match version.split_once('+') {
        Some((rest, build)) => (rest, Some(build)),
        None => (version, None),
    };
    if build.is_some_and(|build| !identifiers(build)) {
        return None;
    }
    let (core, pre) = match rest.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (rest, None),
    };
    if pre.is_some_and(|pre| !identifiers(pre)) {
        return None;
    }
    let numbers: Vec<&str> = core.split('.').collect();
    let [major, minor, patch] = numbers.as_slice() else {
        return None;
    };
    for number in [major, minor, patch] {
        let valid = !number.is_empty()
            && number.bytes().all(|byte| byte.is_ascii_digit())
            && (*number == "0" || !number.starts_with('0'));
        if !valid {
            return None;
        }
    }
    Some((
        [*major, *minor, *patch],
        pre.map(|pre| pre.split('.').collect()),
    ))
}

/// 两个十进制数字串按数值比较（不限长度）。
fn compare_numbers(left: &str, right: &str) -> Ordering {
    let left = left.trim_start_matches('0');
    let right = right.trim_start_matches('0');
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn compare_identifiers(left: &str, right: &str) -> Ordering {
    let numeric = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    match (numeric(left), numeric(right)) {
        (true, true) => compare_numbers(left, right),
        // 数字标识符低于字母数字标识符（semver 2.0 第 11 条）
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => left.cmp(right),
    }
}

/// 比较两个版本（同旧版 `compare_plugin_versions`）：都是 semver 时按 semver，否则按字符串。
pub fn compare_versions(left: &str, right: &str) -> Ordering {
    let (Some((core_a, pre_a)), Some((core_b, pre_b))) = (semver(left), semver(right)) else {
        return left.cmp(right);
    };
    for (a, b) in core_a.iter().zip(core_b.iter()) {
        let order = compare_numbers(a, b);
        if order != Ordering::Equal {
            return order;
        }
    }
    let (pre_a, pre_b) = match (pre_a, pre_b) {
        (None, None) => return left.cmp(right),
        (None, Some(_)) => return Ordering::Greater,
        (Some(_), None) => return Ordering::Less,
        (Some(a), Some(b)) => (a, b),
    };
    for index in 0..pre_a.len().max(pre_b.len()) {
        match (pre_a.get(index), pre_b.get(index)) {
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(a), Some(b)) => {
                let order = compare_identifiers(a, b);
                if order != Ordering::Equal {
                    return order;
                }
            }
        }
    }
    // 只差构建元数据：按字符串比，结果稳定
    left.cmp(right)
}

/// 从合规的版本目录名里选生效的那个（同旧版 `active_plugin_version`）。
pub fn active_version(versions: &[String]) -> Option<String> {
    if versions.iter().any(|version| version == DEFAULT_VERSION) {
        return Some(DEFAULT_VERSION.into());
    }
    versions
        .iter()
        .max_by(|left, right| compare_versions(left, right))
        .cloned()
}
