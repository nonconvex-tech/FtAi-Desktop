//! 能力包在磁盘上的存放（照 0.12 的 store.ts，规则翻译自旧版 `core-plugins/src/store.rs`），目录新旧版共用：
//! - 装在 `$FTAI_HOME/plugins/cache/<命名空间>/<名字>/<版本>/`，id 是 `<名字>@<命名空间>`；每个版本目录里的
//!   `.ftai-install-source.json` 记着安装来源；
//! - 列出时每个能力包取生效的版本；清单读不出来或名字与目录不符的照样列出（能卸载），带上问题；
//! - 命名空间 `builtin` 是旧版 app-server 写进去的内置能力包副本，新版的内置能力包随应用自带，不读它；
//! - 安装：复制到同级的暂存目录（跳过 `.git` 与符号链接），新版本直接改名进去并删掉其余版本；同一版本重装时整个能力包目录
//!   换掉，换不过去时退回原来的；
//! - 数据目录 `$FTAI_HOME/plugins/data/<id>`，卸载时一并删掉；旧版更早的 `<名字>-<命名空间>` 只在不会认错时删。
//!
//! 都是阻塞的文件操作，由调用方放到阻塞线程上执行。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::manifest::{
    DEFAULT_VERSION, Manifest, active_version, compare_versions, is_valid_segment,
    is_valid_version, read_manifest,
};
use crate::types::{PackError, PackInstallOrigin};

pub const BUILTIN_NAMESPACE: &str = "builtin";
/// 官方能力包市场安装与预装使用的保留命名空间，与 `@builtin` 和手动 `@manual-<随机>` 隔离。
pub const MARKET_NAMESPACE: &str = "market";
pub const INSTALL_SOURCE_FILE: &str = ".ftai-install-source.json";

/// 一个已装的能力包（生效的版本）。
#[derive(Debug, Clone, PartialEq)]
pub struct InstalledPack {
    pub id: String,
    pub name: String,
    pub namespace: String,
    pub version: String,
    /// 版本目录的真实路径。
    pub path: PathBuf,
    pub manifest: Option<Manifest>,
    pub error: Option<PackError>,
    pub origin: Option<PackInstallOrigin>,
}

pub fn cache_root(ftai_home: &Path) -> PathBuf {
    ftai_home.join("plugins").join("cache")
}

/// 能力包的目录（各版本在其下）。
pub fn pack_base(ftai_home: &Path, name: &str, namespace: &str) -> PathBuf {
    cache_root(ftai_home).join(namespace).join(name)
}

/// 拆开 `<名字>@<命名空间>`（按最后一个 `@`）；不合规时为 None。
pub fn parse_pack_id(id: &str) -> Option<(&str, &str)> {
    let (name, namespace) = id.rsplit_once('@')?;
    (is_valid_segment(name) && is_valid_segment(namespace)).then_some((name, namespace))
}

/// 直属的子目录名，排序；目录不存在时为空。
fn directories(path: &Path) -> std::io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names.sort();
    Ok(names)
}

/// 读安装来源；没有或写错时为 None（同旧版）。
pub fn read_origin(path: &Path) -> Option<PackInstallOrigin> {
    let value: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path.join(INSTALL_SOURCE_FILE)).ok()?)
            .ok()?;
    Some(PackInstallOrigin {
        source_type: value.get("sourceType")?.as_str()?.to_owned(),
        source: value
            .get("source")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
    })
}

/// 记下安装来源（新旧版同一个文件、同样的字段）。
pub fn write_origin(path: &Path, origin: &PackInstallOrigin) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(origin).expect("serializable");
    std::fs::write(path.join(INSTALL_SOURCE_FILE), format!("{text}\n"))
}

/// 读一个能力包的版本目录；`name` 是目录给出的名字（清单里的名字必须与它相同）。
fn load_pack(
    id: String,
    name: &str,
    namespace: &str,
    version: &str,
    directory: &Path,
) -> std::io::Result<InstalledPack> {
    let path = std::fs::canonicalize(directory)?;
    let manifest = read_manifest(&path).ok().flatten();
    let origin = read_origin(&path);
    let (manifest, error) = match manifest {
        None => (None, Some(PackError::ManifestInvalid)),
        Some(manifest) if manifest.name != name => (
            None,
            Some(PackError::NameMismatch {
                manifest_name: manifest.name,
            }),
        ),
        Some(manifest) => (Some(manifest), None),
    };
    Ok(InstalledPack {
        id,
        name: name.to_owned(),
        namespace: namespace.to_owned(),
        version: version.to_owned(),
        path,
        manifest,
        error,
        origin,
    })
}

/// 一个能力包目录下合规的版本。
fn versions(base: &Path) -> std::io::Result<Vec<String>> {
    Ok(directories(base)?
        .into_iter()
        .filter(|version| is_valid_version(version))
        .collect())
}

