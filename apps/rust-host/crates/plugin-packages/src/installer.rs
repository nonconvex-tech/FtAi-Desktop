//! 插件目录（`FTAI_HOST_HOME/plugins/`）的安装、卸载与启动时的再核对，用随应用分发的 pnpm。
//!
//! 插件目录是一个普通的 pnpm 项目：`package.json` 的依赖就是装着的插件，`pnpm-lock.yaml` 锁定全部包，`pnpm-workspace.yaml`
//! 是 pnpm 自己记下的设置（见下），`node_modules/` 是安装结果，`.pnpm-home/` 是只给它用的包仓库、元数据缓存与状态（不碰用户
//! 自己的 pnpm 目录）。安装分两步：
//!
//! 1. 在暂存目录（`.staging/`，放着插件目录这三份文件的副本）里 `pnpm add --lockfile-only`：只解析、不下载包文件，得到
//!    装上之后的 lockfile；
//! 2. 按门禁核对这份 lockfile，全部通过才把三份文件搬回插件目录，`pnpm install --frozen-lockfile` 照它安装；安装失败时
//!    换回安装前的三份文件并照它们重新同步，插件目录与门禁拒绝时一样不变。
//!
//! 发布冷却同 0.12：保留 pnpm 11 默认的最短发布时长（1 天），有满一天的版本满足要求时装它，没有时才装新版本，并由 pnpm
//! 把这个版本记进 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`（卸载后不清）。pnpm 安装、卸载前都按冷却核对
//! lockfile，所以这份文件要随 lockfile 一起搬回插件目录；否则只要核对的缓存失效，目录里不满一天的包就让之后的操作全部失败。
//!
//! 这项核对要向源取 lockfile 里每个包的发布时间，带豁免的版本跳过它，pnpm 解析依赖时也还要向源取，所以已装的包在源里查不到时
//! （下架了、换了源）之后的安装都过不去。绕过去只能放宽核对（豁免、不核对 lockfile、取消冷却），安装不这样做：报
//! [`InstallError::InstalledUnavailable`]，指明是哪个插件。
//!
//! 卸载不引入新包，直接在插件目录里 `pnpm remove`。只有上面这种情况下它才跳过对旧 lockfile 的核对，否则用户没法摆脱那个插件；
//! 留下的包在下一次安装时照常核对。同一时间只做一项操作。装着哪些插件一律按插件目录里的文件再核对得出
//! （[`Installer::recheck`]），不另记一份。
//!
//! 插件市场的批量更新（[`Installer::install_verified_batch`]）先把全部包放进一次 `pnpm add`，整批过门禁、整批换进插件目录；
//! 整批失败时逐个再装一次，失败的那个不连累其余的。
//!
//! 本地包文件（[`Installer::install_tarball`]，开了 [`Installer::allow_local_tarballs`] 才行）：包文件复制进插件目录的
//! `tarballs/`，按包名、版本与内容哈希命名（重新打的同版本包是另一个文件，门禁拒绝时装着的那个不变），再
//! `pnpm add file:tarballs/<文件>`，门禁照常核对，它依赖的包照常从源上装。插件目录因此自成一体，用户删掉原来的包文件不影响
//! 之后的安装。装卸成功后，不再有插件引用的包文件删掉。

use std::collections::HashSet;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::contract::CONTRACT_VERSION;
use crate::gate::{
    Allowed, ManifestSource, Policy, Rechecked, Rejection, TARBALLS, Verified, recheck, verify,
};
use crate::lockfile::{Direct, Lockfile, Resolution};

/// 插件目录里 pnpm 的 lockfile。
pub const LOCKFILE: &str = "pnpm-lock.yaml";
/// 找查不到的包时同时问源的请求数。
const REGISTRY_PROBES: usize = 8;
const MANIFEST: &str = "package.json";
/// 让目录自成 workspace 根的文件（见 [`Installer::prepare`]），pnpm 往里记 `minimumReleaseAgeExclude`。
const WORKSPACE: &str = "pnpm-workspace.yaml";
/// 取白名单与 package.json 的超时（同 0.12 门禁）。
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// 报错时带上的 pnpm 输出末尾长度。
const OUTPUT_TAIL: usize = 2000;
/// 本地包文件里 package.json 的大小上限：读之前就挡住解出来格外大的。
const MAX_MANIFEST: u64 = 1024 * 1024;

/// 随应用分发的 pnpm，以 Node 方式运行。
#[derive(Debug, Clone)]
pub struct Pnpm {
    /// 运行 pnpm 的可执行文件：打包后是应用自带的 Electron，开发与测试时可以是 node。
    pub node: PathBuf,
    /// pnpm 的入口脚本（`pnpm/bin/pnpm.mjs`）。
    pub entry: PathBuf,
    /// node 垫片所在的目录：pnpm 执行安装脚本时从 PATH 找 node，垫片转回 `node`（用户机器上未必装了 Node）。
    pub shims: PathBuf,
}

impl Pnpm {
    async fn run(&self, cwd: &Path, args: &[&str]) -> anyhow::Result<()> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let path = std::env::join_paths(
            std::iter::once(self.shims.clone()).chain(std::env::split_paths(&path)),
        )?;
        let output = Command::new(&self.node)
            .arg("--expose-internals")
            .arg(&self.entry)
            .args(args)
            .current_dir(cwd)
            .env("ELECTRON_RUN_AS_NODE", "1")
            .env("FTAI_NODE_EXECUTABLE", &self.node)
            .env("PATH", path)
            .stdin(std::process::Stdio::null())
            .output()
            .await?;
        if output.status.success() {
            return Ok(());
        }
        let text =
            String::from_utf8_lossy(&output.stdout) + String::from_utf8_lossy(&output.stderr);
        let tail: String = {
            let chars: Vec<char> = text.trim().chars().collect();
            chars[chars.len().saturating_sub(OUTPUT_TAIL)..]
                .iter()
                .collect()
        };
        anyhow::bail!("pnpm {} failed ({}): {tail}", args.join(" "), output.status)
    }
}

/// 安装的失败。
#[derive(Debug)]
pub enum InstallError {
    /// 门禁拒绝。
    Rejected(Rejection),
    /// 要装的不是「包名」或「包名@版本或范围」。
    InvalidSpec(String),
    /// 本地包文件读不出来，或里面的 package.json 没有合法的包名与版本。
    InvalidTarball(String),
    /// 已装的这些插件（或它们依赖的包）在源里查不到，pnpm 核对 lockfile 过不去。
    InstalledUnavailable { plugins: Vec<String> },
    /// 源上这个版本（`包名@版本`）的完整性哈希不是要求的那个（[`Installer::install_verified`]）。
    IntegrityMismatch(String),
    /// pnpm 或文件操作失败。
    Failed(anyhow::Error),
}

