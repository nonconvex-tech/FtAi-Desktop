//! 「总是允许的网站」，照 0.12 的 site-permissions.ts：存宿主的设置文件，所有对话、两种浏览器共用；设置文件还不存在时从旧版
//! 主进程的偏好导入。每次判定都从磁盘读：设置页刚移除的站点要立刻生效。写入是读、改、原子替换。

use std::path::{Path, PathBuf};

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::Serialize;
use serde_json::{Value, json};
use ts_rs::TS;

use crate::permissions::{Kind, normalize_site_origin};

/// 旧版主进程偏好里的键。
pub const LEGACY_PREFERENCE_KEY: &str = "browser:sitePermissions";

/// 设置页「网站权限」的一行：「总是允许」的一个站点允许了哪几类（`listSitePermissions` 的返回）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct BrowserSitePermission {
    pub origin: String,
    pub access: bool,
    pub upload: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SiteGrants {
    pub access: Vec<String>,
    pub upload: Vec<String>,
}

impl SiteGrants {
    fn of(&self, kind: Kind) -> &Vec<String> {
        match kind {
            Kind::Access => &self.access,
            Kind::Upload => &self.upload,
        }
    }

    fn of_mut(&mut self, kind: Kind) -> &mut Vec<String> {
        match kind {
            Kind::Access => &mut self.access,
            Kind::Upload => &mut self.upload,
        }
    }
}

fn origins(value: Option<&Value>) -> Vec<String> {
    let mut list: Vec<String> = Vec::new();
    for origin in value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(normalize_site_origin)
    {
        if !list.contains(&origin) {
            list.push(origin);
        }
    }
    list
}

/// 读进来的名单：坏条目丢弃，好条目规范化并去重。
pub fn normalize_site_grants(value: &Value) -> SiteGrants {
    SiteGrants {
        access: origins(value.get("access")),
        upload: origins(value.get("upload")),
    }
}

/// 读一个 JSON 文件；不存在时为 None。
fn read_json(path: &Path) -> anyhow::Result<Option<Value>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(serde_json::from_str(&text)?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub struct SitePermissionStore {
    path: PathBuf,
    legacy_preferences: Option<PathBuf>,
    /// 读改写串行：两张卡几乎同时选「总是允许」时，后一次写入不能拿旧快照覆盖前一次。
    queue: tokio::sync::Mutex<()>,
}

impl SitePermissionStore {
    pub fn new(path: PathBuf, legacy_preferences: Option<PathBuf>) -> SitePermissionStore {
        SitePermissionStore {
            path,
            legacy_preferences,
            queue: tokio::sync::Mutex::new(()),
        }
    }

    /// 当前名单。每次都从磁盘读；设置文件还不存在时导入旧偏好并写出。
    pub async fn read(&self) -> anyhow::Result<SiteGrants> {
        if let Some(stored) = read_json(&self.path)? {
            return Ok(normalize_site_grants(&stored));
        }
        let _queue = self.queue.lock().await;
        self.load()
    }

    pub async fn allows(&self, kind: Kind, origin: &str) -> anyhow::Result<bool> {
        Ok(self
            .read()
            .await?
            .of(kind)
            .iter()
            .any(|item| item == origin))
    }

    pub async fn grant(&self, kind: Kind, origin: &str) -> anyhow::Result<()> {
        let _queue = self.queue.lock().await;
        let mut grants = self.load()?;
        if grants.of(kind).iter().any(|item| item == origin) {
            return Ok(());
        }
        grants.of_mut(kind).push(origin.to_owned());
        self.write(&grants)
    }

    /// 移除一个站点的全部永久授权（访问与上传一起）。
    pub async fn remove(&self, origin: &str) -> anyhow::Result<()> {
        let _queue = self.queue.lock().await;
        let mut grants = self.load()?;
        grants.access.retain(|item| item != origin);
        grants.upload.retain(|item| item != origin);
        self.write(&grants)
    }

    /// 设置页的列表：一个站点一行，按站点排序。
    pub async fn list(&self) -> anyhow::Result<Vec<BrowserSitePermission>> {
        let grants = self.read().await?;
        let mut sites: Vec<&String> = grants.access.iter().chain(&grants.upload).collect();
        sites.sort();
        sites.dedup();
        Ok(sites
            .into_iter()
            .map(|origin| BrowserSitePermission {
                origin: origin.clone(),
                access: grants.access.contains(origin),
                upload: grants.upload.contains(origin),
            })
            .collect())
    }

    /// 在串行队列里读：设置文件还不存在时导入旧偏好并写出（排队期间别处可能已经导入过）。
    fn load(&self) -> anyhow::Result<SiteGrants> {
        if let Some(stored) = read_json(&self.path)? {
            return Ok(normalize_site_grants(&stored));
        }
        let imported = self.import_legacy();
        self.write(&imported)?;
        Ok(imported)
    }

    fn import_legacy(&self) -> SiteGrants {
        let Some(path) = &self.legacy_preferences else {
            return SiteGrants::default();
        };
        match read_json(path) {
            Ok(preferences) => preferences
                .as_ref()
                .and_then(|preferences| preferences.get(LEGACY_PREFERENCE_KEY))
                .map(normalize_site_grants)
                .unwrap_or_default(),
            Err(error) => {
                // 旧偏好写坏了不影响新名单：按没有处理，旧版那边照常读它自己的
                tracing::warn!(
                    "ftai-browser: cannot import site permissions from {}: {error}",
                    path.display()
                );
                SiteGrants::default()
            }
        }
    }

    fn write(&self, grants: &SiteGrants) -> anyhow::Result<()> {
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(
                &json!({ "access": grants.access, "upload": grants.upload })
            )?
        );
        write_file_atomic(
            &self.path,
            text.as_bytes(),
            WriteOptions {
                mode: 0o600,
                dir_mode: None,
            },
        )?;
        Ok(())
    }
}
