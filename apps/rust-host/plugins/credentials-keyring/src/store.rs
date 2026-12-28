//! 凭据存放处此刻能不能用，用不了时怎么办（[`CREDENTIAL_STORE`]）。
//!
//! 存放处整个用不了有两种：系统不让加密或不让访问（[`Unusable::System`]），或者以前存的那份解不开（[`Unusable::Locked`]，只在
//! macOS 上有）。两种都不挡用户登录：这次运行改用**临时的**凭据，只在内存里，不落盘，退出就没了；存着的一律当作没有，也不去改它。
//!
//! 有几条是插件自己生成、别处的数据靠它的密钥（[`Protected`]：本机归档的密钥、配对过的设备认的身份……）。对它们说「没有」会让插件当场
//! 新建一把，恢复之后盖掉原来的。所以临时期间读它们报错，写它们一律拒绝。其中丢了就无法再生成的（[`Irreplaceable`]）在从空的开始之前
//! 要先告诉用户影响。
//!
//! 存放处恢复（[`CredentialStore::retry`]），或者用户决定不要解不开的那份（[`CredentialStore::start_over`]）之后，临时的凭据写进去，
//! 用户不用再登录一次。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use ftai_framework::{Context, Event, ServiceKey};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use ts_rs::TS;

use crate::CredentialKey;
use crate::keyring::{HostKeyring, KeyringEntry};
use crate::migrate::Migration;

/// 打包版才有；凭据存在文件里的（开发版、命令行安装包）没有这些情形，不提供。
pub const CREDENTIAL_STORE: ServiceKey<CredentialStore> = ServiceKey::new("credentialStore");

/// 存放处又能用了：这次运行里当作「没有」的凭据可能都在，用到它们的插件重新读一次。
pub struct StoreRestored;

impl Event for StoreRestored {
    const NAME: &'static str = "credentials/store-restored";
    type Input = ();
    type Output = ();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum Unusable {
    /// 以前存的那份解不开。用户可以决定不要它，从空的开始。
    Locked,
    /// 系统不让用。
    System,
}

/// [`HostKeyring`] 报「存放处整个用不了」，与某一条读不出分开。
#[derive(Debug)]
pub struct StoreUnusable {
    pub why: Unusable,
    pub detail: String,
}

impl std::fmt::Display for StoreUnusable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the credential store cannot be used: {}", self.detail)
    }
}

impl std::error::Error for StoreUnusable {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
#[ts(rename = "CredentialStoreState")]
pub enum StoreState {
    /// 照常保存。
    Saved,
    /// 只在这次运行里有效。
    Temporary { why: Unusable },
}

/// 丢了就无法再生成的一条凭据，与靠它才打得开的东西。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Irreplaceable {
    pub key: CredentialKey,
    pub name: Named,
    /// 靠它才打得开的文件或目录；不在就没有影响。
    pub path: PathBuf,
}

/// 给用户看的名字，中英两份。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Named {
    pub en: String,
    pub zh: String,
}

/// 从空的开始之后，这样东西还打不打得开。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "CredentialStoreImpact")]
pub struct Impact {
    pub name: Named,
    pub outcome: Outcome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(rename = "CredentialStoreOutcome")]
pub enum Outcome {
    /// 旧版本存的密钥还在，照常打得开。
    Kept,
    /// 密钥只在解不开的那份里，再也打不开了。
    Lost,
    /// 旧版本存的密钥读不出来，不知道有没有。
    Unknown,
}

/// 临时期间既不能说「没有」、也不能新建的凭据。
#[derive(Default)]
pub struct Protected {
    /// 其中丢了就无法再生成的，都在 FtAi 自己那份空间里。
    pub irreplaceable: Vec<Irreplaceable>,
    /// 其余的，写条目名（`ref:<名字>`、`record:<地址>`）。
    pub accounts: Vec<String>,
}

pub struct CredentialStore {
    ctx: Context,
    backend: Arc<dyn HostKeyring>,
    migration: Option<Migration>,
    irreplaceable: Vec<(KeyringEntry, Irreplaceable)>,
    protected: Vec<String>,
    state: watch::Sender<StoreState>,
    /// 启动时的核对与搬迁做完了；在那之前的读写都等着。
    settled: watch::Sender<bool>,
    memory: Mutex<HashMap<KeyringEntry, String>>,
    recovering: tokio::sync::Mutex<()>,
}