impl InstallError {
    pub fn code(&self) -> &'static str {
        match self {
            InstallError::Rejected(rejection) => rejection.code(),
            InstallError::InvalidSpec(_) => "invalid_spec",
            InstallError::InvalidTarball(_) => "invalid_tarball",
            InstallError::InstalledUnavailable { .. } => "installed_plugin_unavailable",
            InstallError::IntegrityMismatch(_) => "integrity_mismatch",
            InstallError::Failed(_) => "install_failed",
        }
    }
}

impl std::fmt::Display for InstallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InstallError::Rejected(rejection) => write!(f, "{rejection}"),
            InstallError::InvalidSpec(spec) => write!(f, "invalid plugin spec {spec}"),
            InstallError::InvalidTarball(reason) => write!(f, "invalid plugin tarball: {reason}"),
            InstallError::InstalledUnavailable { plugins } => {
                write!(f, "{}: {}", self.code(), plugins.join(", "))
            }
            InstallError::IntegrityMismatch(package) => {
                write!(
                    f,
                    "{package} on the registry does not match the expected integrity"
                )
            }
            InstallError::Failed(error) => write!(f, "{error:#}"),
        }
    }
}

impl std::error::Error for InstallError {}

impl From<anyhow::Error> for InstallError {
    fn from(error: anyhow::Error) -> InstallError {
        InstallError::Failed(error)
    }
}

impl From<std::io::Error> for InstallError {
    fn from(error: std::io::Error) -> InstallError {
        InstallError::Failed(error.into())
    }
}

/// 包里的一个文件：package.json 里写的是包内的相对路径，不能指到包外。
fn inside(package_dir: &Path, path: &str, field: &str, name: &str) -> anyhow::Result<PathBuf> {
    let relative = Path::new(path);
    anyhow::ensure!(
        !path.is_empty()
            && relative
                .components()
                .all(|part| matches!(part, Component::Normal(_) | Component::CurDir)),
        "{field} of {name} must be a path inside the package"
    );
    Ok(package_dir.join(relative))
}

fn package_name(manifest: &Value) -> &str {
    manifest
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("the plugin")
}

/// 一个插件包的后端入口（package.json 的 `ftai.host`）；只有界面一半的插件没有。
pub fn host_entry(package_dir: &Path, manifest: &Value) -> anyhow::Result<Option<PathBuf>> {
    match manifest.pointer("/ftai/host") {
        None => Ok(None),
        Some(Value::String(host)) => {
            inside(package_dir, host, "ftai.host", package_name(manifest)).map(Some)
        }
        Some(_) => anyhow::bail!("ftai.host of {} must be a path", package_name(manifest)),
    }
}

/// 包里除 `ftai.host` 之外还要加载的一个 cordis 插件（`ftai.plugins` 的一项）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostRow {
    /// 模块的绝对路径。
    pub entry: String,
    /// 写在清单里的配置，按这个模块自己的 `Config` 校验。
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub config: Value,
}

/// 同一个包里再加载的插件（package.json 的 `ftai.plugins`，对应 0.12 `cordis.patch.yml` 的 `insert`）。只有包内的路径与配置：
/// 不允许覆盖其他插件，所以这里写不了别的行。没有入口的包没有地方挂这些行，写了算清单错误。
pub fn host_rows(package_dir: &Path, manifest: &Value) -> anyhow::Result<Vec<HostRow>> {
    let Some(rows) = manifest.pointer("/ftai/plugins") else {
        return Ok(Vec::new());
    };
    let name = package_name(manifest);
    anyhow::ensure!(
        manifest.pointer("/ftai/host").is_some(),
        "ftai.plugins of {name} needs ftai.host"
    );
    let rows = rows
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("ftai.plugins of {name} must be an array"))?;
    rows.iter()
        .map(|row| {
            let row = row.as_object().ok_or_else(|| {
                anyhow::anyhow!("an item of ftai.plugins of {name} must be an object")
            })?;
            if let Some(key) = row
                .keys()
                .find(|key| !matches!(key.as_str(), "entry" | "config"))
            {
                anyhow::bail!("ftai.plugins of {name} has an unknown field \"{key}\"");
            }
            let entry = row
                .get("entry")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("an item of ftai.plugins of {name} has no entry"))?;
            let entry = inside(package_dir, entry, "ftai.plugins", name)?;
            Ok(HostRow {
                entry: entry.to_string_lossy().into_owned(),
                config: row.get("config").cloned().unwrap_or(Value::Null),
            })
        })
        .collect()
}

/// 插件的界面一半（package.json 的 `ftai.client`）：产物的入口与它引用的其他行（界面插件的启动图里的行 id）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientHalf {
    /// 产物（SDK 的 Vite 预设打出的 `client.js`）的绝对路径。
    pub entry: PathBuf,
    pub external: Vec<String>,
}

/// 一个插件包的界面一半；没有界面一半的插件没有。写法：`{ "entry": "./lib/client.js", "external": ["@ftai/client-vue"] }`。
pub fn client_half(package_dir: &Path, manifest: &Value) -> anyhow::Result<Option<ClientHalf>> {
    let Some(client) = manifest.pointer("/ftai/client") else {
        return Ok(None);
    };
    let name = package_name(manifest);
    let entry = client
        .get("entry")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("ftai.client of {name} has no entry"))?;
    let external = match client.get("external") {
        None => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str().map(str::to_owned).ok_or_else(|| {
                    anyhow::anyhow!("ftai.client.external of {name} must list package names")
                })
            })
            .collect::<anyhow::Result<_>>()?,
        Some(_) => anyhow::bail!("ftai.client.external of {name} must be a list"),
    };
    Ok(Some(ClientHalf {
        entry: inside(package_dir, entry, "ftai.client.entry", name)?,
        external,
    }))
}

/// npm 的包名：可选的 `@scope/`，小写字母、数字与 `-._~`，不以 `.`、`_` 开头；也不以 `-` 开头（会被 pnpm 当成选项）。
pub fn valid_name(name: &str) -> bool {
    let part = |part: &str| {
        !part.is_empty()
            && !part.starts_with(['.', '_', '-'])
            && part
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-._~".contains(c))
    };
    match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, name)| part(scope) && part(name)),
        None => part(name),
    }
}

/// 要装的包：「包名」或「包名@版本、范围或标签」，给出交给 pnpm 的写法；只写包名时装最新版（已装着时即升级）。
/// 插件目录的 package.json 里引用的 `tarballs/` 下的包文件名。装的时候写的是 `file:tarballs/<文件>`，但 Windows 上 pnpm
/// 把它改写成 `file:tarballs\<文件>`，两种分隔符都认，否则刚装的包文件会被当成没人引用删掉、插件随之加载不起来。
fn referenced_tarballs(manifest: &Value) -> HashSet<String> {
    manifest
        .get("dependencies")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(_, spec)| spec.as_str()?.strip_prefix("file:"))
        .filter_map(|path| path.strip_prefix(TARBALLS)?.strip_prefix(['/', '\\']))
        .map(str::to_owned)
        .collect()
}

