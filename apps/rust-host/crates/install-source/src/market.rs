//! 市场包下载与 npm 压缩包校验，供数据源市场与能力包市场共用。
//! - 地址只收不含内嵌凭据的 https（本地测试或显式放行时可收 http），不限制主机；
//! - 以市场 User-Agent 发 GET，整体限时，按上限边读边计；跳转由调用方给的客户端跟随；
//! - npm 压缩包下载按标准布局 `<registry>/<package>/-/<unscoped>-<version>.tgz` 取回并强制校验 `sha512` 完整性哈希。

use std::time::Duration;

use base64::Engine;
use sha2::{Digest, Sha512};
use url::Url;

const USER_AGENT: &str = "FtAi-Desktop-Marketplace/1.0";
/// npm 市场包的默认下载超时与体积上限（64 MiB，数据源与能力包共用）。
pub const DEFAULT_NPM_TIMEOUT: Duration = Duration::from_secs(120);
pub const MAX_NPM_TARBALL_BYTES: usize = 64 * 1024 * 1024;

/// 市场下载的失败分类，调用方各自映射成稳定错误码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarketDownloadError {
    Status(u16),
    TooLarge(usize),
    Timeout(Duration),
    Network(String),
}

impl std::fmt::Display for MarketDownloadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MarketDownloadError::Status(status) => write!(formatter, "HTTP {status}"),
            MarketDownloadError::TooLarge(limit) => {
                write!(formatter, "response exceeds the {limit} byte limit")
            }
            MarketDownloadError::Timeout(timeout) => {
                write!(formatter, "timed out after {}ms", timeout.as_millis())
            }
            MarketDownloadError::Network(message) => formatter.write_str(message),
        }
    }
}

/// npm 压缩包下载与完整性校验失败的分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NpmTarballError {
    InvalidArgument(String),
    Download {
        error: MarketDownloadError,
        href: String,
    },
    IntegrityMismatch,
}

impl std::fmt::Display for NpmTarballError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NpmTarballError::InvalidArgument(message) => formatter.write_str(message),
            NpmTarballError::Download { error, href } => match error {
                MarketDownloadError::Status(status) => {
                    write!(formatter, "HTTP {status} for {href}")
                }
                MarketDownloadError::TooLarge(limit) => {
                    write!(formatter, "package exceeds the {limit} byte limit")
                }
                MarketDownloadError::Timeout(timeout) => {
                    write!(
                        formatter,
                        "download timed out after {}ms",
                        timeout.as_millis()
                    )
                }
                MarketDownloadError::Network(message) => formatter.write_str(message),
            },
            NpmTarballError::IntegrityMismatch => {
                formatter.write_str("downloaded tarball does not match its integrity")
            }
        }
    }
}

/// 解析市场地址：去掉首尾空白，只收 https（`allow_insecure` 时也收 http），不得带用户名或密码；不合规时为 None。
pub fn market_url(value: &str, allow_insecure: bool) -> Option<Url> {
    let url = Url::parse(value.trim()).ok()?;
    let scheme_allowed = url.scheme() == "https" || (allow_insecure && url.scheme() == "http");
    (scheme_allowed && url.username().is_empty() && url.password().is_none()).then_some(url)
}

/// 以市场 User-Agent 发 GET：整体限时（连接、等待与读取一并计时），声明长度或已读字节超过 `limit` 即停止。
pub async fn market_download(
    client: &reqwest::Client,
    url: Url,
    accept: Option<&str>,
    timeout: Duration,
    limit: usize,
) -> Result<Vec<u8>, MarketDownloadError> {
    let download = async {
        let mut request = client
            .get(url)
            .header(reqwest::header::USER_AGENT, USER_AGENT);
        if let Some(accept) = accept {
            request = request.header(reqwest::header::ACCEPT, accept);
        }
        let network = |error: reqwest::Error| MarketDownloadError::Network(error.to_string());
        let mut response = request.send().await.map_err(network)?;
        if !response.status().is_success() {
            return Err(MarketDownloadError::Status(response.status().as_u16()));
        }
        if response
            .content_length()
            .is_some_and(|length| length > limit as u64)
        {
            return Err(MarketDownloadError::TooLarge(limit));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            if bytes.len() + chunk.len() > limit {
                return Err(MarketDownloadError::TooLarge(limit));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    };
    tokio::time::timeout(timeout, download)
        .await
        .unwrap_or(Err(MarketDownloadError::Timeout(timeout)))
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
pub fn is_plain_version(version: &str) -> bool {
    !version.is_empty()
        && version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
}

/// 完整性哈希里的 SHA-512 摘要（64 字节）；不是 `sha512-<base64>` 时为 None。
pub fn sha512_of_integrity(integrity: &str) -> Option<Vec<u8>> {
    let encoded = integrity.trim().strip_prefix("sha512-")?;
    let digest = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    (digest.len() == 64).then_some(digest)
}

/// 包在下载源上的地址：npm 源的标准布局 `<源>/<包名>/-/<不带 scope 的名字>-<版本>.tgz`（npmjs 与 npmmirror 都是）。
pub fn tarball_url(registry: &str, package: &str, version: &str) -> Option<Url> {
    let base = if registry.ends_with('/') {
        registry.to_owned()
    } else {
        format!("{registry}/")
    };
    let base = Url::parse(&base).ok()?;
    if !matches!(base.scheme(), "http" | "https")
        || !base.username().is_empty()
        || base.password().is_some()
    {
        return None;
    }
    let file = package.rsplit('/').next()?;
    base.join(&format!("{package}/-/{file}-{version}.tgz")).ok()
}

/// 从 npm 下载源拉取压缩包并校验 `sha512` 完整性哈希，供数据源与能力包共用。
pub async fn fetch_npm_tarball(
    client: &reqwest::Client,
    registry: &str,
    package: &str,
    version: &str,
    integrity: &str,
    timeout: Duration,
    limit: usize,
) -> Result<Vec<u8>, NpmTarballError> {
    if !is_npm_package_name(package) || !is_plain_version(version) {
        return Err(NpmTarballError::InvalidArgument(
            "invalid npm package name or version".into(),
        ));
    }
    let expected = sha512_of_integrity(integrity)
        .ok_or_else(|| NpmTarballError::InvalidArgument("invalid sha512 integrity".into()))?;
    let url = tarball_url(registry, package, version)
        .ok_or_else(|| NpmTarballError::InvalidArgument("invalid registry URL".into()))?;
    let href = url.to_string();
    let archive = market_download(client, url, None, timeout, limit)
        .await
        .map_err(|error| NpmTarballError::Download { error, href })?;
    if Sha512::digest(&archive).as_slice() != expected.as_slice() {
        return Err(NpmTarballError::IntegrityMismatch);
    }
    Ok(archive)
}
