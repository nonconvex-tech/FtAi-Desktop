//! 把旧版本逐条写在 macOS 钥匙串里的凭据搬进新的存放处。只在拿着数据目录的宿主里做：旧的后台服务已经退出，不会同时刷新某个一次
//! 有效的令牌。
//!
//! 搬到哪一步记在 `credentials-migration.json`（[`Log`]，没有机密）。原则是**「没有」与「读不出」分开**：
//!
//! - 清单由宿主只列条目名得来，不取机密，读不出的条目也列得出；再与记录索引、固定的几条取并集。
//! - 逐条读：读到的一次写进新的存放处，确实没有的记 `absent`，读不出的记 `failed`。有 `failed` 就不算搬完，那一条继续从钥匙串读，
//!   下次启动再试。
//! - 新的存放处里已经有的不覆盖：它更新。
//! - 搬完之后，要等下一次启动也正常了才删旧条目（[`Migration::clean_up`]），免得新的存放处刚好坏了。丢了无法再生成的那几条永远
//!   留着，只读不删。
//! - 用户删掉一条（如退出登录）时旧的一起删，不会因为搬迁记录丢了又搬回来。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use ftai_atomic_write::{Loaded, Rejected, WriteOptions, load, write_file_atomic};
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::keyring::{
    HostKeyring, KeyringEntry, PLUGIN_SPACE_SUFFIX, encode_legacy_account, indexed_records,
};
use crate::{CredentialKey, CredentialRecord};

/// 新的存放处里两份空间的名字。
pub const SHARED_SPACE: &str = "shared";
pub const PLUGIN_SPACE: &str = "plugins";

const LOG_FILENAME: &str = "credentials-migration.json";
const LOG_VERSION: u64 = 1;