/// 只认注册表上的写法：`file:`、`link:`、git 与 URL 在解析时就会去读本地目录或拉仓库，等不到门禁核对，所以先在这里拒绝；
/// 也挡住以 `-` 开头、会被 pnpm 当成选项的参数。
fn registry_spec(spec: &str) -> Option<String> {
    let (name, range) = match spec.get(1..).and_then(|rest| rest.find('@')) {
        Some(at) => (&spec[..=at], &spec[at + 2..]),
        None => (spec, "latest"),
    };
    let range_ok = !range.is_empty()
        && !range.starts_with('-')
        && range
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-+^~<>=|* ".contains(c));
    (valid_name(name) && range_ok).then(|| format!("{name}@{range}"))
}

/// npm 包的 .tgz 里的 package.json：顶层目录（npm 打包时是 `package/`）下的那一份。
fn manifest_in(tarball: impl Read) -> anyhow::Result<Value> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(tarball));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let parts: Vec<_> = path
            .components()
            .filter(|part| !matches!(part, Component::CurDir))
            .collect();
        let top_level = matches!(parts.as_slice(), [Component::Normal(_), Component::Normal(file)] if *file == MANIFEST);
        if !top_level {
            continue;
        }
        anyhow::ensure!(entry.size() <= MAX_MANIFEST, "package.json is too large");
        let mut text = Vec::new();
        entry.read_to_end(&mut text)?;
        return Ok(serde_json::from_slice(&text)?);
    }
    anyhow::bail!("no package.json in the tarball")
}

/// 一个本地包文件（.tgz）里的 package.json。
pub fn tarball_manifest(path: &Path) -> anyhow::Result<Value> {
    manifest_in(std::fs::File::open(path)?)
}

/// 版本号能放进文件名：semver 用到的字符（`1.2.3-rc.1+build`）。
fn file_safe_version(version: &str) -> bool {
    !version.is_empty()
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
}

/// 本地包文件复制进 `tarballs/` 时的文件名：包名（去掉 `@`、`/` 换成 `-`）、版本与内容 SHA-256 的前 12 位。
fn tarball_file(name: &str, version: &str, bytes: &[u8]) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(bytes);
    let hash: String = digest[..6]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let name = name.trim_start_matches('@').replace('/', "-");
    format!("{name}-{version}-{hash}.tgz")
}

/// 要求直接安装的包是某个确定的包文件（[`Installer::install_verified`]）：`名字@版本` 与完整性哈希。
struct Expected {
    id: String,
    integrity: String,
}

/// 插件市场的精确版本：交给 pnpm 的写法与要求的包文件。只认精确版本，范围或标签解析出的版本未必是要求的那个。
fn verified_spec(
    name: &str,
    version: &str,
    integrity: &str,
) -> Result<(String, Expected), InstallError> {
    let spec = format!("{name}@{version}");
    let exact = valid_name(name)
        && version.starts_with(|c: char| c.is_ascii_digit())
        && file_safe_version(version);
    let Some(spec) = registry_spec(&spec).filter(|_| exact) else {
        return Err(InstallError::InvalidSpec(spec));
    };
    let expected = Expected {
        id: spec.clone(),
        integrity: integrity.to_owned(),
    };
    Ok((spec, expected))
}

/// 插件市场批量安装的一项：精确的包名、版本与市场审核过的完整性哈希（同 [`Installer::install_verified`]）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct VerifiedInstallItem {
    pub name: String,
    pub version: String,
    pub integrity: String,
}

/// [`Installer::install_verified_batch`] 的结论：每项或装上、或失败（包名与原样的 [`InstallError`]）。
#[derive(Debug, Default)]
pub struct BatchInstallOutcome {
    pub succeeded: Vec<String>,
    pub failed: Vec<(String, InstallError)>,
}

/// 要装的本地包文件：内容（读一次，复制与核对用的是同一份）与它在 `tarballs/` 里的文件名。
struct LocalTarball {
    bytes: Vec<u8>,
    file: String,
}

/// lockfile 里来自源的包（不是本地包文件，也不是 git、目录等）。
fn on_registry(resolution: &Resolution) -> bool {
    resolution.kind.is_none()
        && !resolution
            .tarball
            .as_deref()
            .is_some_and(|tarball| tarball.starts_with("file:"))
}

/// 取一个直接安装的包的 package.json：插件目录里装着同一版本的读本地文件；否则（只在安装时）向源取。本地包文件从包文件里读。
struct Manifests<'a> {
    /// 装着的包（`node_modules/`）所在的插件目录。
    dir: &'a Path,
    /// lockfile 所在的目录，本地包文件的相对路径从这里算：安装时是暂存目录。
    root: &'a Path,
    registry: Option<(&'a str, &'a reqwest::Client)>,
}

impl Manifests<'_> {
    fn local(&self, name: &str, version: &str) -> Option<Value> {
        let path = self.dir.join("node_modules").join(name).join(MANIFEST);
        let manifest: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        (manifest.get("version").and_then(Value::as_str) == Some(version)).then_some(manifest)
    }
}

impl ManifestSource for Manifests<'_> {
    fn manifest(&self, plugin: &Direct) -> BoxFuture<'_, anyhow::Result<Value>> {
        let (name, version) = (
            plugin.name.clone(),
            plugin.version.clone().unwrap_or_default(),
        );
        if let Some(path) = &plugin.tarball {
            let file = self.root.join(path);
            return async move {
                let manifest =
                    tokio::task::spawn_blocking(move || tarball_manifest(&file)).await??;
                anyhow::ensure!(
                    manifest.get("name").and_then(Value::as_str) == Some(name.as_str())
                        && manifest.get("version").and_then(Value::as_str)
                            == Some(version.as_str()),
                    "the tarball is not {name}@{version}"
                );
                Ok(manifest)
            }
            .boxed();
        }
        let local = self.local(&name, &version);
        async move {
            if let Some(manifest) = local {
                return Ok(manifest);
            }
            let (registry, http) = self
                .registry
                .ok_or_else(|| anyhow::anyhow!("{name}@{version} is not installed"))?;
            // 版本文档带着 package.json 的全部字段（含 `ftai`）；scope 的斜杠要编码
            let url = format!("{registry}{}/{version}", name.replace('/', "%2f"));
            let manifest: Value = http
                .get(&url)
                .timeout(FETCH_TIMEOUT)
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            anyhow::ensure!(
                manifest.get("version").and_then(Value::as_str) == Some(version.as_str()),
                "registry returned a different version"
            );
            Ok(manifest)
        }
        .boxed()
    }
}

/// 源上一个包的发布信息（[`Installer::inspect`]）：按包名安装商店外的插件之前给用户看。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PublishedPackage {
    /// 要看的精确版本；只写了包名、范围或标签时为 None，下面版本才有的几项也没有（实际装哪个版本受发布冷却约束，这里说不准）。
    pub version: Option<String>,
    /// 发布这个版本的 npm 账号；没有版本时是包的第一个维护者。
    pub publisher: Option<String>,
    /// 这个版本的发布时间（RFC 3339，源上的原样）。
    pub published_at: Option<String>,
    /// 这个版本的 `ftai.contract` 与 `ftai.capabilities`（原样的字符串）；界面据此判断要不要声明（契约下限不低于 2.3.0）。
    pub contract: Option<String>,
    pub capabilities: Option<Vec<String>>,
}

