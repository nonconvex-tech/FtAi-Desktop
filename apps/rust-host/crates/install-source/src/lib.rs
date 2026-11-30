//! 把远程来源取到本机，规则翻译自旧版 `plugin_source.rs`（0.12 的 `@ftai/install-source`，Skill 与能力包的安装共用）：
//! - git：只收 https、ssh 与 `git@主机:路径`，不得内嵌凭据；浅克隆，关掉仓库 hooks、不弹凭据输入，每条命令 120 秒；
//! - 下载：自己跟跳转以便逐跳检查地址（最多 10 次），超时 120 秒，按上限边读边计；
//! - zip 链接：只收 https，跳转也必须是 https，不得内嵌凭据，64 MiB，解包规则见 [`archive`]。
//!
//! 出网用调用方给的客户端（出网插件的 `no_redirect_client`，按设置页的代理；它不自己跟跳转）。撤销就是丢掉 future：
//! git 子进程随之结束（`kill_on_drop`）。市场索引与市场包的下载在 [`market`]。

mod archive;
pub mod market;

use std::ffi::OsString;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use ftai_remote::RemoteError;
use serde_json::json;
use sha2::{Digest, Sha256};
use url::Url;

pub use archive::{
    ArchiveError, ArchiveLinks, extract_npm_tarball, extract_zip, resolve_archive_link_target,
};

/// 来源不合规或取不到（地址协议、内嵌凭据、下载、git、解包失败）；`reason` 是技术说明，只记日志。
pub const SOURCE_INVALID: &str = "ftai-install/source-invalid";
/// 归档校验和（sha256）与市场声明不一致。
pub const INTEGRITY_MISMATCH: &str = "ftai-install/integrity-mismatch";

const MAX_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;
const REMOTE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_REDIRECTS: usize = 10;
const NO_HOOKS: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

/// 来源不合规或取不到。
pub fn source_invalid(reason: &str) -> RemoteError {
    RemoteError::new(
        SOURCE_INVALID,
        format!("install source is invalid: {reason}"),
    )
    .with_details(json!({ "reason": reason }))
}

/// 地址里带了用户名或密码。
pub fn has_credentials(url: &Url) -> bool {
    !url.username().is_empty() || url.password().is_some_and(|password| !password.is_empty())
}

/// 解析来源地址；`label` 是写进报错的来源种类（如 `Git`、`archive`）。
pub fn parse_source_url(value: &str, label: &str) -> Result<Url, RemoteError> {
    Url::parse(value).map_err(|_| source_invalid(&format!("invalid {label} URL")))
}

/// 起一条 git 命令，超时时结束它；非零退出时带上 git 的报错。
async fn run_git(args: Vec<OsString>) -> Result<(), RemoteError> {
    let mut command = tokio::process::Command::new("git");
    command
        .arg("-c")
        .arg(format!("core.hooksPath={NO_HOOKS}"))
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let child = command
        .spawn()
        .map_err(|error| source_invalid(&format!("failed to start git: {error}")))?;
    let output = match tokio::time::timeout(REMOTE_TIMEOUT, child.wait_with_output()).await {
        Err(_) => return Err(source_invalid("git timed out after 120 seconds")),
        Ok(output) => {
            output.map_err(|error| source_invalid(&format!("failed to start git: {error}")))?
        }
    };
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(source_invalid(&if stderr.is_empty() {
        let code = output
            .status
            .code()
            .map_or_else(|| "null".to_owned(), |code| code.to_string());
        format!("git exited with {code}")
    } else {
        stderr
    }))
}

/// 只收 https、ssh 与 `git@主机:路径`，https 不得带用户名、任何地址不得带密码（同旧版 `validate_git_source`）。
fn assert_git_url(source: &str) -> Result<(), RemoteError> {
    if source.starts_with("git@") && source.contains(':') {
        return Ok(());
    }
    let url = parse_source_url(source, "Git")?;
    if url.scheme() != "https" && url.scheme() != "ssh" {
        return Err(source_invalid("Git source must use HTTPS or SSH"));
    }
    if url.password().is_some_and(|password| !password.is_empty())
        || (url.scheme() == "https" && !url.username().is_empty())
    {
        return Err(source_invalid(
            "Git URL must not contain embedded credentials",
        ));
    }
    Ok(())
}

/// 浅克隆仓库到 `destination`（不能已存在），检出给定的 ref（没给时是默认分支）；空白的 ref 拒绝。
pub async fn fetch_git(
    url: &str,
    reference: Option<&str>,
    destination: &Path,
) -> Result<(), RemoteError> {
    assert_git_url(url)?;
    if reference.is_some_and(|reference| reference.trim().is_empty()) {
        return Err(source_invalid("Git ref must not be blank"));
    }
    let args = |items: &[&str]| -> Vec<OsString> { items.iter().map(OsString::from).collect() };
    let mut clone = args(&[
        "clone",
        "--depth",
        "1",
        "--no-tags",
        "--no-checkout",
        "--",
        url,
    ]);
    clone.push(destination.into());
    run_git(clone).await?;
    let mut checkout: Vec<OsString> = vec!["-C".into(), destination.into()];
    match reference {
        None => {
            checkout.extend(args(&["checkout", "--force", "HEAD"]));
            run_git(checkout).await
        }
        Some(reference) => {
            let mut fetch: Vec<OsString> = vec!["-C".into(), destination.into()];
            fetch.extend(args(&["fetch", "--depth", "1", "--", "origin", reference]));
            run_git(fetch).await?;
            checkout.extend(args(&["checkout", "--force", "--detach", "FETCH_HEAD"]));
            run_git(checkout).await
        }
    }
}

