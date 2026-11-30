//! 把安装来源取到本机并找出能力包的根目录（照 0.12 的 source.ts，规则翻译自旧版 `plugin_source.rs` 与 `plugin_processor.rs`）：
//! - 本地目录：就是能力包的根目录（不往下找）；
//! - git：浅克隆（规则在 `ftai-install-source`），给了 `subpath` 时只在仓库的这个子目录里找；`subpath` 来自市场索引，只收普通
//!   路径段，解析真实路径后仍须在仓库里（挡住符号链接逃逸）；
//! - zip 链接：下载解包（规则在 `ftai-install-source`）；
//! - 远程来源里广度优先找恰好一个带清单的目录：最深 4 层、最多 1 万个目录，跳过 `.git`。
//!
//! 记下的来源：本地路径、`<地址>[#<ref>][//<子目录>]`、zip 跳转后的最终地址（同旧版）。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};

use ftai_install_source::{fetch_archive, fetch_git, source_invalid};
use ftai_remote::RemoteError;
use serde_json::json;

use crate::manifest::find_manifest;
use crate::types::{PackInstallOrigin, PackInstallSource};

const MAX_DISCOVERY_DEPTH: usize = 4;
const MAX_DISCOVERY_ENTRIES: usize = 10_000;

/// 取到本机的来源。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedPack {
    /// 能力包的根目录。
    pub root: PathBuf,
    pub origin: PackInstallOrigin,
}

fn error(code: &str, message: &str) -> RemoteError {
    RemoteError::new(code, message).with_details(json!({}))
}

fn manifest_missing() -> RemoteError {
    error(
        "ftai-packs/manifest-missing",
        "no pack manifest in the source",
    )
}

/// 在来源里找能力包的根目录：目录太多、读不了、没有或不止一个清单时报错。
pub fn find_pack_root(search_root: &Path) -> Result<PathBuf, RemoteError> {
    let mut queue = VecDeque::from([(search_root.to_path_buf(), 0)]);
    let mut matches = Vec::new();
    let mut visited = 0;
    while let Some((path, depth)) = queue.pop_front() {
        visited += 1;
        if visited > MAX_DISCOVERY_ENTRIES {
            return Err(error(
                "ftai-packs/source-too-large",
                "the pack source has too many directories",
            ));
        }
        if find_manifest(&path).is_some() {
            matches.push(path);
            continue;
        }
        if depth >= MAX_DISCOVERY_DEPTH {
            continue;
        }
        let unreadable = |cause: std::io::Error| {
            RemoteError::new(
                "ftai-packs/source-unreadable",
                format!("cannot read the pack source: {cause}"),
            )
            .with_details(json!({ "reason": cause.to_string() }))
        };
        for entry in std::fs::read_dir(&path).map_err(unreadable)? {
            let entry = entry.map_err(unreadable)?;
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) && entry.file_name() != ".git" {
                queue.push_back((entry.path(), depth + 1));
            }
        }
    }
    match matches.len() {
        0 => Err(manifest_missing()),
        1 => Ok(matches.remove(0)),
        _ => Err(error(
            "ftai-packs/multiple-packs",
            "the source contains more than one pack",
        )),
    }
}

/// 解析仓库里的子目录（同旧版 `resolve_subpath_within`）：子目录的真实路径；去掉开头的 `./`、`/` 后为空时为 None（等于
/// 没给）。含 `..`、绝对路径或盘符，不存在，或真实路径跳出仓库时报 `ftai-install/source-invalid`。
pub fn resolve_subpath(root: &Path, subpath: &str) -> Result<Option<PathBuf>, RemoteError> {
    let mut trimmed = subpath.trim();
    while let Some(rest) = trimmed.strip_prefix("./") {
        trimmed = rest;
    }
    let trimmed = trimmed.trim_start_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let outside = || {
        source_invalid(&format!(
            "plugin subpath must stay inside the repository: {trimmed}"
        ))
    };
    let bytes = trimmed.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if trimmed.split(['/', '\\']).any(|part| part == "..") || drive || trimmed.starts_with('\\') {
        return Err(outside());
    }
    let missing = || {
        source_invalid(&format!(
            "plugin subpath does not exist in repository: {trimmed}"
        ))
    };
    let real_root = std::fs::canonicalize(root).map_err(|_| missing())?;
    let target = std::fs::canonicalize(root.join(trimmed)).map_err(|_| missing())?;
    if !target.starts_with(&real_root) {
        return Err(outside());
    }
    Ok(Some(target))
}

/// 安装来源的记录（同旧版 `plugin_processor.rs` 拼出的 `source`）。
pub(crate) fn git_label(url: &str, reference: Option<&str>, subpath: Option<&str>) -> String {
    let reference = reference
        .map(|reference| format!("#{reference}"))
        .unwrap_or_default();
    let subpath = subpath
        .map(|subpath| format!("//{subpath}"))
        .unwrap_or_default();
    format!("{url}{reference}{subpath}")
}

/// 取来源并找出能力包的根目录；`work_dir` 放克隆与解包结果（由调用方删除），`client` 是不自己跟跳转的出网客户端。
pub async fn prepare_pack(
    source: &PackInstallSource,
    work_dir: &Path,
    client: &reqwest::Client,
) -> Result<PreparedPack, RemoteError> {
    match source {
        PackInstallSource::Local { path } => {
            if !Path::new(path).is_absolute() {
                return Err(source_invalid("local path must be absolute"));
            }
            if !std::fs::metadata(path).is_ok_and(|info| info.is_dir()) {
                return Err(error(
                    "ftai-packs/source-not-directory",
                    "the pack source is not a directory",
                ));
            }
            if find_manifest(Path::new(path)).is_none() {
                return Err(manifest_missing());
            }
            Ok(PreparedPack {
                root: PathBuf::from(path),
                origin: PackInstallOrigin {
                    source_type: "local".into(),
                    source: Some(path.clone()),
                },
            })
        }
        PackInstallSource::Git {
            url,
            reference,
            subpath,
        } => {
            let checkout = work_dir.join("checkout");
            fetch_git(url, reference.as_deref(), &checkout).await?;
            let subroot = match subpath {
                Some(subpath) => resolve_subpath(&checkout, subpath)?,
                None => None,
            };
            let root = find_pack_root(subroot.as_deref().unwrap_or(&checkout))?;
            Ok(PreparedPack {
                root,
                origin: PackInstallOrigin {
                    source_type: "git".into(),
                    source: Some(git_label(url, reference.as_deref(), subpath.as_deref())),
                },
            })
        }
        PackInstallSource::Url { url } => {
            let extracted = work_dir.join("extracted");
            let final_url = fetch_archive(client, url, &extracted).await?;
            Ok(PreparedPack {
                root: find_pack_root(&extracted)?,
                origin: PackInstallOrigin {
                    source_type: "url".into(),
                    source: Some(final_url),
                },
            })
        }
    }
}