/// 源上的包元数据最多读这么多：插件的包元数据一般在几十 KiB 以内，过大的不读，按取不到处理。
const MAX_PACKUMENT_BYTES: usize = 8 * 1024 * 1024;

/// 插件目录与安装策略。
pub struct Installer {
    dir: PathBuf,
    pnpm: Pnpm,
    /// 门禁的策略：源、契约版本与组合提供的行。白名单不在其中（安装时现取，见 [`Self::allowlist`]）。源可以在运行中换
    /// （[`Self::set_registry`]），每次操作开始时取一份，操作期间不变。
    policy: std::sync::RwLock<Policy>,
    /// 白名单地址；None 表示不核对白名单。
    allowlist_url: Option<String>,
    http: reqwest::Client,
    /// 同一时间只做一项操作：两次安装交错会互相覆盖 package.json 与 lockfile。
    busy: tokio::sync::Mutex<()>,
}

impl Installer {
    /// `registry` 是唯一允许的 npm 源（http(s) 地址），`app_rows` 是宿主组合里应用自己的行（[`Policy::app_rows`]）。
    pub fn new(
        dir: PathBuf,
        pnpm: Pnpm,
        registry: &str,
        allowlist_url: Option<String>,
        app_rows: Vec<String>,
    ) -> anyhow::Result<Installer> {
        Ok(Installer {
            dir,
            pnpm,
            policy: std::sync::RwLock::new(Policy::new(
                registry,
                None,
                CONTRACT_VERSION,
                app_rows,
            )?),
            allowlist_url,
            // 同 0.12 门禁：取白名单与 package.json 不走应用的出网代理（pnpm 自己的请求也不走）
            http: reqwest::Client::new(),
            busy: tokio::sync::Mutex::new(()),
        })
    }

    /// 允许从本地包文件安装插件（[`Policy::local_tarballs`]）。
    pub fn allow_local_tarballs(mut self) -> Installer {
        self.policy.get_mut().unwrap().local_tarballs = true;
        self
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// 当前的门禁策略（一份副本）。
    fn policy(&self) -> Policy {
        self.policy.read().unwrap().clone()
    }

    /// 当前唯一允许的 npm 源（以 `/` 结尾）。
    pub fn registry(&self) -> String {
        self.policy.read().unwrap().registry.clone()
    }

    /// 换一个 npm 源，之后的安装、卸载与再核对都用它。等进行中的操作结束再换，一次操作不会前后用两个源。
    ///
    /// 已装的插件不受影响：pnpm 对源上的包只在 lockfile 里记完整性哈希、不记下载地址，门禁按「没有下载地址，或以当前源开头」
    /// 放行（`gate::from_registry`）。
    pub async fn set_registry(&self, registry: &str) -> anyhow::Result<()> {
        let _busy = self.busy.lock().await;
        let current = self.policy();
        let next = Policy::new(registry, None, &current.contract, current.app_rows.clone())?;
        self.policy.write().unwrap().registry = next.registry;
        Ok(())
    }

    /// 向当前的源取一个包的发布信息（[`PublishedPackage`]）。`version` 只认精确版本，其余（范围、标签、不写）按 None：只给
    /// 包的维护者。包不存在、源不可用、元数据过大时报错。
    pub async fn inspect(
        &self,
        name: &str,
        version: Option<&str>,
    ) -> anyhow::Result<PublishedPackage> {
        anyhow::ensure!(valid_name(name), "not a package name: {name:?}");
        let url = format!("{}{}", self.registry(), name.replace('/', "%2f"));
        let response = self
            .http
            .get(&url)
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(FETCH_TIMEOUT)
            .send()
            .await?
            .error_for_status()?;
        anyhow::ensure!(
            response
                .content_length()
                .is_none_or(|length| length <= MAX_PACKUMENT_BYTES as u64),
            "the package metadata of {name} is too large"
        );
        let bytes = response.bytes().await?;
        anyhow::ensure!(
            bytes.len() <= MAX_PACKUMENT_BYTES,
            "the package metadata of {name} is too large"
        );
        let packument: Value = serde_json::from_slice(&bytes)?;
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let maintainer = packument
            .pointer("/maintainers/0/name")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let Some(version) = version.filter(|version| packument["versions"].get(*version).is_some())
        else {
            return Ok(PublishedPackage {
                publisher: maintainer,
                ..PublishedPackage::default()
            });
        };
        let document = &packument["versions"][version];
        Ok(PublishedPackage {
            version: Some(version.to_owned()),
            publisher: document
                .pointer("/_npmUser/name")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or(maintainer),
            published_at: packument["time"].get(version).and_then(text),
            contract: document.pointer("/ftai/contract").and_then(text),
            capabilities: document
                .pointer("/ftai/capabilities")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(text).collect()),
        })
    }

    /// 宿主组合里应用自己的行（[`Policy::app_rows`]）：插件市场据此判断一个版本的界面一半能不能在这个组合里跑。
    pub fn app_rows(&self) -> Vec<String> {
        self.policy.read().unwrap().app_rows.clone()
    }

    /// 插件目录直接安装的插件与版本（按 lockfile，不核对）：插件市场据此判断装着哪个版本，含再核对没通过的。
    /// 不排队：lockfile 是原子替换的，读到的是某次操作之前或之后的样子。
    pub async fn installed_versions(&self) -> anyhow::Result<Vec<(String, String)>> {
        let lockfile = match tokio::fs::read_to_string(self.dir.join(LOCKFILE)).await {
            Ok(text) => Lockfile::parse(&text)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Lockfile::default(),
            Err(error) => return Err(error.into()),
        };
        Ok(lockfile
            .direct
            .into_iter()
            .filter_map(|direct| Some((direct.name, direct.version?)))
            .collect())
    }

    /// 已装插件的包目录。
    pub fn package_dir(&self, plugin: &Verified) -> PathBuf {
        self.dir.join("node_modules").join(&plugin.name)
    }

    /// 按插件目录里的 lockfile 与已装的 package.json 再核对一遍：不联网，白名单只在安装时核对（同 0.12）。
    /// 还没装过插件时为空。
    pub async fn recheck(&self) -> anyhow::Result<Rechecked> {
        let _busy = self.busy.lock().await;
        self.recheck_unlocked().await
    }

    async fn recheck_unlocked(&self) -> anyhow::Result<Rechecked> {
        let lockfile = match tokio::fs::read_to_string(self.dir.join(LOCKFILE)).await {
            Ok(text) => Lockfile::parse(&text)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Lockfile::default(),
            Err(error) => return Err(error.into()),
        };
        let manifests = Manifests {
            dir: &self.dir,
            root: &self.dir,
            registry: None,
        };
        Ok(recheck(&lockfile, &self.policy(), &manifests).await)
    }

