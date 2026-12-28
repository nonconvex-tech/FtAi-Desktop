//! 用户的开关：插件目录的 `disabled.json` 的唯一写入方。
//!
//! 「功能与插件」页、插件页与命令行改的都是这里。两类行共用一份记录，关掉的效果不同：
//!
//! - 常驻行（「功能与插件」里的一方功能）：插件常驻，只停工作部分。绑在上面的核心插件经 [`ftai_ext::switch`] 跟随它（[`Switches`]
//!   实现 [`FeatureSwitches`]），宿主一半就是工作部分的 TS 插件由插件宿主随之停用、启用（`TsPlugins::reconcile`）；
//! - 其余行（第三方插件等）：整个插件两半一起停用。
//!
//! 桌面端与只有命令行的宿主都由宿主在组合之前打开（crates/host 的 `feature_switches`），调用方先采纳过 0.12 的开关与出厂默认值。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ftai_ext::switch::FeatureSwitches;
use ftai_framework::ServiceKey;
use parking_lot::Mutex;
use tokio::sync::watch;

use crate::packages::{DISABLED_FILE, disabled_for_update, read_disabled, write_disabled};

/// 宿主提供的那一份（插件宿主据此读写 `disabled.json`、跟随别处改的开关）。
pub const SWITCHES: ServiceKey<Switches> = ServiceKey::new("switches");

pub struct Switches {
    file: PathBuf,
    /// 读改写 `disabled.json` 的锁。
    lock: Mutex<()>,
    /// 常驻行：行名 → 开没开。
    rows: HashMap<String, watch::Sender<bool>>,
    /// 核心插件（组合名）→ 它所在的常驻行。
    cores: HashMap<String, String>,
    /// 任何一行变了就加一：插件宿主据此重新对齐各行，界面据此重读列表。
    revision: watch::Sender<u64>,
}

impl Switches {
    /// `dir` 是插件目录，`resident` 是常驻行与绑在上面的核心插件。
    pub fn open(dir: &Path, resident: &[(String, Vec<String>)]) -> Arc<Switches> {
        let file = dir.join(DISABLED_FILE);
        let disabled = read_disabled(&file);
        Arc::new(Switches {
            rows: resident
                .iter()
                .map(|(row, _)| (row.clone(), watch::Sender::new(!disabled.contains(row))))
                .collect(),
            cores: resident
                .iter()
                .flat_map(|(row, cores)| cores.iter().map(|core| (core.clone(), row.clone())))
                .collect(),
            file,
            lock: Mutex::new(()),
            revision: watch::Sender::new(0),
        })
    }

    /// 插件目录。
    pub fn dir(&self) -> &Path {
        self.file.parent().unwrap_or(Path::new(""))
    }

    /// 用户关掉的行（插件名）。每次读文件：手改的也算。
    pub fn disabled(&self) -> HashSet<String> {
        read_disabled(&self.file)
    }

    /// 记下一行关没关。没变时不写、不通知。
    pub fn save(&self, name: &str, disabled: bool) -> anyhow::Result<()> {
        {
            let _guard = self.lock.lock();
            let mut names = disabled_for_update(&self.file)?;
            let changed = if disabled {
                names.insert(name.to_owned())
            } else {
                names.remove(name)
            };
            if !changed {
                return Ok(());
            }
            write_disabled(&self.file, names.into_iter().collect())?;
        }
        if let Some(row) = self.rows.get(name) {
            row.send_replace(!disabled);
        }
        self.revision.send_modify(|revision| *revision += 1);
        Ok(())
    }

    /// 是不是常驻行。
    pub fn is_resident(&self, name: &str) -> bool {
        self.rows.contains_key(name)
    }

    /// 任何一行变了时通知。
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.revision.subscribe()
    }
}

impl FeatureSwitches for Switches {
    fn subscribe(&self, plugin: &str) -> Option<watch::Receiver<bool>> {
        let row = self.cores.get(plugin)?;
        Some(self.rows.get(row)?.subscribe())
    }

    fn set(&self, plugin: &str, on: bool) -> anyhow::Result<()> {
        let row = self
            .cores
            .get(plugin)
            .ok_or_else(|| anyhow::anyhow!("core plugin `{plugin}` is not on a resident row"))?;
        self.save(row, !on)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 核心插件跟随所在的行；写进 `disabled.json`，其余行的记录不动；没变时不通知。
    #[test]
    fn core_plugins_follow_their_row_in_the_shared_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(DISABLED_FILE), r#"["@x/third", "@ftai/a"]"#).unwrap();
        let switches = Switches::open(dir.path(), &[("@ftai/a".into(), vec!["core-a".into()])]);
        let follower = switches.subscribe("core-a").unwrap();
        assert!(!*follower.borrow());
        assert!(switches.subscribe("unbound").is_none());
        let changes = switches.changes();
        switches.set("core-a", true).unwrap();
        assert!(*follower.borrow());
        assert_eq!(switches.disabled(), HashSet::from(["@x/third".to_owned()]));
        assert_eq!(*changes.borrow(), 1);
        switches.set("core-a", true).unwrap();
        assert_eq!(*changes.borrow(), 1);
        switches.save("@x/third", false).unwrap();
        assert!(switches.disabled().is_empty());
        assert!(switches.set("unbound", false).is_err());
    }
}
