//! TS 插件在本机的文件（[`crate::data_dir`]）：统计各插件的缓存与数据占多少，卸载时删掉它们，以及删除已卸载插件留下的数据。
//!
//! 宿主协议（只给本机的客户端，不对远程控制的控制端放开）：
//!
//! - `tsPlugins.storage { name? }`：插件的缓存与数据各占多少字节（[`PluginStorage`]）。给了 `name` 时只算这一个，它没有
//!   目录也给出一项（都是 0）；不给时列出磁盘上有目录的全部插件，装着的、随应用分发的、只在 profile 里的与已卸载的都在。
//! - `tsPlugins.removeData { name }`：删掉一个已卸载插件留下的缓存与数据。还装着（桌面端或某个 profile）时报
//!   `plugin_installed`；有文件正被占用、挪不走时报 `plugin_files_in_use`。
//!
//! 删除先把目录改名挪进同一根目录下的 `.removing/`，再删掉：挪走之后重装同名插件拿到的是空目录，不会删到它新写的文件；
//! 删到一半失败或宿主退出的，下次启动在后台接着删（[`PluginFiles::sweep`]）。等删完才返回：卸载完了存储空间页的数字就是
//! 删完的，不会把还在删的算进「插件」。编码出的目录名不以 `.` 开头，`.removing` 不会是哪个插件的。
//! Windows 上目录里有文件正被别的程序打开时改名会失败，这时目录原样留下，存储空间页把它列成已卸载插件留下的数据，用户可以
//! 稍后再删。

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use ts_rs::TS;

use crate::data_dir;

/// 改名挪走、等后台删掉的目录放在各自根目录下的这里。
const REMOVING: &str = ".removing";

/// 磁盘上这个插件是谁的，决定存储空间页怎么列它。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "PluginStorageOwner")]
pub enum StorageOwner {
    /// 用户装的插件（插件市场或按包名安装）。
    Installed,
    /// 随应用分发的一方插件。
    Bundled,
    /// 只装在某个 profile 里（`ftai plugin --profile`），桌面端没有它。
    Profile,
    /// 哪里都没装：卸载时留下的，或删包时没能删掉的。
    Uninstalled,
}

/// 一个插件在本机的缓存与数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "PluginStorage")]
pub struct PluginStorage {
    /// 包名。
    pub name: String,
    pub owner: StorageOwner,
    /// 桌面端装着的插件包里的名称（`locale/*.json` 的 `meta.title`），按小写的语言 id；没有时不给。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<BTreeMap<String, String>>,
    /// 缓存目录里文件的逻辑大小之和（字节），统计规则同设置页「存储空间」（docs/features/storage-usage.md）。
    #[ts(type = "number")]
    pub cache_bytes: u64,
    /// 数据目录里的，同上。
    #[ts(type = "number")]
    pub data_bytes: u64,
}

/// 统计时调用方给出的插件归属：桌面端的插件（含再核对没通过的）与它们的名称，以及 profile 里装着的包名。
pub(crate) struct Owners {
    pub bundled: HashSet<String>,
    pub installed: HashSet<String>,
    pub profile: HashSet<String>,
    pub titles: BTreeMap<String, BTreeMap<String, String>>,
}

impl Owners {
    pub(crate) fn of(&self, name: &str) -> StorageOwner {
        if self.bundled.contains(name) {
            StorageOwner::Bundled
        } else if self.installed.contains(name) {
            StorageOwner::Installed
        } else if self.profile.contains(name) {
            StorageOwner::Profile
        } else {
            StorageOwner::Uninstalled
        }
    }
}

/// 两个根目录：`plugin-data/` 与 `plugin-cache/`。
pub(crate) struct PluginFiles {
    data_root: PathBuf,
    cache_root: PathBuf,
}