    /// 安装或升级一个插件（`spec` 是「包名」或「包名@版本、范围或标签」，只写包名时装最新版，受发布冷却约束）。
    /// 门禁拒绝或安装失败时插件目录不变。
    pub async fn install(&self, spec: &str) -> Result<(), InstallError> {
        let Some(spec) = registry_spec(spec) else {
            return Err(InstallError::InvalidSpec(spec.to_owned()));
        };
        self.add(&[spec], None, &[]).await
    }

    /// 装一个确定的包文件：精确的「包名@版本」，并且源上这个版本的完整性哈希必须是 `integrity`（插件市场审核过的那个），
    /// 否则报 [`InstallError::IntegrityMismatch`]，插件目录不变。传递依赖照常过门禁与发布冷却；只有这一个版本满足要求，
    /// 冷却不会让它装成别的版本。
    pub async fn install_verified(
        &self,
        name: &str,
        version: &str,
        integrity: &str,
    ) -> Result<(), InstallError> {
        let (spec, expected) = verified_spec(name, version, integrity)?;
        self.add(&[spec], None, &[expected]).await
    }

    /// 插件市场的批量安装（「全部更新」），每项同 [`Self::install_verified`]。先把全部合法的项放进一次安装：门禁与完整性
    /// 整批核对，整批换进插件目录，只跑一次 `pnpm add` 与 `pnpm install`。整批失败时逐个再装：失败的那个（源上还没同步、
    /// 哈希不对、门禁拒绝、安装脚本报错）不连累其余的，装上的各自已经换进插件目录。
    ///
    /// 已装的插件在源上查不到（[`InstallError::InstalledUnavailable`]）时插件目录本身过不了核对，哪一项都装不上：整批与逐个时
    /// 遇到它都不再往下装，剩下的项记同一个错误，不逐个等源的超时。
    pub async fn install_verified_batch(
        &self,
        items: &[VerifiedInstallItem],
    ) -> BatchInstallOutcome {
        let mut outcome = BatchInstallOutcome::default();
        let (mut names, mut specs, mut expected) = (Vec::new(), Vec::new(), Vec::new());
        for item in items {
            match verified_spec(&item.name, &item.version, &item.integrity) {
                Ok((spec, wanted)) => {
                    names.push(item.name.clone());
                    specs.push(spec);
                    expected.push(wanted);
                }
                Err(error) => outcome.failed.push((item.name.clone(), error)),
            }
        }
        // 只有一项时逐个装就是一次安装
        if names.len() > 1 {
            match self.add(&specs, None, &expected).await {
                Ok(()) => {
                    outcome.succeeded = names;
                    return outcome;
                }
                Err(InstallError::InstalledUnavailable { plugins }) => {
                    outcome.failed.extend(names.into_iter().map(|name| {
                        let plugins = plugins.clone();
                        (name, InstallError::InstalledUnavailable { plugins })
                    }));
                    return outcome;
                }
                Err(error) => {
                    tracing::info!(
                        "installing the plugins together failed, one by one now: {error}"
                    )
                }
            }
        }
        let mut blocked: Option<Vec<String>> = None;
        for ((name, spec), wanted) in names.into_iter().zip(specs).zip(expected) {
            let installed = match &blocked {
                Some(plugins) => Err(InstallError::InstalledUnavailable {
                    plugins: plugins.clone(),
                }),
                None => self.add(&[spec], None, &[wanted]).await,
            };
            match installed {
                Ok(()) => outcome.succeeded.push(name),
                Err(error) => {
                    if let InstallError::InstalledUnavailable { plugins } = &error {
                        blocked = Some(plugins.clone());
                    }
                    outcome.failed.push((name, error));
                }
            }
        }
        outcome
    }

    /// 从本地包文件（npm 包的 .tgz）安装或升级一个插件，只在 [`Self::allow_local_tarballs`] 之后。包名与版本取自包里的
    /// package.json，返回包名。门禁拒绝或安装失败时插件目录不变。
    pub async fn install_tarball(&self, path: &Path) -> Result<String, InstallError> {
        if !self.policy.read().unwrap().local_tarballs {
            return Err(InstallError::InvalidSpec(path.display().to_string()));
        }
        let source = path.to_owned();
        let read = tokio::task::spawn_blocking(move || -> anyhow::Result<(Vec<u8>, Value)> {
            let bytes = std::fs::read(&source)?;
            let manifest = manifest_in(bytes.as_slice())?;
            Ok((bytes, manifest))
        })
        .await
        .map_err(anyhow::Error::from)?;
        let (bytes, manifest) =
            read.map_err(|error| InstallError::InvalidTarball(format!("{error:#}")))?;
        let field = |key: &str| manifest.get(key).and_then(Value::as_str).map(str::to_owned);
        let (Some(name), Some(version)) = (field("name"), field("version")) else {
            return Err(InstallError::InvalidTarball(
                "package.json has no name or version".into(),
            ));
        };
        if !valid_name(&name) || !file_safe_version(&version) {
            return Err(InstallError::InvalidTarball(format!(
                "{name}@{version} is not a valid package name and version"
            )));
        }
        let file = tarball_file(&name, &version, &bytes);
        let spec = format!("file:{TARBALLS}/{file}");
        self.add(&[spec], Some(LocalTarball { bytes, file }), &[])
            .await?;
        Ok(name)
    }

    /// 安装：暂存、核对、换进插件目录（见模块说明）。`specs` 一起装：全部通过才换进插件目录，否则插件目录不变。
    async fn add(
        &self,
        specs: &[String],
        tarball: Option<LocalTarball>,
        expected: &[Expected],
    ) -> Result<(), InstallError> {
        let _busy = self.busy.lock().await;
        self.prepare(&self.dir).await?;
        // 暂存目录不论结论如何都删掉；装上时其中的三份文件已经搬进插件目录
        let staging = self.dir.join(".staging");
        let _ = tokio::fs::remove_dir_all(&staging).await;
        let installed = match self
            .stage(&staging, specs, tarball.as_ref(), expected)
            .await
        {
            Ok(()) => {
                self.apply(
                    &staging,
                    tarball.as_ref().map(|tarball| tarball.file.as_str()),
                )
                .await
            }
            Err(error) => Err(error),
        };
        let _ = tokio::fs::remove_dir_all(&staging).await;
        if installed.is_ok() {
            self.prune_tarballs().await;
        }
        match installed {
            Err(InstallError::Failed(error)) => {
                let plugins = self.unavailable_plugins(&error).await;
                Err(if plugins.is_empty() {
                    InstallError::Failed(error)
                } else {
                    InstallError::InstalledUnavailable { plugins }
                })
            }
            other => other,
        }
    }

