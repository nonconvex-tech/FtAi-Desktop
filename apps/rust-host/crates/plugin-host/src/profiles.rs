//! profile 的插件（`ftai plugin --profile <名> add|remove|list`，docs/rust-host/cli.md）：数据目录下 `profiles/<名>/plugins/`
//! 里装的插件，只由 `ftai app --profile <名>` 拉起的应用进程加载（[`crate::apps`]）。布局、门禁与再核对同用户的插件
//! 目录（[`crate::packages`]），另有两点：
//!
//! - 直接安装的插件可以是本地包文件（外部应用自带的插件包），复制进 profile 的 `tarballs/`；
//! - 与一方插件同名的包不装，已经在目录里的也不加载，同用户的插件目录（同名的拿得到一方身份）。
//!
//! 装卸不碰用户的插件进程与已经开着的应用进程，下次 `ftai app` 起生效。命令行安装不确认。同一个 profile 同一时间只做
//! 一项操作：装卸与应用进程读插件清单互相等，免得读到装到一半的目录。
//!
//! 宿主协议（只给本机的客户端，不对远程控制的控制端放开）：
//!
//! - `profiles.install { profile, spec }` 或 `{ profile, tarball }`：`spec` 是源上的「包名」或「包名@版本、范围或标签」，
//!   `tarball` 是本地包文件的绝对路径。profile 不存在时建出来。返回 `{ name, plugins }`：装上的包名与这个 profile 的插件
//!   （同 `profiles.plugins`）。
//! - `profiles.uninstall { profile, name }`：返回这个 profile 的插件。profile 不存在、没装这个插件时报错。
//! - `profiles.plugins { profile }`：`[{ name, version, failure? }]`，再核对没通过的带 `failure`（版本这时不给）。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use ftai_framework::Context;
use ftai_plugin_packages::InstallError;
use ftai_remote::{Remote, RemoteError};
use serde::{Deserialize, Serialize};
use tokio::sync::OwnedMutexGuard;

use crate::packages::{Packages, PackagesConfig, install_error, reserved_name_error, spec_name};
use crate::{LoadFailure, TsPlugin};

/// profile 不存在。
const NOT_FOUND: &str = "profile/not-found";
/// profile 里没装这个插件。
const NOT_INSTALLED: &str = "profile/plugin-not-installed";

pub(crate) struct Profiles {
    /// 数据目录：profile 在它的 `profiles/` 下。
    data_home: PathBuf,
    /// 运行 pnpm 的可执行文件（同插件进程）。
    node: String,
    /// 用户插件目录的配置：换掉目录就是一个 profile 的。
    config: PackagesConfig,
    /// 一方插件的名字（[`Packages::is_bundled_name`]）。
    reserved: HashSet<String>,
    /// 每个 profile 一把锁（见模块说明）。
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// profile 的名字只能用字母、数字与 `.`、`_`、`-`：它是 `profiles/` 下的一层目录，不能借它跳出去。
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

impl Profiles {
    pub(crate) fn new(
        data_home: &Path,
        node: &str,
        config: &PackagesConfig,
        reserved: HashSet<String>,
    ) -> Profiles {
        Profiles {
            data_home: data_home.to_owned(),
            node: node.to_owned(),
            config: config.clone(),
            reserved,
            locks: Mutex::default(),
        }
    }

    fn dir(&self, profile: &str) -> PathBuf {
        self.data_home
            .join("profiles")
            .join(profile)
            .join("plugins")
    }

    /// 管理一个 profile 的插件目录，拿着这个 profile 的锁。`create` 为假且目录不存在时报 [`NOT_FOUND`]；为真时由安装建出来。
    async fn open(
        &self,
        profile: &str,
        create: bool,
    ) -> Result<(Packages, OwnedMutexGuard<()>), RemoteError> {
        if !valid_name(profile) {
            return Err(RemoteError::new(
                "invalid_params",
                format!("invalid profile name: {profile}"),
            ));
        }
        let lock = self
            .locks
            .lock()
            .unwrap()
            .entry(profile.to_owned())
            .or_default()
            .clone();
        let guard = lock.lock_owned().await;
        let dir = self.dir(profile);
        if !create && !dir.is_dir() {
            return Err(RemoteError::new(
                NOT_FOUND,
                format!("no profile {profile} at {}", dir.display()),
            ));
        }
        // profile 跟着用户插件目录的下载源（[`crate::registry`]）
        let registry =
            crate::registry::effective(self.config.registry.as_deref(), &self.config.dir);
        let config = PackagesConfig {
            dir,
            profile_home: None,
            ..self.config.clone()
        };
        let packages = Packages::profile(&self.node, &config, self.reserved.clone(), &registry)
            .map_err(|error| RemoteError::new("internal", format!("{error:#}")))?;
        Ok((packages, guard))
    }

    /// 装在任意一个 profile 里的包名（按各 profile 插件目录里的 lockfile）。不拿 profile 的锁：lockfile 是原子替换的，读到的是
    /// 某次装卸之前或之后的样子；读不了的 profile 跳过。插件的缓存与数据目录按包名、桌面端与各 profile 共用（[`crate::storage`]），
    /// 判断一个插件是不是哪里都没装时要算上这些。
    pub(crate) fn installed_names(&self) -> HashSet<String> {
        let Ok(entries) = std::fs::read_dir(self.data_home.join("profiles")) else {
            return HashSet::new();
        };
        entries
            .flatten()
            .filter_map(|entry| {
                let profile = entry.file_name().into_string().ok()?;
                let lockfile = self
                    .dir(&profile)
                    .join(ftai_plugin_packages::installer::LOCKFILE);
                let text = std::fs::read_to_string(lockfile).ok()?;
                ftai_plugin_packages::Lockfile::parse(&text).ok()
            })
            .flat_map(|lockfile| lockfile.direct.into_iter().map(|direct| direct.name))
            .collect()
    }