impl PluginFiles {
    pub(crate) fn new(data_home: &Path) -> PluginFiles {
        PluginFiles {
            data_root: data_dir::plugin_data_root(data_home),
            cache_root: data_dir::plugin_cache_root(data_home),
        }
    }

    pub(crate) fn data_dir(&self, name: &str) -> PathBuf {
        data_dir::plugin_data_dir(&self.data_root, name)
    }

    pub(crate) fn cache_dir(&self, name: &str) -> PathBuf {
        data_dir::plugin_data_dir(&self.cache_root, name)
    }

    /// 统计 `name` 或磁盘上全部插件的缓存与数据。要遍历几十万个文件时得几秒，调用方放到阻塞线程上。
    pub(crate) fn measure(&self, name: Option<&str>, owners: &Owners) -> Vec<PluginStorage> {
        let names: Vec<String> = match name {
            Some(name) => vec![name.to_owned()],
            None => {
                let mut names: Vec<String> = [&self.data_root, &self.cache_root]
                    .into_iter()
                    .flat_map(|root| std::fs::read_dir(root).into_iter().flatten().flatten())
                    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                    .filter_map(|entry| data_dir::package_name(entry.file_name().to_str()?))
                    .collect();
                names.sort();
                names.dedup();
                names
            }
        };
        let dirs: Vec<[PathBuf; 2]> = names
            .iter()
            .map(|name| [self.cache_dir(name), self.data_dir(name)])
            .collect();
        let groups: Vec<&[PathBuf]> = dirs
            .iter()
            .flat_map(|[cache, data]| [std::slice::from_ref(cache), std::slice::from_ref(data)])
            .collect();
        let bytes = ftai_plugin_storage_usage::measure_paths(&groups);
        names
            .into_iter()
            .zip(bytes.chunks(2))
            .map(|(name, bytes)| PluginStorage {
                owner: owners.of(&name),
                title: owners.titles.get(&name).cloned(),
                cache_bytes: bytes[0],
                data_bytes: bytes[1],
                name,
            })
            .collect()
    }

    /// 删掉 `name` 的缓存目录，`data` 为真时连数据目录一起，等删完才返回（几百 MB 的运行包要几秒）。返回有没有目录留在原处
    /// （挪不走）；不存在的目录不算，挪走了没删完的留给下次启动。
    pub(crate) async fn discard(&self, name: &str, data: bool) -> bool {
        let mut dirs = vec![(self.cache_root.clone(), self.cache_dir(name))];
        if data {
            dirs.push((self.data_root.clone(), self.data_dir(name)));
        }
        let name = name.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut left = false;
            for (root, dir) in dirs {
                match move_away(&root, &dir) {
                    Ok(Some(moved)) => {
                        if let Err(error) = std::fs::remove_dir_all(&moved) {
                            tracing::warn!("cannot remove {}: {error}", moved.display());
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::warn!(plugin = name, "cannot remove {}: {error}", dir.display());
                        left = true;
                    }
                }
            }
            left
        })
        .await
        .unwrap_or(true)
    }

    /// 删掉上次没删完的（`.removing/` 里的）。宿主启动时在后台跑一次。
    pub(crate) fn sweep(&self) {
        for root in [&self.data_root, &self.cache_root] {
            let removing = root.join(REMOVING);
            if removing.is_dir() {
                remove_in_background(removing);
            }
        }
    }
}