    /// pnpm 的失败是不是查不到已装的包造成的：是的话给出造成它的插件（包名），否则为空。只有 pnpm 明确说查不到 lockfile 里的包
    /// 才问源，其余失败（如源不通）不问，免得逐个等超时。问源是为了确认并找全：要升级到的版本不存在时 pnpm 点名的也是已装的
    /// 包，而装着的版本还在，不算；问不到源的按还在算，不错怪插件。
    async fn unavailable_plugins(&self, error: &anyhow::Error) -> Vec<String> {
        let lockfile = match tokio::fs::read_to_string(self.dir.join(LOCKFILE)).await {
            Ok(text) => Lockfile::parse(&text).unwrap_or_default(),
            Err(_) => Lockfile::default(),
        };
        if !reports_locked_package_gone(&format!("{error:#}"), &lockfile) {
            return Vec::new();
        }
        let packages: Vec<String> = lockfile
            .packages
            .iter()
            .filter(|(_, resolution)| on_registry(resolution))
            .map(|(package, _)| package.clone())
            .collect();
        let gone: HashSet<String> = futures::stream::iter(packages)
            .map(|package| async move {
                let gone = self.gone_from_registry(&package).await;
                gone.then_some(package)
            })
            .buffer_unordered(REGISTRY_PROBES)
            .filter_map(futures::future::ready)
            .collect()
            .await;
        lockfile.direct_reaching(&gone)
    }

    /// 源上明确没有这个包的这个版本（`名字@版本`）。
    async fn gone_from_registry(&self, package: &str) -> bool {
        let Some((name, version)) = package.rsplit_once('@') else {
            return false;
        };
        // 同 [`Manifests`]：scope 的斜杠要编码
        let url = format!("{}{}/{version}", self.registry(), name.replace('/', "%2f"));
        self.http
            .get(&url)
            .timeout(FETCH_TIMEOUT)
            .send()
            .await
            .is_ok_and(|response| response.status() == reqwest::StatusCode::NOT_FOUND)
    }

    /// 把暂存目录里核对过的三份文件换进插件目录，`pnpm install --frozen-lockfile` 照它安装。要装的是本地包文件时
    /// （`new_tarball` 是它在 `tarballs/` 里的文件名），先把它放进插件目录的 `tarballs/`：照新 lockfile 安装时要读它。
    ///
    /// 门禁之后安装仍可能失败（如依赖带安装脚本，pnpm 11 默认不运行并报错，同 0.12）。这时插件目录换回安装前的样子：
    /// 否则插件目录记着没装成的插件，启动时的再核对把它当作已装，之后的安装也照样失败。
    async fn apply(&self, staging: &Path, new_tarball: Option<&str>) -> Result<(), InstallError> {
        let previous = staging.join("previous");
        tokio::fs::create_dir_all(&previous).await?;
        for file in [MANIFEST, LOCKFILE, WORKSPACE] {
            match tokio::fs::copy(self.dir.join(file), previous.join(file)).await {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                copied => {
                    copied?;
                }
            }
        }
        // 这次新放进去的包文件：装失败时删掉。同名的已经在了就是同一份内容（按内容命名），不动它
        let mut placed = None;
        let applied: anyhow::Result<()> = async {
            if let Some(file) = new_tarball {
                let target = self.dir.join(TARBALLS).join(file);
                if !tokio::fs::try_exists(&target).await? {
                    tokio::fs::create_dir_all(self.dir.join(TARBALLS)).await?;
                    tokio::fs::rename(staging.join(TARBALLS).join(file), &target).await?;
                    placed = Some(target);
                }
            }
            // 各自原子替换。冷却的豁免最先换：多出的豁免对旧 lockfile 无害，反过来新 lockfile 会过不了冷却的核对
            for file in [WORKSPACE, LOCKFILE, MANIFEST] {
                tokio::fs::rename(staging.join(file), self.dir.join(file)).await?;
            }
            self.pnpm(&self.dir, &["install", "--frozen-lockfile"])
                .await
        }
        .await;
        if applied.is_err() {
            self.restore(&previous).await;
            if let Some(placed) = placed {
                let _ = tokio::fs::remove_file(placed).await;
            }
        }
        Ok(applied?)
    }

    /// 删掉 `tarballs/` 里没有插件再引用的包文件（插件目录的 package.json 里写的 `file:tarballs/<文件>`）。删不掉只记日志。
    async fn prune_tarballs(&self) {
        let pruned: anyhow::Result<()> = async {
            let dir = self.dir.join(TARBALLS);
            let mut entries = match tokio::fs::read_dir(&dir).await {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                entries => entries?,
            };
            let manifest: Value =
                serde_json::from_slice(&tokio::fs::read(self.dir.join(MANIFEST)).await?)?;
            let referenced = referenced_tarballs(&manifest);
            while let Some(entry) = entries.next_entry().await? {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !referenced.contains(&name) {
                    tokio::fs::remove_file(entry.path()).await?;
                }
            }
            Ok(())
        }
        .await;
        if let Err(error) = pruned {
            tracing::warn!("removing unused plugin tarballs failed: {error:#}");
        }
    }