impl CredentialStore {
    /// `service` 是 FtAi 自己那份空间的 service。之后要 [`CredentialStore::start`]。
    pub fn new(
        ctx: Context,
        backend: Arc<dyn HostKeyring>,
        migration: Option<Migration>,
        service: &str,
        protected: Protected,
    ) -> Arc<CredentialStore> {
        let irreplaceable = protected
            .irreplaceable
            .into_iter()
            .map(|item| (KeyringEntry::record(service, &item.key), item))
            .collect();
        Arc::new(CredentialStore {
            ctx,
            backend,
            migration,
            irreplaceable,
            protected: protected.accounts,
            state: watch::Sender::new(StoreState::Saved),
            settled: watch::Sender::new(false),
            memory: Mutex::default(),
            recovering: tokio::sync::Mutex::new(()),
        })
    }

    /// 核对存放处能不能用，把旧版本的条目搬进来。
    pub async fn start(&self) {
        match self.backend.open().await {
            Ok(()) => self.migrate().await,
            Err(error) => {
                self.unusable(&error);
            }
        }
        self.settled.send_replace(true);
    }

    pub fn state(&self) -> StoreState {
        *self.state.borrow()
    }

    /// 启动时的核对做完之后的状态。
    pub async fn checked(&self) -> StoreState {
        self.wait().await;
        self.state()
    }

    pub fn subscribe(&self) -> watch::Receiver<StoreState> {
        self.state.subscribe()
    }

    /// 应用已经正常启动：上一次就搬完了的旧条目可以清掉。
    pub async fn started_normally(&self) {
        self.wait().await;
        if self.state() == StoreState::Saved
            && let Some(migration) = &self.migration
        {
            let kept: Vec<_> = self.irreplaceable.iter().map(|(entry, _)| entry).collect();
            migration.clean_up(&kept).await;
        }
    }

    /// 再试一次存放处能不能用。
    pub async fn retry(&self) -> anyhow::Result<StoreState> {
        self.wait().await;
        let _one = self.recovering.lock().await;
        if self.state() != StoreState::Saved {
            match self.backend.open().await {
                Ok(()) => self.restore().await?,
                Err(error) => {
                    if !self.unusable(&error) {
                        return Err(error);
                    }
                }
            }
        }
        Ok(self.state())
    }

    /// 从空的开始之后，哪些东西会打不开。只说确实在这台电脑上的。
    pub async fn impact(&self) -> Vec<Impact> {
        self.wait().await;
        let mut impacts = Vec::new();
        for (entry, item) in &self.irreplaceable {
            if !item.path.exists() {
                continue;
            }
            let saved = match &self.migration {
                Some(migration) => migration.irreplaceable(entry).await,
                None => Ok(None),
            };
            impacts.push(Impact {
                name: item.name.clone(),
                outcome: match saved {
                    Ok(Some(_)) => Outcome::Kept,
                    Ok(None) => Outcome::Lost,
                    Err(_) => Outcome::Unknown,
                },
            });
        }
        impacts
    }

    /// 用户决定不要解不开的那份，从空的开始。不是解不开时什么也不做。
    pub async fn start_over(&self) -> anyhow::Result<()> {
        self.wait().await;
        let _one = self.recovering.lock().await;
        let locked = StoreState::Temporary {
            why: Unusable::Locked,
        };
        if self.state() == locked {
            self.backend.start_over().await?;
            self.restore().await?;
        }
        Ok(())
    }

    /// 能用了：临时的写进去，再接着平时的状态。引用是用户刚给的，比存着的新；记录可能是在「没有」的前提下只补了一部分，存着的有就用
    /// 存着的。
    async fn restore(&self) -> anyhow::Result<()> {
        let memory = self.memory.lock().clone();
        let mut saving = Vec::new();
        for (entry, value) in &memory {
            let is_record = entry.account.starts_with("record:");
            if !is_record || self.backend.get(entry.clone()).await?.is_none() {
                saving.push((entry.clone(), value.clone()));
            }
        }
        if !saving.is_empty() {
            let written: Vec<_> = saving.iter().map(|(entry, _)| entry.clone()).collect();
            self.backend.set_many(saving).await?;
            if let Some(migration) = &self.migration {
                written.iter().for_each(|entry| migration.written(entry));
            }
        }
        self.migrate().await;
        self.state.send_replace(StoreState::Saved);
        // 写进去的这段时间里又改过的留到下面补：状态已经换了，之后的改动直接进存放处
        let late = std::mem::take(&mut *self.memory.lock());
        for entry in memory.keys().filter(|entry| !late.contains_key(entry)) {
            self.backend.delete(entry.clone()).await?;
        }
        for (entry, value) in late {
            if memory.get(&entry) != Some(&value) {
                self.backend.set(entry, value).await?;
            }
        }
        self.ctx.emit::<StoreRestored>(()).await;
        Ok(())
    }