/// 把 `dir` 改名挪进 `root/.removing/`，返回挪到的位置；`dir` 不存在时为 None。
fn move_away(root: &Path, dir: &Path) -> std::io::Result<Option<PathBuf>> {
    if std::fs::symlink_metadata(dir).is_err() {
        return Ok(None);
    }
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let removing = root.join(REMOVING);
    std::fs::create_dir_all(&removing)?;
    // 同一进程里的序号加上进程号与时间：上次没删完的还在 `.removing/` 里时也不撞名
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    let target = removing.join(format!(
        "{}-{stamp}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::rename(dir, &target)?;
    Ok(Some(target))
}

/// 删在阻塞线程上，不等它（启动时的清扫不挡宿主启动）。删不掉的留在 `.removing/`，下次启动再删。
fn remove_in_background(path: PathBuf) {
    tokio::task::spawn_blocking(move || {
        if let Err(error) = std::fs::remove_dir_all(&path) {
            tracing::warn!("cannot remove {}: {error}", path.display());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owners() -> Owners {
        Owners {
            bundled: HashSet::from(["@ftai/plugin-watchlist".to_owned()]),
            installed: HashSet::from(["@acme/kept".to_owned()]),
            profile: HashSet::from(["@acme/runtime".to_owned()]),
            titles: BTreeMap::from([(
                "@acme/kept".to_owned(),
                BTreeMap::from([("en".to_owned(), "Kept".to_owned())]),
            )]),
        }
    }

    fn write(path: &Path, bytes: usize) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![0u8; bytes]).unwrap();
    }

    #[test]
    fn plugins_on_disk_are_measured_with_their_owner() {
        let home = tempfile::tempdir().unwrap();
        let files = PluginFiles::new(home.path());
        write(&files.cache_dir("@acme/kept").join("runtime/a"), 30);
        write(&files.data_dir("@acme/kept").join("designs/b"), 7);
        write(&files.data_dir("@acme/gone").join("settings.json"), 2);
        write(&files.data_dir("@acme/runtime").join("x"), 1);
        // 不是插件的目录不列
        write(&home.path().join("plugin-data/.removing/old/x"), 5);
        write(&home.path().join("plugin-cache/stray.dir/x"), 5);
        let measured = files.measure(None, &owners());
        let summary: Vec<(&str, StorageOwner, u64, u64)> = measured
            .iter()
            .map(|item| {
                (
                    item.name.as_str(),
                    item.owner,
                    item.cache_bytes,
                    item.data_bytes,
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                ("@acme/gone", StorageOwner::Uninstalled, 0, 2),
                ("@acme/kept", StorageOwner::Installed, 30, 7),
                ("@acme/runtime", StorageOwner::Profile, 0, 1),
            ]
        );
        assert_eq!(measured[1].title.as_ref().unwrap()["en"], "Kept");
        // 只问一个、它没有目录时也给出一项
        let one = files.measure(Some("@ftai/plugin-watchlist"), &owners());
        assert_eq!(
            (one.len(), one[0].owner, one[0].cache_bytes),
            (1, StorageOwner::Bundled, 0)
        );
    }

    #[tokio::test]
    async fn discarding_moves_the_dirs_away_before_deleting_them() {
        let home = tempfile::tempdir().unwrap();
        let files = PluginFiles::new(home.path());
        write(&files.cache_dir("@acme/od").join("runtime/a"), 3);
        write(&files.data_dir("@acme/od").join("designs/b"), 3);
        // 只删缓存：数据原样留下；返回时已经删完
        assert!(!files.discard("@acme/od", false).await);
        assert!(!files.cache_dir("@acme/od").exists());
        assert_eq!(
            std::fs::read_dir(home.path().join("plugin-cache/.removing"))
                .unwrap()
                .count(),
            0
        );
        assert!(files.data_dir("@acme/od").join("designs/b").is_file());
        // 连数据一起；不存在的缓存目录不算留下
        assert!(!files.discard("@acme/od", true).await);
        assert!(!files.data_dir("@acme/od").exists());
        // 启动时的清扫在后台把上次留下的删掉
        write(&home.path().join("plugin-cache/.removing/1-2-3/x"), 1);
        files.sweep();
        let removing = [
            home.path().join("plugin-data/.removing"),
            home.path().join("plugin-cache/.removing"),
        ];
        for _ in 0..100 {
            if removing.iter().all(|dir| {
                std::fs::read_dir(dir).map_or(true, |mut entries| entries.next().is_none())
            }) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("removed dirs are still there");
    }
}