    /// 换回安装前的三份文件（安装前没有的删掉），再照它们重建 `node_modules`：失败的安装可能已经换掉了已装插件的版本。
    /// 换不回来时只记日志，报给调用方的仍是安装本身的失败。
    async fn restore(&self, previous: &Path) {
        let restored: anyhow::Result<()> = async {
            // 与换进时相反，冷却的豁免最后换回
            for file in [MANIFEST, LOCKFILE, WORKSPACE] {
                match tokio::fs::rename(previous.join(file), self.dir.join(file)).await {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        match tokio::fs::remove_file(self.dir.join(file)).await {
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                            removed => removed?,
                        }
                    }
                    renamed => renamed?,
                }
            }
            // 不能只照换回的 lockfile 再装一次：pnpm 认为 node_modules 已是最新、不重新链接，失败的升级之后留着的仍是新版本。
            // 删掉重建，包都在 `.pnpm-home/` 的包仓库里，不用重新下载
            match tokio::fs::remove_dir_all(self.dir.join("node_modules")).await {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                removed => removed?,
            }
            // 第一次安装就失败时没有 lockfile：之前什么也没装
            if tokio::fs::try_exists(self.dir.join(LOCKFILE)).await? {
                self.pnpm(&self.dir, &["install", "--frozen-lockfile"])
                    .await?;
            }
            Ok(())
        }
        .await;
        if let Err(error) = restored {
            tracing::warn!(
                "restoring the plugin directory after a failed install failed: {error:#}"
            );
        }
    }

    /// 在暂存目录里解析出装上之后的 lockfile，按门禁核对；三份文件留在暂存目录里，由 [`Self::apply`] 换进插件目录。
    async fn stage(
        &self,
        staging: &Path,
        specs: &[String],
        tarball: Option<&LocalTarball>,
        expected: &[Expected],
    ) -> Result<(), InstallError> {
        self.prepare(staging).await?;
        for file in [MANIFEST, LOCKFILE, WORKSPACE] {
            match tokio::fs::copy(self.dir.join(file), staging.join(file)).await {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                copied => {
                    copied?;
                }
            }
        }
        // 已装的本地包文件也要在：pnpm 在暂存目录里按相对路径重新解析它们。要装的那个也写在这里，核对的就是装的那一份
        let tarballs = staging.join(TARBALLS);
        if let Ok(mut entries) = tokio::fs::read_dir(self.dir.join(TARBALLS)).await {
            tokio::fs::create_dir_all(&tarballs).await?;
            while let Some(entry) = entries.next_entry().await? {
                tokio::fs::copy(entry.path(), tarballs.join(entry.file_name())).await?;
            }
        }
        if let Some(tarball) = tarball {
            tokio::fs::create_dir_all(&tarballs).await?;
            tokio::fs::write(tarballs.join(&tarball.file), &tarball.bytes).await?;
        }
        let mut args = vec!["add"];
        args.extend(specs.iter().map(String::as_str));
        args.push("--lockfile-only");
        self.pnpm(staging, &args).await?;
        let lockfile = Lockfile::parse(&tokio::fs::read_to_string(staging.join(LOCKFILE)).await?)?;
        let current = self.policy();
        let policy = Policy {
            allowlist: self.allowlist().await,
            ..current.clone()
        };
        let manifests = Manifests {
            dir: &self.dir,
            root: staging,
            registry: Some((&current.registry, &self.http)),
        };
        verify(&lockfile, &policy, &manifests)
            .await
            .map_err(InstallError::Rejected)?;
        // 要求的包文件：lockfile 里这个版本的完整性哈希就是源给的那个，pnpm 安装时照它核对下载的包
        for expected in expected {
            let matches = lockfile.packages.iter().any(|(id, resolution)| {
                *id == expected.id
                    && resolution.integrity.as_deref() == Some(expected.integrity.as_str())
            });
            if !matches {
                return Err(InstallError::IntegrityMismatch(expected.id.clone()));
            }
        }
        Ok(())
    }

    /// 卸载一个插件：不引入新包，不经门禁。不是装着的插件时报错。
    pub async fn uninstall(&self, name: &str) -> anyhow::Result<()> {
        let _busy = self.busy.lock().await;
        let manifest: Value = serde_json::from_slice(
            &tokio::fs::read(self.dir.join(MANIFEST))
                .await
                .unwrap_or_default(),
        )
        .unwrap_or(Value::Null);
        anyhow::ensure!(
            valid_name(name)
                && manifest
                    .pointer("/dependencies")
                    .and_then(|deps| deps.get(name))
                    .is_some(),
            "{name} is not installed"
        );
        self.prepare(&self.dir).await?;
        let removed = match self.pnpm(&self.dir, &["remove", name]).await {
            Ok(()) => Ok(()),
            Err(error) if self.unavailable_plugins(&error).await.is_empty() => Err(error),
            // 查不到的包让核对过不去，连卸载也做不了：卸载不引入新包，这时不核对旧 lockfile（见模块说明）
            Err(_) => {
                self.pnpm(&self.dir, &["remove", name, "--config.trustLockfile=true"])
                    .await
            }
        };
        if removed.is_ok() {
            self.prune_tarballs().await;
        }
        removed
    }

    /// 在插件目录或暂存目录里运行 pnpm（目录已由 [`Self::prepare`] 建好）。包仓库、元数据缓存与状态都放在插件目录里
    /// （`.pnpm-home/`），不读写用户自己的 pnpm 目录。pnpm 随应用升级，不去源上查自己的新版本。
    async fn pnpm(&self, cwd: &Path, args: &[&str]) -> anyhow::Result<()> {
        let home = self.dir.join(".pnpm-home");
        let dir = |name: &str| home.join(name).to_string_lossy().into_owned();
        // 状态目录没有专门的命令行选项
        let (store, cache, state) = (
            dir("store"),
            dir("cache"),
            format!("--config.state-dir={}", dir("state")),
        );
        let mut args = args.to_vec();
        args.extend([
            "--store-dir",
            &store,
            "--cache-dir",
            &cache,
            &state,
            "--config.update-notifier=false",
        ]);
        self.pnpm.run(cwd, &args).await
    }

    /// 建好目录，写入锁定源的 `.npmrc`（每次覆盖：源随桌面端版本可能变）；没有 package.json 时写一份空的。
    ///
    /// 没有 pnpm-workspace.yaml 时也写一份：目录自成一个 workspace 的根，pnpm 不往上层目录找 workspace，并且读取其中的
    /// `minimumReleaseAgeExclude`。不能用 `--ignore-workspace` 代替：那样 pnpm 照样往这份文件里写豁免，自己却不读。
    async fn prepare(&self, dir: &Path) -> anyhow::Result<()> {
        tokio::fs::create_dir_all(dir).await?;
        tokio::fs::write(
            dir.join(".npmrc"),
            format!(
                "# 由 FtAi 宿主生成，每次安装时覆盖\nregistry={}\n",
                self.registry()
            ),
        )
        .await?;
        let manifest = dir.join(MANIFEST);
        if !tokio::fs::try_exists(&manifest).await? {
            tokio::fs::write(manifest, "{\n  \"private\": true\n}\n").await?;
        }
        let workspace = dir.join(WORKSPACE);
        if !tokio::fs::try_exists(&workspace).await? {
            tokio::fs::write(workspace, "packages:\n  - .\n").await?;
        }
        Ok(())
    }

    /// 开启白名单时现取一次；取不到时给空表，一律拒绝（同 0.12 门禁）。
    async fn allowlist(&self) -> Option<Vec<Allowed>> {
        let url = self.allowlist_url.as_ref()?;
        let fetched: anyhow::Result<Vec<Allowed>> = async {
            let body: Value = self
                .http
                .get(url)
                .timeout(FETCH_TIMEOUT)
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            let packages = body
                .get("packages")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow::anyhow!("response is not {{ packages: [...] }}"))?;
            packages
                .iter()
                .map(|entry| {
                    let field = |key: &str| {
                        entry
                            .get(key)
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .ok_or_else(|| anyhow::anyhow!("allowlist entry without {key}"))
                    };
                    Ok(Allowed {
                        name: field("name")?,
                        version: field("version")?,
                        integrity: field("integrity")?,
                    })
                })
                .collect()
        }
        .await;
        Some(fetched.unwrap_or_else(|error| {
            tracing::warn!("plugin allowlist unavailable: {error:#}");
            Vec::new()
        }))
    }
}