/// 列出 `$FTAI_HOME` 里装的能力包（按 id 排序），不含命名空间 `builtin`；缓存目录存在却读不了时报错。
pub fn list_installed(ftai_home: &Path) -> std::io::Result<Vec<InstalledPack>> {
    let mut packs = Vec::new();
    for namespace in directories(&cache_root(ftai_home))? {
        if !is_valid_segment(&namespace) || namespace == BUILTIN_NAMESPACE {
            continue;
        }
        for name in directories(&cache_root(ftai_home).join(&namespace))? {
            if !is_valid_segment(&name) {
                continue;
            }
            let base = pack_base(ftai_home, &name, &namespace);
            if let Some(version) = active_version(&versions(&base)?) {
                packs.push(load_pack(
                    format!("{name}@{namespace}"),
                    &name,
                    &namespace,
                    &version,
                    &base.join(&version),
                )?);
            }
        }
    }
    packs.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(packs)
}

/// 列出应用自带的能力包：`<目录>/<名字>/` 各是一个能力包的根目录，id 是 `<名字>@builtin`，版本取清单写的。
pub fn list_builtin(builtin_dir: &Path) -> std::io::Result<Vec<InstalledPack>> {
    let mut packs = Vec::new();
    for name in directories(builtin_dir)? {
        if !is_valid_segment(&name) {
            continue;
        }
        let mut pack = load_pack(
            format!("{name}@{BUILTIN_NAMESPACE}"),
            &name,
            BUILTIN_NAMESPACE,
            DEFAULT_VERSION,
            &builtin_dir.join(&name),
        )?;
        if let Some(version) = pack
            .manifest
            .as_ref()
            .and_then(|manifest| manifest.version.clone())
        {
            pack.version = version;
        }
        packs.push(pack);
    }
    Ok(packs)
}

/// 复制能力包：跳过 `.git`，只复制目录与普通文件（符号链接不复制，同旧版 `copy_dir_recursive`）；普通文件连同权限一起复制。
fn copy_pack(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(destination)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        if entry.file_name() == ".git" {
            continue;
        }
        let kind = entry.file_type()?;
        let to = destination.join(entry.file_name());
        if kind.is_dir() {
            copy_pack(&entry.path(), &to)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

fn remove_all(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// 删掉其余版本；删不掉、而它又会压过新版本（`local` 或更高）时失败（同旧版 `remove_old_plugin_versions`）。
fn remove_old_versions(base: &Path, version: &str) -> std::io::Result<()> {
    for other in versions(base)? {
        if other == version {
            continue;
        }
        if let Err(error) = remove_all(&base.join(&other))
            && (other == DEFAULT_VERSION || compare_versions(&other, version).is_gt())
        {
            return Err(std::io::Error::new(
                error.kind(),
                format!("cannot activate version \"{version}\" while \"{other}\" remains: {error}"),
            ));
        }
    }
    Ok(())
}

/// 把来源（能力包的根目录）装成 `base`（`cache/<命名空间>/<名字>`）下的一个版本（同旧版
/// `replace_plugin_root_atomically`），返回装好的版本目录。
pub fn install_pack(source: &Path, base: &Path, version: &str) -> std::io::Result<PathBuf> {
    let parent = base.parent().expect("pack base has a parent");
    std::fs::create_dir_all(parent)?;
    // 暂存目录以 `.` 开头：列出时不会被当成能力包
    let staging = parent.join(format!(".install-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&staging)?;
    let installed = (|| {
        let staged_base = staging.join(base.file_name().expect("pack base has a name"));
        copy_pack(source, &staged_base.join(version))?;
        let target = base.join(version);
        if base.exists() && !target.exists() {
            std::fs::rename(staged_base.join(version), &target)?;
            remove_old_versions(base, version)?;
            return Ok(target);
        }
        if !base.exists() {
            std::fs::rename(&staged_base, base)?;
            return Ok(target);
        }
        // 同一版本重装：整个能力包目录换掉，换不过去时退回原来的
        let backup = staging.join(".previous");
        std::fs::rename(base, &backup)?;
        if let Err(error) = std::fs::rename(&staged_base, base) {
            std::fs::rename(&backup, base)?;
            return Err(error);
        }
        Ok(target)
    })();
    let _ = std::fs::remove_dir_all(&staging);
    installed
}

/// 卸载：删掉能力包的目录与数据目录；命名空间空了时一并删掉。
pub fn uninstall_pack(ftai_home: &Path, name: &str, namespace: &str) -> std::io::Result<()> {
    let base = pack_base(ftai_home, name, namespace);
    remove_all(&base)?;
    if let Some(parent) = base.parent() {
        let _ = std::fs::remove_dir(parent);
    }
    let data = ftai_home.join("plugins").join("data");
    remove_all(&data.join(format!("{name}@{namespace}")))?;
    // 旧版更早的目录名把两段用 `-` 拼起来，只有一个 `-` 时才能确定是它的
    let legacy = format!("{name}-{namespace}");
    if legacy.split('-').count() == 2 {
        remove_all(&data.join(legacy))?;
    }
    Ok(())
}