    /// 应用进程要加载的（[`crate::apps`]）：再核对通过的插件与没通过的。
    pub(crate) async fn load(
        &self,
        profile: &str,
    ) -> Result<(Vec<TsPlugin>, Vec<LoadFailure>), RemoteError> {
        let (packages, _guard) = self.open(profile, false).await?;
        Ok(packages.current(&HashSet::new()).await)
    }
}

/// `profiles.plugins` 的一项。
#[derive(Debug, Serialize)]
struct Plugin {
    name: String,
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<LoadFailure>,
}

async fn plugins(packages: &Packages) -> Vec<Plugin> {
    let (loaded, skipped) = packages.current(&HashSet::new()).await;
    loaded
        .into_iter()
        .map(|plugin| Plugin {
            name: plugin.name,
            version: plugin.version,
            failure: None,
        })
        .chain(skipped.into_iter().map(|failure| Plugin {
            name: failure.name.clone(),
            version: None,
            failure: Some(failure),
        }))
        .collect()
}

#[derive(Serialize)]
struct Installed {
    name: String,
    plugins: Vec<Plugin>,
}

#[derive(Deserialize)]
struct Install {
    profile: String,
    #[serde(default)]
    spec: Option<String>,
    #[serde(default)]
    tarball: Option<PathBuf>,
}

#[derive(Deserialize)]
struct Uninstall {
    profile: String,
    name: String,
}

#[derive(Deserialize)]
struct Named {
    profile: String,
}

/// 装一个插件：源上的包或本地包文件，与一方插件同名的先挡住。返回装上的包名。
async fn install(packages: &Packages, params: Install) -> Result<String, RemoteError> {
    match (params.spec, params.tarball) {
        (Some(spec), None) => {
            let name = spec_name(&spec).to_owned();
            if packages.is_bundled_name(&name) {
                return Err(reserved_name_error(&name));
            }
            packages
                .installer
                .install(&spec)
                .await
                .map_err(install_error)?;
            Ok(name)
        }
        (None, Some(path)) => {
            if !path.is_absolute() {
                return Err(RemoteError::new(
                    "invalid_params",
                    format!("tarball must be an absolute path: {}", path.display()),
                ));
            }
            // 包名在包里，先读出来挡住一方插件的名字。之后安装再读一次，其间被换掉的包文件照样过不了加载时的同一项检查
            let read = path.clone();
            let manifest =
                tokio::task::spawn_blocking(move || ftai_plugin_packages::tarball_manifest(&read))
                    .await
                    .map_err(RemoteError::internal)?
                    .map_err(|error| {
                        install_error(InstallError::InvalidTarball(format!("{error:#}")))
                    })?;
            if let Some(name) = manifest["name"]
                .as_str()
                .filter(|name| packages.is_bundled_name(name))
            {
                return Err(reserved_name_error(name));
            }
            packages
                .installer
                .install_tarball(&path)
                .await
                .map_err(install_error)
        }
        _ => Err(RemoteError::new(
            "invalid_params",
            "give either spec or tarball",
        )),
    }
}

/// 在宿主协议上登记 `profiles.install`、`profiles.uninstall`、`profiles.plugins`。
pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    profiles: &Arc<Profiles>,
) -> anyhow::Result<()> {
    let owned = profiles.clone();
    remote.call(ctx, "profiles.install", move |params: Install| {
        let profiles = owned.clone();
        async move {
            let (packages, _guard) = profiles.open(&params.profile, true).await?;
            let name = install(&packages, params).await?;
            Ok::<_, RemoteError>(Installed {
                name,
                plugins: plugins(&packages).await,
            })
        }
    })?;
    let owned = profiles.clone();
    remote.call(ctx, "profiles.uninstall", move |params: Uninstall| {
        let profiles = owned.clone();
        async move {
            let (packages, _guard) = profiles.open(&params.profile, false).await?;
            if !plugins(&packages)
                .await
                .iter()
                .any(|plugin| plugin.name == params.name)
            {
                return Err(RemoteError::new(
                    NOT_INSTALLED,
                    format!("{} is not installed in {}", params.name, params.profile),
                )
                .with_details(serde_json::json!({ "packages": [params.name] })));
            }
            packages
                .installer
                .uninstall(&params.name)
                .await
                .map_err(|error| RemoteError::new("uninstall_failed", format!("{error:#}")))?;
            Ok::<_, RemoteError>(plugins(&packages).await)
        }
    })?;
    let owned = profiles.clone();
    remote.call(ctx, "profiles.plugins", move |params: Named| {
        let profiles = owned.clone();
        async move {
            let (packages, _guard) = profiles.open(&params.profile, false).await?;
            Ok::<_, RemoteError>(plugins(&packages).await)
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_names_stay_inside_profiles() {
        for name in ["open-design", "od_1.2", "A"] {
            assert!(valid_name(name), "{name}");
        }
        for name in ["", ".", "..", "a/b", "a\\b", "../x", "名"] {
            assert!(!valid_name(name), "{name}");
        }
    }
}
