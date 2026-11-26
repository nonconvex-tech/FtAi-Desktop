//! 把安装来源取到本机的临时目录（照 0.12 的 source.ts）。git 与 zip 链接的规则在 `ftai-install-source`（与能力包共用）；
//! 这里只多一种单个 SKILL.md 链接（deep link 用），规则同旧版 `plugin_source.rs`：收 http 与 https，跳转同样不得带凭据，
//! 1 MiB；名字由链接给出，只能是小写字母、数字与 `-`，首尾是字母或数字，短于 64 个字符。

use std::path::{Path, PathBuf};

use ftai_install_source::{
    download, fetch_archive, fetch_git, has_credentials, parse_source_url, source_invalid,
};
use ftai_remote::RemoteError;
use serde_json::json;
use url::Url;

use crate::install::write_failed;
use crate::parse::SKILL_DOCUMENT;
use crate::types::SkillInstallSource;

const MAX_DOCUMENT_BYTES: usize = 1024 * 1024;

/// 取到本机的来源。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedSource {
    /// 在这个目录里找 Skill。
    pub root: PathBuf,
    /// 记进 `.ftai-install.json` 的来源：本地路径、`<地址>#<ref>` 或跳转后的最终地址。
    pub label: String,
}

/// 文档链接里的名字（同旧版 `validate_skill_document_name`）。
pub fn valid_document_name(value: &str) -> Option<&str> {
    let name = value.trim();
    let bytes = name.as_bytes();
    let edge = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let valid = !name.is_empty()
        && name.len() < 64
        && edge(bytes[0])
        && edge(bytes[bytes.len() - 1])
        && bytes.iter().all(|&byte| edge(byte) || byte == b'-');
    valid.then_some(name)
}

fn web(url: &Url) -> bool {
    url.scheme() == "https" || url.scheme() == "http"
}

async fn prepare_document(
    client: &reqwest::Client,
    source: &str,
    raw_name: &str,
    work_dir: &Path,
) -> Result<PreparedSource, RemoteError> {
    let Some(name) = valid_document_name(raw_name) else {
        return Err(RemoteError::new(
            "ftai-skills/invalid-folder-name",
            format!("invalid skill name \"{raw_name}\""),
        )
        .with_details(json!({ "name": raw_name })));
    };
    let url = parse_source_url(source, "skill document")?;
    if !web(&url) {
        return Err(source_invalid("skill document URL must use HTTP or HTTPS"));
    }
    if has_credentials(&url) {
        return Err(source_invalid(
            "skill document URL must not contain embedded credentials",
        ));
    }
    let allowed = |target: &Url| web(target) && !has_credentials(target);
    let (bytes, final_url) = download(client, url, allowed, MAX_DOCUMENT_BYTES).await?;
    // 按链接给的名字建一个只有 SKILL.md 的目录，之后与其他来源走同样的校验
    let root = work_dir.join(name);
    std::fs::create_dir_all(&root)
        .and_then(|()| std::fs::write(root.join(SKILL_DOCUMENT), bytes))
        .map_err(|error| write_failed(&error.to_string()))?;
    Ok(PreparedSource {
        root,
        label: final_url.to_string(),
    })
}

/// 取来源到 `work_dir`（由调用方删除）；`client` 是不自己跟跳转的出网客户端。
pub async fn prepare_source(
    source: &SkillInstallSource,
    work_dir: &Path,
    client: &reqwest::Client,
) -> Result<PreparedSource, RemoteError> {
    match source {
        SkillInstallSource::Local { path } => {
            if !Path::new(path).is_absolute() {
                return Err(source_invalid("local path must be absolute"));
            }
            Ok(PreparedSource {
                root: PathBuf::from(path),
                label: path.clone(),
            })
        }
        SkillInstallSource::Git { url, reference } => {
            let root = work_dir.join("checkout");
            fetch_git(url, reference.as_deref(), &root).await?;
            Ok(PreparedSource {
                root,
                label: match reference {
                    None => url.clone(),
                    Some(reference) => format!("{url}#{reference}"),
                },
            })
        }
        SkillInstallSource::Url { url } => {
            let root = work_dir.join("extracted");
            let label = fetch_archive(client, url, &root).await?;
            Ok(PreparedSource { root, label })
        }
        SkillInstallSource::Document { url, name } => {
            prepare_document(client, url, name, work_dir).await
        }
    }
}