/// 旧版本的钥匙串条目。
pub trait LegacyKeyring: Send + Sync {
    /// 一个 service 下全部条目的名字，不取机密。没有时是空的。
    fn accounts(&self, service: String) -> BoxFuture<'static, anyhow::Result<Vec<String>>>;
    /// 没有时为 None，读不出时报错。
    fn read(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>>;
    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>>;
}

/// 旧版本把条目写在哪里。
pub(crate) struct LegacyLayout {
    /// FtAi 那份空间的 service；插件空间是它加后缀。
    pub service: String,
    /// 单独映射的引用。
    pub refs: HashMap<String, KeyringEntry>,
    /// 单独映射的记录作用域：条目里只有 payload。
    pub record_scopes: HashMap<String, String>,
    /// 单独映射的那些不按数据目录区分，同机的数据目录共用。只有默认的数据目录可以清它们。
    pub owns_shared: bool,
    /// 两份记录索引：FtAi 的、插件空间的。
    pub indexes: [PathBuf; 2],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Progress {
    Pending,
    /// 已经在新的存放处里，或者用户又存了新的。
    Copied,
    /// 确实没有，或者用户已经删掉。
    Absent,
    /// 读不出来。
    Failed,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Log {
    version: u64,
    /// 键是新的存放处里的位置 `<空间>/<条目>`。
    entries: BTreeMap<String, Progress>,
    /// 清单列全了，每一条都有了结论。
    complete: bool,
    /// 旧条目清理过了。
    cleaned: bool,
}

impl Default for Log {
    fn default() -> Log {
        Log {
            version: LOG_VERSION,
            entries: BTreeMap::new(),
            complete: false,
            cleaned: false,
        }
    }
}

pub struct Migration {
    path: PathBuf,
    legacy: Arc<dyn LegacyKeyring>,
    layout: LegacyLayout,
    /// 记录读不了、也不能改写（权限等）时为 None：这次不搬，没搬的照旧从钥匙串读。
    log: Mutex<Option<Log>>,
    /// 这次启动之前就搬完了。
    completed_before: bool,
}

/// 一条旧条目：在哪里，里面是不是只有 payload。
struct Old {
    entry: KeyringEntry,
    payload_only: bool,
}

impl Migration {
    pub(crate) fn new(
        home: &std::path::Path,
        legacy: Arc<dyn LegacyKeyring>,
        layout: LegacyLayout,
    ) -> Migration {
        let path = home.join(LOG_FILENAME);
        let log = match load(&path, parse_log) {
            Loaded::Ok(log) => Some(log),
            Loaded::Missing | Loaded::Recovered { .. } => Some(Log::default()),
            Loaded::ReadOnly(_) => None,
        };
        Migration {
            path,
            legacy,
            layout,
            completed_before: log.as_ref().is_some_and(|log| log.complete),
            log: Mutex::new(log),
        }
    }

    /// 搬还没搬的。出错只记日志：没搬成的照旧从钥匙串读，下次再来。
    pub(crate) async fn run(&self, store: &dyn HostKeyring) {
        if self.log.lock().as_ref().is_none_or(|log| log.complete) {
            return;
        }
        let (found, listed_all) = self.inventory().await;
        let todo: Vec<String> = {
            let mut guard = self.log.lock();
            let Some(log) = guard.as_mut() else { return };
            for key in found {
                log.entries.entry(key).or_insert(Progress::Pending);
            }
            log.entries
                .iter()
                .filter(|(_, progress)| matches!(progress, Progress::Pending | Progress::Failed))
                .map(|(key, _)| key.clone())
                .collect()
        };
        self.save();
        let mut moving = Vec::new();
        for key in todo {
            let Some(entry) = parse_key(&key) else {
                continue;
            };
            // 上次写进去之后没来得及记，或者用户已经存了新的
            match store.get(entry.clone()).await {
                Ok(Some(_)) => {
                    self.settle(&key, Progress::Copied);
                    continue;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!("credential migration stopped: {error:#}");
                    return;
                }
            }
            match self.read_old(&entry).await {
                Ok(Some(value)) => moving.push((entry, value)),
                Ok(None) => self.settle(&key, Progress::Absent),
                Err(error) => {
                    // 键里只有条目名，没有机密
                    tracing::error!("cannot read the legacy credential {key}: {error:#}");
                    self.settle(&key, Progress::Failed);
                }
            }
        }
        let moved: Vec<String> = moving.iter().map(|(entry, _)| entry.key()).collect();
        if !moving.is_empty()
            && let Err(error) = store.set_many(moving).await
        {
            tracing::warn!("credential migration stopped: {error:#}");
            return;
        }
        for key in &moved {
            self.settle(key, Progress::Copied);
        }
        if let Some(log) = self.log.lock().as_mut() {
            log.complete = listed_all
                && log
                    .entries
                    .values()
                    .all(|progress| matches!(progress, Progress::Copied | Progress::Absent));
            tracing::info!(
                moved = moved.len(),
                complete = log.complete,
                "moved legacy credentials"
            );
        }
        self.save();
    }

    /// 要搬哪些，与有没有列全。
    async fn inventory(&self) -> (BTreeSet<String>, bool) {
        let mut found = BTreeSet::new();
        let mut listed_all = true;
        let layout = &self.layout;
        let own = [
            (layout.service.clone(), SHARED_SPACE),
            (
                format!("{}{PLUGIN_SPACE_SUFFIX}", layout.service),
                PLUGIN_SPACE,
            ),
        ];
        for ((service, space), index) in own.into_iter().zip(&layout.indexes) {
            match self.legacy.accounts(service).await {
                Ok(accounts) => found.extend(
                    accounts
                        .iter()
                        .filter(|account| is_known_account(account))
                        .map(|account| format!("{space}/{account}")),
                ),
                Err(error) => {
                    tracing::error!("cannot list the legacy credentials: {error:#}");
                    listed_all = false;
                }
            }
            found.extend(
                indexed_records(index)
                    .into_iter()
                    .map(|key| format!("{space}/record:{key}")),
            );
        }
        for (name, entry) in &layout.refs {
            // 列得出名字就知道有没有，不为一条不存在的去读钥匙串
            let exists = match self.legacy.accounts(entry.service.clone()).await {
                Ok(accounts) => accounts.contains(&entry.account),
                Err(error) => {
                    tracing::error!("cannot list the legacy credentials: {error:#}");
                    listed_all = false;
                    true
                }
            };
            if exists {
                found.insert(format!("{SHARED_SPACE}/ref:{name}"));
            }
        }
        for (scope, service) in &layout.record_scopes {
            match self.legacy.accounts(service.clone()).await {
                Ok(accounts) => found.extend(accounts.iter().map(|account| {
                    format!(
                        "{SHARED_SPACE}/record:{scope}/{}",
                        encode_legacy_account(account)
                    )
                })),
                Err(error) => {
                    tracing::error!("cannot list the legacy credentials: {error:#}");
                    listed_all = false;
                }
            }
        }
        (found, listed_all)
    }

    /// 新的存放处里没有的一条：还没搬过来的从钥匙串读。
    pub(crate) async fn not_moved(&self, entry: &KeyringEntry) -> anyhow::Result<Option<String>> {
        let settled = {
            let guard = self.log.lock();
            guard.as_ref().is_some_and(|log| {
                log.complete
                    || matches!(
                        log.entries.get(&entry.key()),
                        Some(Progress::Copied | Progress::Absent)
                    )
            })
        };
        if settled {
            return Ok(None);
        }
        self.read_old(entry).await
    }

    /// 丢了无法再生成的一条，不论搬没搬过都从钥匙串读得到；用户删掉过的不读。
    pub(crate) async fn irreplaceable(
        &self,
        entry: &KeyringEntry,
    ) -> anyhow::Result<Option<String>> {
        let deleted = {
            let guard = self.log.lock();
            guard
                .as_ref()
                .is_some_and(|log| log.entries.get(&entry.key()) == Some(&Progress::Absent))
        };
        if deleted {
            return Ok(None);
        }
        self.read_old(entry).await
    }

    /// 新的存放处里写下了这一条：旧的不再用。
    pub(crate) fn written(&self, entry: &KeyringEntry) {
        let key = entry.key();
        let changed = {
            let mut guard = self.log.lock();
            guard.as_mut().is_some_and(|log| {
                let current = log.entries.get(&key);
                // 搬完之后新增的与旧条目无关，不用记
                if current == Some(&Progress::Copied) || (current.is_none() && log.complete) {
                    return false;
                }
                log.entries.insert(key, Progress::Copied);
                true
            })
        };
        if changed {
            self.save();
        }
    }

    /// 用户删掉了这一条：旧的一起删。返回旧的有没有。
    pub(crate) async fn deleted(&self, entry: &KeyringEntry) -> bool {
        let key = entry.key();
        {
            let guard = self.log.lock();
            if guard
                .as_ref()
                .is_some_and(|log| log.complete && !log.entries.contains_key(&key))
            {
                return false;
            }
        }
        // 先记下来再删：删不掉也不会再读它
        self.settle(&key, Progress::Absent);
        self.save();
        let Some(old) = self.old(entry) else {
            return false;
        };
        self.legacy.delete(old.entry).await.unwrap_or_else(|error| {
            tracing::warn!("cannot delete the legacy credential {key}: {error:#}");
            false
        })
    }

    /// 上次启动就搬完、这次也正常启动了：删掉旧条目，`kept` 里的留着。
    pub(crate) async fn clean_up(&self, kept: &[&KeyringEntry]) {
        let due: Vec<KeyringEntry> = {
            let guard = self.log.lock();
            let Some(log) = guard
                .as_ref()
                .filter(|log| self.completed_before && log.complete && !log.cleaned)
            else {
                return;
            };
            log.entries
                .iter()
                .filter(|(_, progress)| **progress == Progress::Copied)
                .filter_map(|(key, _)| parse_key(key))
                .filter(|entry| !kept.contains(&entry))
                .collect()
        };
        let mut cleaned = true;
        for entry in due {
            let Some(old) = self.old(&entry) else {
                continue;
            };
            let own = old.entry.service.starts_with(&self.layout.service);
            if !own && !self.layout.owns_shared {
                continue;
            }
            if let Err(error) = self.legacy.delete(old.entry).await {
                tracing::warn!(
                    "cannot delete the legacy credential {}: {error:#}",
                    entry.key()
                );
                cleaned = false;
            }
        }
        if let Some(log) = self.log.lock().as_mut() {
            log.cleaned = cleaned;
        }
        self.save();
    }

    async fn read_old(&self, entry: &KeyringEntry) -> anyhow::Result<Option<String>> {
        let Some(old) = self.old(entry) else {
            return Ok(None);
        };
        let value = self.legacy.read(old.entry).await?;
        match value.filter(|value| !value.is_empty()) {
            Some(text) if old.payload_only => wrap_payload(&text).map(Some),
            value => Ok(value),
        }
    }

    /// 新的位置对应的旧条目。
    fn old(&self, entry: &KeyringEntry) -> Option<Old> {
        let layout = &self.layout;
        let plain = |service: String| {
            Some(Old {
                entry: KeyringEntry {
                    service,
                    account: entry.account.clone(),
                },
                payload_only: false,
            })
        };
        if entry.service == PLUGIN_SPACE {
            return plain(format!("{}{PLUGIN_SPACE_SUFFIX}", layout.service));
        }
        if let Some(name) = entry.account.strip_prefix("ref:")
            && let Some(mapped) = layout.refs.get(name)
        {
            return Some(Old {
                entry: mapped.clone(),
                payload_only: false,
            });
        }
        if let Some(key) = entry.account.strip_prefix("record:")
            && let Ok(key) = CredentialKey::parse(key)
            && let Some(service) = layout.record_scopes.get(key.scope())
            && let Some(account) = crate::keyring::decode_legacy_account(key.id())
        {
            return Some(Old {
                entry: KeyringEntry {
                    service: service.clone(),
                    account,
                },
                payload_only: true,
            });
        }
        plain(layout.service.clone())
    }

    fn settle(&self, key: &str, progress: Progress) {
        if let Some(log) = self.log.lock().as_mut() {
            log.entries.insert(key.to_owned(), progress);
        }
    }

    /// 记不下来时只记日志：下次启动会重来一遍，已经搬过的不会覆盖。
    fn save(&self) {
        let text = match self.log.lock().as_ref().map(serde_json::to_string_pretty) {
            Some(Ok(text)) => text,
            _ => return,
        };
        let options = WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        };
        if let Err(error) = write_file_atomic(&self.path, format!("{text}\n").as_bytes(), options) {
            tracing::warn!("cannot save the credential migration log: {error}");
        }
    }
}

/// 只认凭据服务写下的两种条目。
fn is_known_account(account: &str) -> bool {
    account.starts_with("ref:")
        || account
            .strip_prefix("record:")
            .is_some_and(|key| CredentialKey::parse(key).is_ok())
}

fn parse_key(key: &str) -> Option<KeyringEntry> {
    let (service, account) = key.split_once('/')?;
    Some(KeyringEntry {
        service: service.to_owned(),
        account: account.to_owned(),
    })
}

/// 旧条目里只有 payload，新的存完整的记录。
fn wrap_payload(text: &str) -> anyhow::Result<String> {
    match serde_json::from_str::<Value>(text) {
        Ok(payload @ Value::Object(_)) => {
            Ok(serde_json::to_string(&CredentialRecord::Grant { payload })?)
        }
        _ => anyhow::bail!("the entry holds an unreadable value"),
    }
}

fn parse_log(bytes: &[u8]) -> Result<Log, Rejected> {
    let log: Value =
        serde_json::from_slice(bytes).map_err(|error| Rejected::Corrupt(error.to_string()))?;
    match log.get("version").and_then(Value::as_u64) {
        Some(version) if version > LOG_VERSION => return Err(Rejected::Newer(version)),
        Some(LOG_VERSION) => {}
        _ => return Err(Rejected::Corrupt("no known version".into())),
    }
    serde_json::from_value(log).map_err(|error| Rejected::Corrupt(error.to_string()))
}