/// 下载，自己跟跳转以便逐跳检查地址（`allowed` 决定跳转到的地址能不能去）；按 `limit` 字节边读边计。
/// `client` 不能自己跟跳转。返回内容与跳转后的最终地址。
pub async fn download(
    client: &reqwest::Client,
    url: Url,
    allowed: impl Fn(&Url) -> bool,
    limit: usize,
) -> Result<(Vec<u8>, Url), RemoteError> {
    let fetch = async {
        let mut current = url;
        let mut hops = 0;
        loop {
            let mut response = client
                .get(current.clone())
                .send()
                .await
                .map_err(|error| source_invalid(&format!("download failed: {error}")))?;
            let status = response.status();
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok());
            if status.is_redirection()
                && let Some(location) = location
            {
                if hops >= MAX_REDIRECTS {
                    return Err(source_invalid("too many redirects"));
                }
                let next = current
                    .join(location)
                    .map_err(|error| source_invalid(&format!("download failed: {error}")))?;
                if !allowed(&next) {
                    // 同 0.12 的 `${next.protocol}`（带冒号）
                    return Err(source_invalid(&format!(
                        "redirect to {}: is not allowed",
                        next.scheme()
                    )));
                }
                current = next;
                hops += 1;
                continue;
            }
            if !status.is_success() {
                return Err(source_invalid(&format!(
                    "download failed with HTTP {}",
                    status.as_u16()
                )));
            }
            let too_large = || source_invalid(&format!("download exceeds the {limit}-byte limit"));
            if response
                .content_length()
                .is_some_and(|length| length > limit as u64)
            {
                return Err(too_large());
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|error| source_invalid(&format!("download failed: {error}")))?
            {
                if bytes.len() + chunk.len() > limit {
                    return Err(too_large());
                }
                bytes.extend_from_slice(&chunk);
            }
            return Ok((bytes, current));
        }
    };
    tokio::time::timeout(REMOTE_TIMEOUT, fetch)
        .await
        .unwrap_or_else(|_| Err(source_invalid("download timed out after 120 seconds")))
}

/// 是否为合法的 64 位十六进制 SHA-256 摘要。
pub fn is_sha256_hex(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// 核对字节内容的 SHA-256 与给定的 64 位十六进制摘要是否一致（不区分大小写）。
pub fn verify_sha256_hex(bytes: &[u8], expected_hex: &str) -> bool {
    if !is_sha256_hex(expected_hex) {
        return false;
    }
    let digest = Sha256::digest(bytes);
    let mut actual = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut actual, "{byte:02x}");
    }
    actual.eq_ignore_ascii_case(expected_hex.trim())
}

/// 下载 zip 解到 `destination`，返回跳转后的最终地址（记作安装来源）。
pub async fn fetch_archive(
    client: &reqwest::Client,
    source: &str,
    destination: &Path,
) -> Result<String, RemoteError> {
    fetch_archive_with_sha256(client, source, destination, None).await
}

/// 下载 zip，若给定 `expected_sha256` 则在解包前强制校验（不匹配返回 [`INTEGRITY_MISMATCH`]），再解到 `destination`。
pub async fn fetch_archive_with_sha256(
    client: &reqwest::Client,
    source: &str,
    destination: &Path,
    expected_sha256: Option<&str>,
) -> Result<String, RemoteError> {
    if let Some(expected) = expected_sha256
        && !is_sha256_hex(expected)
    {
        return Err(source_invalid("invalid archive sha256 digest"));
    }
    let url = parse_source_url(source, "archive")?;
    if url.scheme() != "https" {
        return Err(source_invalid("archive URL must use HTTPS"));
    }
    if has_credentials(&url) {
        return Err(source_invalid(
            "archive URL must not contain embedded credentials",
        ));
    }
    let allowed = |target: &Url| target.scheme() == "https" && !has_credentials(target);
    let (bytes, final_url) = download(client, url, allowed, MAX_ARCHIVE_BYTES).await?;
    if let Some(expected) = expected_sha256
        && !verify_sha256_hex(&bytes, expected)
    {
        return Err(RemoteError::new(
            INTEGRITY_MISMATCH,
            "downloaded archive does not match expected sha256",
        )
        .with_details(json!({})));
    }
    let destination = destination.to_owned();
    tokio::task::spawn_blocking(move || {
        extract_zip(&bytes, &destination, ArchiveLinks::Materialize)
    })
    .await
    .map_err(|error| source_invalid(&error.to_string()))?
    .map_err(|error| source_invalid(&error.0))?;
    Ok(final_url.to_string())
}
