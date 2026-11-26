//! 「总是允许的应用」名单：存在 `FTAI_HOST_HOME/computer-use-apps.json`。
//!
//! 每次判定都重读磁盘（设置页刚移除的应用要立刻生效），写用原子替换、权限 0600。
//! 同一个包名只留一条，名字随最近一次授权更新。

use std::path::PathBuf;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};

/// 名单文件的形状。多一层 `apps` 便于以后加别的字段，也免得顶层是裸数组。
#[derive(Debug, Default, Serialize, Deserialize)]
struct File {
    #[serde(default)]
    apps: Vec<AppPermission>,
}

/// 名单里的一行：设置页显示「应用名」，判定按包名。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppPermission {
    pub bundle_id: String,
    pub name: String,
}

pub struct AppPermissionStore {
    path: PathBuf,
    /// 读改写串行：并发授权时不能互相覆盖。
    lock: tokio::sync::Mutex<()>,
}

impl AppPermissionStore {
    pub fn new(path: PathBuf) -> Self {
        AppPermissionStore {
            path,
            lock: tokio::sync::Mutex::new(()),
        }
    }

    /// 设置页读到的列表，按授权先后。
    pub async fn list(&self) -> anyhow::Result<Vec<AppPermission>> {
        Ok(self.read()?.apps)
    }

    /// 这个包名在不在名单里。
    pub async fn allows(&self, bundle_id: &str) -> anyhow::Result<bool> {
        Ok(self
            .read()?
            .apps
            .iter()
            .any(|entry| entry.bundle_id.eq_ignore_ascii_case(bundle_id)))
    }

    /// 记下「总是允许」；同一个包名再授权时更新名字。
    pub async fn grant(&self, bundle_id: &str, name: &str) -> anyhow::Result<()> {
        let _guard = self.lock.lock().await;
        let mut file = self.read()?;
        match file
            .apps
            .iter_mut()
            .find(|entry| entry.bundle_id.eq_ignore_ascii_case(bundle_id))
        {
            Some(entry) => entry.name = name.to_string(),
            None => file.apps.push(AppPermission {
                bundle_id: bundle_id.to_string(),
                name: name.to_string(),
            }),
        }
        self.write(&file)
    }

    /// 设置页移除一行。不在名单里时什么都不做。
    pub async fn remove(&self, bundle_id: &str) -> anyhow::Result<()> {
        let _guard = self.lock.lock().await;
        let mut file = self.read()?;
        let before = file.apps.len();
        file.apps
            .retain(|entry| !entry.bundle_id.eq_ignore_ascii_case(bundle_id));
        // 不在名单里：不写文件，免得平白改一次修改时间。
        if file.apps.len() == before {
            return Ok(());
        }
        self.write(&file)
    }

    /// 每次判定都重读磁盘：设置页刚移除的应用要立刻生效。
    /// 文件不存在、读不出来或内容不是这个形状时按空名单处理——坏数据不该让电脑操控整个不可用，
    /// 判定侧随后会照常去问用户。
    fn read(&self) -> anyhow::Result<File> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(File::default());
            }
            Err(error) => return Err(error.into()),
        };
        Ok(serde_json::from_slice(&bytes).unwrap_or_default())
    }

    /// 原子替换，权限 0600：名单是用户自己的设置，别人不该读。
    fn write(&self, file: &File) -> anyhow::Result<()> {
        let mut text = serde_json::to_vec_pretty(file)?;
        text.push(b'\n');
        write_file_atomic(
            &self.path,
            &text,
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )?;
        Ok(())
    }
}