/// pnpm 的输出是不是在说 lockfile 里的包在源上查不到。pnpm 随应用分发、版本固定，它的说法由安装流程的测试用真实的 pnpm 守着：
///
/// - 整包没了：`[ERR_PNPM_FETCH_404] GET <源>/<名字>: Not Found`，核对时或（带豁免、跳过了核对）解析依赖时；
/// - 版本没了、带豁免：解析依赖时 `[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for <名字>@<版本或范围>`；
/// - 版本没了、不带豁免：核对时 `<名字>@<版本> … (version not present in registry manifest)`。
///
/// 核对没通过的那句（`failed supply-chain policy check`）不能当依据：源不通时也有它。
fn reports_locked_package_gone(output: &str, lockfile: &Lockfile) -> bool {
    lockfile.packages.iter().any(|(package, resolution)| {
        let Some((name, _)) = package.rsplit_once('@').filter(|_| on_registry(resolution)) else {
            return false;
        };
        let not_found = format!("/{}: Not Found", name.replace('/', "%2F"));
        let no_match =
            format!("[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for {name}@");
        let not_listed = format!("{package} ");
        output.lines().any(|line| {
            (line.contains("[ERR_PNPM_FETCH_404] GET ") && line.contains(&not_found))
                || line.contains(&no_match)
                || (line.trim_start().starts_with(&not_listed)
                    && line.contains("version not present in registry manifest"))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOCKED: &str = "lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@acme/hello':
        specifier: ^0.2.0
        version: 0.2.0
packages:
  '@acme/hello@0.2.0':
    resolution: {integrity: sha512-hello}
  helper@1.0.0:
    resolution: {integrity: sha512-helper}
snapshots:
  '@acme/hello@0.2.0':
    dependencies:
      helper: 1.0.0
  helper@1.0.0: {}
";

    /// 错误行取自真实 pnpm 的输出（本机源上实测或 pnpm 源码里的措辞），只换了包名、版本与地址。
    #[test]
    fn only_saying_a_locked_package_is_gone_counts() {
        let locked = Lockfile::parse(LOCKED).unwrap();
        for output in [
            // 整包没了，带豁免（核对通过）与不带豁免（核对没通过）
            "\u{2713} Lockfile passes supply-chain policies (7 entries in 407ms)\n[ERR_PNPM_FETCH_404] GET http://127.0.0.1:4973/@acme%2Fhello: Not Found - 404\nThis error happened while installing a direct dependency of /plugins/.staging",
            "\u{2717} Lockfile failed supply-chain policy check (2 entries in 21ms)\n[ERR_PNPM_FETCH_404] GET http://127.0.0.1:4973/helper: Not Found - 404\n\nhelper is not in the npm registry, or you have no permission to fetch it.",
            // 前面没有别的输出时，错误码跟在命令后面
            "pnpm add x failed (exit status: 1): [ERR_PNPM_FETCH_404] GET http://127.0.0.1:4973/helper: Not Found - 404",
            // 版本没了，带豁免，精确版本与范围
            "[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for @acme/hello@0.2.0 while fetching it from http://127.0.0.1:4973/",
            "[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for @acme/hello@^0.2.0 while fetching it from http://127.0.0.1:4973/",
            // 版本没了，不带豁免
            "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  helper@1.0.0 could not be checked against minimumReleaseAge (version not present in registry manifest)",
        ] {
            assert!(reports_locked_package_gone(output, &locked), "{output}");
        }
        for output in [
            // 源不通：也有核对没通过的那句，WARN 里也点了已装的包
            "[WARN] GET http://127.0.0.1:4973/helper error (ECONNREFUSED). Will retry in 10 seconds. 2 retries left.\n\u{2717} Lockfile failed supply-chain policy check (3 entries in 3m 30s)\n[ERR_PNPM_META_FETCH_FAIL] GET http://127.0.0.1:4973/helper: fetch failed",
            // 要装的包或版本不在 lockfile 里
            "[ERR_PNPM_FETCH_404] GET http://127.0.0.1:4973/no-such-plugin: Not Found - 404",
            "[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for other-plugin@9.9.9 while fetching it from http://127.0.0.1:4973/",
            // 名字只是后缀相同
            "[ERR_PNPM_FETCH_404] GET http://127.0.0.1:4973/@other%2Fhelper: Not Found - 404",
            "[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for not-helper@1.0.0 while fetching it from http://127.0.0.1:4973/",
            // 包文件没了：不是这条路径
            "[ERR_PNPM_FETCH_404] GET http://127.0.0.1:4973/helper/-/helper-1.0.0.tgz: Not Found - 404",
            // 核对没通过，但不是查不到：真的不满冷却
            "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n  helper@1.0.0 was published at 2026-11-05T00:00:00.000Z, within the minimumReleaseAge cutoff (2026-11-04T00:00:00.000Z)",
        ] {
            assert!(!reports_locked_package_gone(output, &locked), "{output}");
        }
    }

    /// 包文件按 package.json 里的写法认：正斜杠（macOS、Linux）与 pnpm 在 Windows 上改写的反斜杠都算引用；
    /// 注册表上的、不在 `tarballs/` 下的不算。
    #[test]
    fn tarballs_are_referenced_with_either_separator() {
        let manifest = serde_json::json!({ "dependencies": {
            "@acme/a": "file:tarballs/acme-a-0.1.0-1.tgz",
            "@acme/b": "file:tarballs\\acme-b-0.1.0-2.tgz",
            "@acme/c": "^1.0.0",
            "@acme/d": "file:elsewhere/acme-d-0.1.0-3.tgz",
        }});
        let mut referenced: Vec<String> = referenced_tarballs(&manifest).into_iter().collect();
        referenced.sort();
        assert_eq!(referenced, ["acme-a-0.1.0-1.tgz", "acme-b-0.1.0-2.tgz"]);
    }

    /// pnpm 说查不到，问源时却问不到（源刚好断了）：按还在算，不错怪插件。
    #[tokio::test]
    async fn a_registry_that_does_not_answer_blames_no_plugin() {
        let closed = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let registry = format!("http://127.0.0.1:{}/", closed.local_addr().unwrap().port());
        drop(closed);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(LOCKFILE), LOCKED).unwrap();
        let installer = Installer::new(
            dir.path().to_path_buf(),
            Pnpm {
                node: "unused".into(),
                entry: "unused".into(),
                shims: "unused".into(),
            },
            &registry,
            None,
            Vec::new(),
        )
        .unwrap();
        let error = anyhow::anyhow!("[ERR_PNPM_FETCH_404] GET {registry}helper: Not Found - 404");
        assert_eq!(
            installer.unavailable_plugins(&error).await,
            Vec::<String>::new()
        );
    }

    #[test]
    fn specs_are_registry_names_with_an_optional_range() {
        for (spec, pnpm) in [
            ("plugin", "plugin@latest"),
            ("@scope/plugin", "@scope/plugin@latest"),
            ("plugin@1.2.3", "plugin@1.2.3"),
            ("@scope/plugin@^2.0.0", "@scope/plugin@^2.0.0"),
            ("plugin@next", "plugin@next"),
            ("plugin@>=1 <2", "plugin@>=1 <2"),
        ] {
            assert_eq!(registry_spec(spec).as_deref(), Some(pnpm), "{spec}");
        }
        for spec in [
            "",
            "-g",
            "--registry=http://evil/",
            "Plugin",
            "plugin@",
            "plugin@-x",
            "plugin@file:../x",
            "plugin@link:../x",
            "plugin@git+ssh://host/repo",
            "plugin@https://host/x.tgz",
            "github:user/repo",
            "../dir",
            "@scope",
            "@scope/",
            "plugin@npm:other@1.0.0",
        ] {
            assert_eq!(registry_spec(spec), None, "{spec}");
        }
    }
}