    async fn migrate(&self) {
        if let Some(migration) = &self.migration {
            migration.run(&*self.backend).await;
        }
    }

    async fn wait(&self) {
        // 发送端就在自己身上，不会先没了
        let _ = self.settled.subscribe().wait_for(|settled| *settled).await;
    }

    /// 是「整个用不了」的就转成临时的，返回 true。
    fn unusable(&self, error: &anyhow::Error) -> bool {
        let Some(unusable) = error.downcast_ref::<StoreUnusable>() else {
            return false;
        };
        let state = StoreState::Temporary { why: unusable.why };
        self.state.send_if_modified(|current| {
            let changed = *current != state;
            *current = state;
            changed
        });
        true
    }

    /// 从存放处读写；整个用不了时为 None，由调用方改用临时的。
    async fn saved<T>(
        &self,
        operation: impl Future<Output = anyhow::Result<T>>,
    ) -> anyhow::Result<Option<T>> {
        if self.state() != StoreState::Saved {
            return Ok(None);
        }
        match operation.await {
            Ok(value) => Ok(Some(value)),
            Err(error) if self.unusable(&error) => {
                tracing::error!("{error:#}; credentials are kept in memory until it recovers");
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    fn is_irreplaceable(&self, entry: &KeyringEntry) -> bool {
        self.irreplaceable.iter().any(|(known, _)| known == entry)
    }

    fn is_protected(&self, entry: &KeyringEntry) -> bool {
        self.protected.contains(&entry.account) || self.is_irreplaceable(entry)
    }

    fn refuse(&self) -> anyhow::Error {
        let StoreState::Temporary { why } = self.state() else {
            return anyhow::anyhow!("the credential store just recovered; try again");
        };
        anyhow::Error::new(StoreUnusable {
            why,
            detail: "other data depends on this credential, so it is not kept in memory".into(),
        })
    }

    pub(crate) async fn get(&self, entry: KeyringEntry) -> anyhow::Result<Option<String>> {
        self.wait().await;
        let irreplaceable = self.is_irreplaceable(&entry);
        if let Some(value) = self.saved(self.backend.get(entry.clone())).await? {
            return match (&self.migration, value) {
                (Some(migration), None) if irreplaceable => migration.irreplaceable(&entry).await,
                (Some(migration), None) => migration.not_moved(&entry).await,
                (_, value) => Ok(value),
            };
        }
        if !self.is_protected(&entry) {
            return Ok(self.memory.lock().get(&entry).cloned());
        }
        if irreplaceable
            && let Some(migration) = &self.migration
            && let Some(value) = migration.irreplaceable(&entry).await?
        {
            return Ok(Some(value));
        }
        Err(self.refuse())
    }

    pub(crate) async fn set(&self, entry: KeyringEntry, value: String) -> anyhow::Result<()> {
        self.wait().await;
        let saving = self.backend.set(entry.clone(), value.clone());
        if self.saved(saving).await?.is_some() {
            if let Some(migration) = &self.migration {
                migration.written(&entry);
            }
            return Ok(());
        }
        if self.is_protected(&entry) {
            return Err(self.refuse());
        }
        self.memory.lock().insert(entry, value);
        Ok(())
    }

    pub(crate) async fn delete(&self, entry: KeyringEntry) -> anyhow::Result<bool> {
        self.wait().await;
        let deleting = self.backend.delete(entry.clone());
        if let Some(deleted) = self.saved(deleting).await? {
            return Ok(match &self.migration {
                Some(migration) => migration.deleted(&entry).await || deleted,
                None => deleted,
            });
        }
        if self.is_protected(&entry) {
            return Err(self.refuse());
        }
        Ok(self.memory.lock().remove(&entry).is_some())
    }
}
