//! 给 TS 插件的凭据服务 `ctx.credentials`（扩展点表的 `credentials`），按插件隔离：
//!
//! - **存储**：插件的条目都在插件空间（[`PLUGIN_CREDENTIALS`]：与 FtAi 自己的存储同一种后端、另一份），FtAi 自己与 0.12 只读写
//!   [`CREDENTIALS`] 那一份，两边不相交。插件空间里全部存成记录：作用域段是插件名的哈希（[`space_scope`]），引用的 id 是 `r` 加
//!   引用名的十六进制，记录的 id 是 `k` 加插件写的 `<scope>/<id>` 的十六进制。引用也存成记录，是因为钥匙串没有枚举引用的接口、
//!   记录有索引：要列得出一个插件的全部条目（卸载时清掉、找别的插件存的同名引用）。
//! - **读引用**：自己的空间 → 插件进程的启动环境 → 别人保管的（FtAi 的存储，含 0.12 留下的没有主人的条目；别的插件的空间）。
//!   最后一层第三方插件要用户允许：没允许时按没配置答、不等待，记一条请求给界面提示（同一个插件与引用名在这次运行里只记一次）；
//!   一方插件不要允许。记录与 `set`、`unset` 只在自己的空间里。
//! - **允许**按「插件 × 引用名」记在 `$FTAI_HOST_HOME/plugin-credential-grants.json`，界面可以撤销；请求只在内存里。
//! - **变化通知**（`credentials.updates`）只给读得到这一项的插件：自己空间里的写入只给自己；引用的写入另给允许过它（或一方）的插件；
//!   允许与撤销给那个插件。变化取自两份存储的事件，所以只有本宿主的写入，同 FtAi 自己的凭据。
//! - **卸载**：清掉这个插件的空间、允许与请求（[`CredentialAccess::forget`]）。
//!
//! 隔离只在接口这一层：调用方插件名由插件进程按作用域标明，同一进程里的插件之间没有隔离，挡不住直接读进程内存或存储的插件。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use ftai_ext::{
    ApiError, CAPABILITY_NOT_DECLARED, CREDENTIALS_API, Caller, Capability, CredentialInfo,
    CredentialModifyFrame, CredentialRecordEntry, CredentialRecordInfo, CredentialRecordKind,
    CredentialUpdate, CredentialsApi, ResolvedCredential,
};
use ftai_framework::Context;
use ftai_plugin_credentials_keyring::{
    CREDENTIALS, CredentialKey, CredentialProvider, CredentialRecord, CredentialRef, Environment,
    Mutate, PLUGIN_CREDENTIALS, PluginSpaceUpdated, RecordKind, ReferenceUpdated,
};
use ftai_remote::{Remote, RemoteError};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::{FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, oneshot, watch};
use ts_rs::TS;

/// 允许的记录在 FTAI_HOST_HOME 下的文件名。只有插件名与引用名，没有机密。
pub const GRANTS_FILENAME: &str = "plugin-credential-grants.json";
const GRANTS_VERSION: u64 = 1;

/// `modifyRecord` 等插件交回结论的上限。期间宿主持着存储的锁（文件锁或索引锁），别的写入都在等；同存储等锁的上限（30 秒）。
const DECISION_TIMEOUT: Duration = Duration::from_secs(30);

/// 插件空间给出的值的来源层。
const SOURCE_PLUGIN: &str = "plugin";
const SOURCE_ENV: &str = "env";

/// 一个插件与它读的一个引用名：一条允许或一条请求。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct CredentialAccessEntry {
    /// 插件名（包名）。
    pub plugin: String,
    /// 引用名（环境变量名）。
    pub reference: String,
}

/// 设置页看到的凭据访问：用户允许过的，与这次运行里插件读过、还没允许的（按插件与引用名排好）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct CredentialAccessSnapshot {
    pub grants: Vec<CredentialAccessEntry>,
    pub requests: Vec<CredentialAccessEntry>,
}

/// 一条变化通知给谁。
#[derive(Debug, Clone)]
enum Audience {
    /// 只给这个插件：它自己的记录、它的允许与撤销。
    Owner(String),
    /// 读得到这个引用的：存它的插件（FtAi 的存储为 None），以及一方插件与允许过它的插件。
    Readers {
        owner: Option<String>,
        reference: String,
    },
}

#[derive(Debug, Clone)]
struct Notice {
    audience: Audience,
    update: CredentialUpdate,
}

/// 允许与请求，都是（插件名，引用名）。
#[derive(Default)]
struct Access {
    grants: BTreeSet<(String, String)>,
    requests: BTreeSet<(String, String)>,
}

/// 等插件交回结论的一次 `modifyRecord`。
struct Lease {
    plugin: String,
    decide: oneshot::Sender<anyhow::Result<Option<CredentialRecord>>>,
}

/// 插件空间里一条条目说的是什么（从 id 解出来）。
enum Item {
    Reference(String),
    Record(String),
}

/// 凭据访问：允许、请求、变化通知与插件空间的地址。宿主起插件进程时建一个；`credentials` 服务只在两份存储都在时提供
/// （[`provide`]），设置页的允许与撤销不依赖存储。
pub(crate) struct CredentialAccess {
    ctx: Context,
    grants_path: PathBuf,
    /// 插件进程的启动环境：插件进程继承宿主的环境（crates/plugin-host 的 `run`），所以就是宿主的。
    environment: Environment,
    state: Mutex<Access>,
    /// 允许与请求变了（设置页的 `pluginCredentials.watch`）。
    changes: watch::Sender<u64>,
    notices: broadcast::Sender<Notice>,
    /// 插件空间的作用域段 → 插件名：存储的变化事件只带编码过的地址，据此找回插件。经过这里的调用都会登记。
    owners: Mutex<HashMap<String, String>>,
    leases: Arc<Mutex<HashMap<u64, Lease>>>,
    next_lease: AtomicU64,
}

impl CredentialAccess {
    pub(crate) fn new(
        ctx: Context,
        home: &Path,
        environment: Environment,
    ) -> Arc<CredentialAccess> {
        let grants_path = home.join(GRANTS_FILENAME);
        let grants = load_grants(&grants_path);
        Arc::new(CredentialAccess {
            ctx,
            grants_path,
            environment,
            state: Mutex::new(Access {
                grants,
                requests: BTreeSet::new(),
            }),
            changes: watch::channel(0).0,
            notices: broadcast::channel(64).0,
            owners: Mutex::new(HashMap::new()),
            leases: Arc::default(),
            next_lease: AtomicU64::new(1),
        })
    }

    fn stores(&self) -> anyhow::Result<(Arc<dyn CredentialProvider>, Arc<dyn CredentialProvider>)> {
        match (self.ctx.get(CREDENTIALS), self.ctx.get(PLUGIN_CREDENTIALS)) {
            (Some(shared), Some(space)) => Ok((shared, space)),
            _ => Err(ApiError::new("unavailable", "credentials are not available").into()),
        }
    }

    /// 这个插件在插件空间里的作用域段，顺带登记它属于谁。
    fn scope_of(&self, plugin: &str) -> String {
        let scope = space_scope(plugin);
        self.owners
            .lock()
            .unwrap()
            .insert(scope.clone(), plugin.to_owned());
        scope
    }

    /// 别人保管的引用这个插件能不能读：一方插件都能，第三方插件要用户允许过。
    fn may_read(&self, caller: &Caller, plugin: &str, reference: &str) -> bool {
        // 读别人保管的要先在 `ftai.capabilities` 里声明（docs/rust-host/plugin-capabilities.md）
        if !caller.capabilities.has(Capability::CredentialsShared) {
            return false;
        }
        caller.first_party
            || self
                .state
                .lock()
                .unwrap()
                .grants
                .contains(&(plugin.to_owned(), reference.to_owned()))
    }

    pub(crate) fn snapshot(&self) -> CredentialAccessSnapshot {
        let entries = |set: &BTreeSet<(String, String)>| {
            set.iter()
                .map(|(plugin, reference)| CredentialAccessEntry {
                    plugin: plugin.clone(),
                    reference: reference.clone(),
                })
                .collect()
        };
        let state = self.state.lock().unwrap();
        CredentialAccessSnapshot {
            grants: entries(&state.grants),
            requests: entries(&state.requests),
        }
    }

    fn changed(&self) {
        self.changes.send_modify(|revision| *revision += 1);
    }

    fn notify(&self, audience: Audience, update: CredentialUpdate) {
        // 没有订阅的插件时发送失败，没有关系
        let _ = self.notices.send(Notice { audience, update });
    }

    /// 插件读了一个别人保管、它没被允许读的引用：记一条请求给设置页与提示。已经记过的不再记。
    fn request(&self, plugin: &str, reference: &str) {
        let added = self
            .state
            .lock()
            .unwrap()
            .requests
            .insert((plugin.to_owned(), reference.to_owned()));
        if added {
            self.changed();
        }
    }

    /// 用户允许这个插件读这个引用（设置页或提示上的「允许」），从下一次读起生效。先落盘再生效，落盘失败时什么也不改。
    pub(crate) fn allow(&self, entry: CredentialAccessEntry) -> anyhow::Result<()> {
        parse_reference(entry.reference.clone())?;
        if entry.plugin.is_empty() {
            return Err(ApiError::new("invalid_params", "a grant needs a plugin").into());
        }
        let pair = (entry.plugin.clone(), entry.reference.clone());
        {
            let mut state = self.state.lock().unwrap();
            if state.grants.insert(pair.clone()) {
                if let Err(error) = self.persist(&state.grants) {
                    state.grants.remove(&pair);
                    return Err(error);
                }
            }
            state.requests.remove(&pair);
        }
        self.changed();
        // 这个插件读到的值变了（从没有到有），同一次写入那样告诉它
        self.notify(
            Audience::Owner(entry.plugin),
            CredentialUpdate::Reference {
                reference: entry.reference,
            },
        );
        Ok(())
    }

    /// 撤销一条允许；本来就没有时什么也不做。之后再读到时重新记一条请求。
    pub(crate) fn revoke(&self, entry: CredentialAccessEntry) -> anyhow::Result<()> {
        let pair = (entry.plugin.clone(), entry.reference.clone());
        {
            let mut state = self.state.lock().unwrap();
            if !state.grants.remove(&pair) {
                return Ok(());
            }
            if let Err(error) = self.persist(&state.grants) {
                state.grants.insert(pair);
                return Err(error);
            }
        }
        self.changed();
        self.notify(
            Audience::Owner(entry.plugin),
            CredentialUpdate::Reference {
                reference: entry.reference,
            },
        );
        Ok(())
    }

    /// 卸载收尾：不论换插件进程成功与否都清理，清完把换进程的结果原样交回。
    pub(crate) async fn forget_after<T, E>(
        &self,
        plugin: &str,
        reloaded: Result<T, E>,
    ) -> Result<T, E> {
        self.forget(plugin).await;
        reloaded
    }

    /// 插件卸载了：清掉它的允许、请求与插件空间里的全部条目。卸载已经完成，失败只记日志；存储不在（钥匙串不可用）时空间留着，
    /// 重装后的同名插件还读得到。
    pub(crate) async fn forget(&self, plugin: &str) {
        {
            let mut state = self.state.lock().unwrap();
            let before = state.grants.len();
            state.grants.retain(|(owner, _)| owner != plugin);
            if state.grants.len() != before
                && let Err(error) = self.persist(&state.grants)
            {
                tracing::warn!(plugin, "cannot save credential grants: {error:#}");
            }
            state.requests.retain(|(owner, _)| owner != plugin);
        }
        self.changed();
        let space = match self.stores() {
            Ok((_, space)) => space,
            Err(error) => {
                tracing::warn!(
                    plugin,
                    "credentials of the removed plugin are kept: {error:#}"
                );
                return;
            }
        };
        let scope = self.scope_of(plugin);
        let entries = match space.list_records().await {
            Ok(entries) => entries,
            Err(error) => {
                tracing::warn!(
                    plugin,
                    "cannot list credentials of the removed plugin: {error:#}"
                );
                return;
            }
        };
        for entry in entries
            .into_iter()
            .filter(|entry| entry.key.scope() == scope)
        {
            if let Err(error) = space.delete_record(&entry.key).await {
                tracing::warn!(
                    plugin,
                    "cannot delete a credential of the removed plugin: {error:#}"
                );
            }
        }
    }

    fn persist(&self, grants: &BTreeSet<(String, String)>) -> anyhow::Result<()> {
        let mut by_plugin: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for (plugin, reference) in grants {
            by_plugin.entry(plugin).or_default().push(reference);
        }
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(
                &json!({ "version": GRANTS_VERSION, "grants": by_plugin })
            )?
        );
        write_file_atomic(
            &self.grants_path,
            text.as_bytes(),
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )?;
        Ok(())
    }

    /// FtAi 的存储里一个引用变了：给读得到它的插件。
    fn shared_reference_updated(&self, reference: CredentialRef) {
        let reference = String::from(reference);
        self.notify(
            Audience::Readers {
                owner: None,
                reference: reference.clone(),
            },
            CredentialUpdate::Reference { reference },
        );
    }

    /// 插件空间里一条变了：解出是谁的哪一项。
    fn plugin_space_updated(&self, key: CredentialKey) {
        let Some(owner) = self.owners.lock().unwrap().get(key.scope()).cloned() else {
            return;
        };
        match item_of(&key) {
            Some(Item::Reference(reference)) => self.notify(
                Audience::Readers {
                    owner: Some(owner),
                    reference: reference.clone(),
                },
                CredentialUpdate::Reference { reference },
            ),
            Some(Item::Record(key)) => {
                self.notify(Audience::Owner(owner), CredentialUpdate::Record { key })
            }
            None => {}
        }
    }

    fn reaches(&self, caller: &Caller, plugin: &str, audience: &Audience) -> bool {
        match audience {
            Audience::Owner(owner) => owner == plugin,
            Audience::Readers { owner, reference } => {
                owner.as_deref() == Some(plugin) || self.may_read(caller, plugin, reference)
            }
        }
    }

    /// 别人保管的这个引用：FtAi 的存储在前（含 0.12 留下的），别的插件的空间按地址的先后在后。
    async fn foreign(
        &self,
        scope: &str,
        reference: &CredentialRef,
        shared: &dyn CredentialProvider,
        space: &dyn CredentialProvider,
    ) -> anyhow::Result<Option<ResolvedCredential>> {
        if let Some(found) = shared.resolve(reference).await? {
            return Ok(Some(ResolvedCredential {
                value: found.value,
                source: found.source,
            }));
        }
        let id = reference_id(reference);
        for entry in space.list_records().await? {
            if entry.key.scope() == scope || entry.key.id() != id {
                continue;
            }
            if let Some(value) = api_key(space, &entry.key).await? {
                return Ok(Some(ResolvedCredential {
                    value,
                    source: SOURCE_PLUGIN.into(),
                }));
            }
        }
        Ok(None)
    }

    /// `resolve` 与 `describe` 共用的分层查找。
    async fn lookup(
        &self,
        caller: &Caller,
        reference: String,
    ) -> anyhow::Result<Option<ResolvedCredential>> {
        let plugin = plugin_of(caller)?;
        let reference = parse_reference(reference)?;
        let (shared, space) = self.stores()?;
        let scope = self.scope_of(&plugin);
        if let Some(value) = api_key(&*space, &reference_key(&scope, &reference)).await? {
            return Ok(Some(ResolvedCredential {
                value,
                source: SOURCE_PLUGIN.into(),
            }));
        }
        if let Some(value) =
            (self.environment)(reference.as_str()).filter(|value| !value.is_empty())
        {
            return Ok(Some(ResolvedCredential {
                value,
                source: SOURCE_ENV.into(),
            }));
        }
        let found = self.foreign(&scope, &reference, &*shared, &*space).await?;
        if found.is_some() && !caller.capabilities.has(Capability::CredentialsShared) {
            // 没声明就读别人保管的：报错让作者在开发时发现，不记请求、不提示用户
            return Err(ApiError::new(
                CAPABILITY_NOT_DECLARED,
                format!(
                    "`{}` is held by someone else; declare `{}` in ftai.capabilities to read it",
                    reference.as_str(),
                    Capability::CredentialsShared.name()
                ),
            )
            .into());
        }
        if found.is_some() && !self.may_read(caller, &plugin, reference.as_str()) {
            // 没允许：按没配置答、不等用户，界面提示用户
            self.request(&plugin, reference.as_str());
            return Ok(None);
        }
        Ok(found)
    }
}

/// 插件空间里一个插件的作用域段：`p` 加插件名 sha256 的前 16 字节的十六进制。包名最长 214 个字符，编码整个名字会让钥匙串的条目名
/// 超出 Windows 凭据管理器的上限（513 个字符）；定长的哈希不会，撞上的可能可以忽略。
fn space_scope(plugin: &str) -> String {
    format!("p{}", hex(&Sha256::digest(plugin.as_bytes())[..16]))
}

fn reference_id(reference: &CredentialRef) -> String {
    format!("r{}", hex(reference.as_str().as_bytes()))
}

fn reference_key(scope: &str, reference: &CredentialRef) -> CredentialKey {
    CredentialKey::new(scope, &reference_id(reference)).expect("hex segments are valid")
}

fn record_key(scope: &str, key: &CredentialKey) -> CredentialKey {
    CredentialKey::new(scope, &format!("k{}", hex(key.as_str().as_bytes())))
        .expect("hex segments are valid")
}

fn item_of(key: &CredentialKey) -> Option<Item> {
    let (tag, digits) = key.id().split_at(1);
    let text = String::from_utf8(unhex(digits)?).ok()?;
    match tag {
        "r" => Some(Item::Reference(text)),
        "k" => Some(Item::Record(text)),
        _ => None,
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(digits: &str) -> Option<Vec<u8>> {
    if digits.len() % 2 != 0 {
        return None;
    }
    (0..digits.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(digits.get(at..at + 2)?, 16).ok())
        .collect()
}

/// 插件空间里存成记录的一个引用的值。
async fn api_key(
    space: &dyn CredentialProvider,
    key: &CredentialKey,
) -> anyhow::Result<Option<String>> {
    Ok(match space.read_record(key).await? {
        Some(CredentialRecord::ApiKey {
            key: Some(value), ..
        }) => Some(value),
        _ => None,
    })
}

/// 调用方插件；不归属插件的调用（经 `agent.ctx`）没有自己的空间。
fn plugin_of(caller: &Caller) -> anyhow::Result<String> {
    caller
        .plugin
        .clone()
        .ok_or_else(|| ApiError::new("forbidden", "only a plugin can use credentials").into())
}

fn parse_reference(name: String) -> anyhow::Result<CredentialRef> {
    CredentialRef::new(name)
        .map_err(|error| ApiError::new("invalid_params", format!("{error:#}")).into())
}

fn parse_key(key: String) -> anyhow::Result<CredentialKey> {
    CredentialKey::parse(&key)
        .map_err(|error| ApiError::new("invalid_params", format!("{error:#}")).into())
}

fn to_wire(record: Option<CredentialRecord>) -> anyhow::Result<Option<Value>> {
    Ok(record.map(serde_json::to_value).transpose()?)
}

fn from_wire(value: Value) -> Result<CredentialRecord, ApiError> {
    serde_json::from_value(value).map_err(|error| {
        ApiError::new(
            "invalid_params",
            format!("not a credential record: {error}"),
        )
    })
}

fn kind_of(kind: RecordKind) -> CredentialRecordKind {
    match kind {
        RecordKind::ApiKey => CredentialRecordKind::ApiKey,
        RecordKind::Grant => CredentialRecordKind::Grant,
    }
}

/// 读允许的记录；没有文件时为空。内容不对时也按空的开始并记错误：允许可以重新给，宿主不因此起不来；下一次允许或撤销会覆盖它。
fn load_grants(path: &Path) -> BTreeSet<(String, String)> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return BTreeSet::new(),
        Err(error) => {
            tracing::error!("cannot read {}: {error}", path.display());
            return BTreeSet::new();
        }
    };
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Document {
        version: u64,
        grants: BTreeMap<String, Vec<String>>,
    }
    let parsed = serde_json::from_str::<Document>(&text)
        .ok()
        .filter(|document| document.version == GRANTS_VERSION)
        .filter(|document| {
            document
                .grants
                .values()
                .flatten()
                .all(|reference| CredentialRef::is_valid(reference))
        });
    let Some(document) = parsed else {
        tracing::error!(
            "{} is not a version {GRANTS_VERSION} grant list; starting without grants",
            path.display()
        );
        return BTreeSet::new();
    };
    document
        .grants
        .into_iter()
        .flat_map(|(plugin, references)| {
            references
                .into_iter()
                .map(move |reference| (plugin.clone(), reference))
        })
        .collect()
}

/// 插件撤下 `modifyRecord` 的流时摘掉它的租约：变更函数随之拿到取消，什么也不写。
struct LeaseGuard {
    leases: Arc<Mutex<HashMap<u64, Lease>>>,
    lease: u64,
}

impl Drop for LeaseGuard {
    fn drop(&mut self) {
        self.leases.lock().unwrap().remove(&self.lease);
    }
}

/// 进行中的 `modifyRecord`：先等锁内读到的记录，再等写入的结果。
struct Modifying {
    current: Option<oneshot::Receiver<Option<CredentialRecord>>>,
    settled: oneshot::Receiver<anyhow::Result<Option<CredentialRecord>>>,
    lease: u64,
    _guard: LeaseGuard,
}

fn failed_stream<T: Send + 'static>(error: anyhow::Error) -> BoxStream<'static, anyhow::Result<T>> {
    futures::stream::once(async move { Err(error) }).boxed()
}

/// `credentials` 服务的提供方。
pub(crate) struct Credentials(pub(crate) Arc<CredentialAccess>);

impl CredentialsApi for Credentials {
    fn resolve(
        &self,
        caller: &Caller,
        reference: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<ResolvedCredential>>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move { access.lookup(&caller, reference).await }.boxed()
    }

    fn describe(
        &self,
        caller: &Caller,
        reference: String,
    ) -> BoxFuture<'static, anyhow::Result<CredentialInfo>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let found = access.lookup(&caller, reference).await?;
            Ok(CredentialInfo {
                configured: found.is_some(),
                source: found.map(|found| found.source),
                // 自己的空间排在启动环境之前，`set` 总能写
                writable: true,
            })
        }
        .boxed()
    }

    fn set(
        &self,
        caller: &Caller,
        reference: String,
        value: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let reference = parse_reference(reference)?;
            if value.is_empty() {
                return Err(ApiError::new(
                    "invalid_params",
                    format!("an empty value cannot be stored for \"{reference}\"; use unset"),
                )
                .into());
            }
            let (_, space) = access.stores()?;
            let key = reference_key(&access.scope_of(&plugin), &reference);
            let mutate: Mutate = Box::new(move |_| {
                async move {
                    Ok(Some(CredentialRecord::ApiKey {
                        key: Some(value),
                        env: None,
                    }))
                }
                .boxed()
            });
            space.modify_record(&key, mutate).await?;
            Ok(())
        }
        .boxed()
    }

    fn unset(&self, caller: &Caller, reference: String) -> BoxFuture<'static, anyhow::Result<()>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let reference = parse_reference(reference)?;
            let (_, space) = access.stores()?;
            space
                .delete_record(&reference_key(&access.scope_of(&plugin), &reference))
                .await
        }
        .boxed()
    }

    fn read_record(
        &self,
        caller: &Caller,
        key: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let key = parse_key(key)?;
            let (_, space) = access.stores()?;
            to_wire(
                space
                    .read_record(&record_key(&access.scope_of(&plugin), &key))
                    .await?,
            )
        }
        .boxed()
    }

    fn describe_record(
        &self,
        caller: &Caller,
        key: String,
    ) -> BoxFuture<'static, anyhow::Result<CredentialRecordInfo>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let key = parse_key(key)?;
            let (_, space) = access.stores()?;
            let info = space
                .describe_record(&record_key(&access.scope_of(&plugin), &key))
                .await?;
            Ok(CredentialRecordInfo {
                configured: info.configured,
                kind: info.kind.map(kind_of),
                writable: info.writable,
            })
        }
        .boxed()
    }

    fn list_records(
        &self,
        caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Vec<CredentialRecordEntry>>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let (_, space) = access.stores()?;
            let scope = access.scope_of(&plugin);
            let mut entries: Vec<CredentialRecordEntry> = space
                .list_records()
                .await?
                .into_iter()
                .filter(|entry| entry.key.scope() == scope)
                .filter_map(|entry| match item_of(&entry.key) {
                    Some(Item::Record(key)) => Some(CredentialRecordEntry {
                        key,
                        kind: kind_of(entry.kind),
                    }),
                    _ => None,
                })
                .collect();
            entries.sort_by(|a, b| a.key.cmp(&b.key));
            Ok(entries)
        }
        .boxed()
    }

    fn modify_record(
        &self,
        caller: &Caller,
        key: String,
    ) -> BoxStream<'static, anyhow::Result<CredentialModifyFrame>> {
        let access = self.0.clone();
        let prepared = plugin_of(caller).and_then(|plugin| {
            let key = parse_key(key)?;
            let (_, space) = access.stores()?;
            Ok((plugin, key, space))
        });
        let (plugin, key, space) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return failed_stream(error),
        };
        let address = record_key(&access.scope_of(&plugin), &key);
        let lease = access.next_lease.fetch_add(1, Ordering::Relaxed);
        let (decide, decided) = oneshot::channel();
        access
            .leases
            .lock()
            .unwrap()
            .insert(lease, Lease { plugin, decide });
        let guard = LeaseGuard {
            leases: access.leases.clone(),
            lease,
        };
        let (current_tx, current_rx) = oneshot::channel();
        // 变更函数在存储的锁里跑：把读到的交给插件，等它交回结论。插件撤下流、超时都不写
        let mutate: Mutate = Box::new(move |current| {
            async move {
                if current_tx.send(current).is_err() {
                    return Err(
                        ApiError::new("cancelled", "the plugin abandoned the change").into(),
                    );
                }
                match tokio::time::timeout(DECISION_TIMEOUT, decided).await {
                    Ok(Ok(decision)) => decision,
                    Ok(Err(_)) => {
                        Err(ApiError::new("cancelled", "the plugin abandoned the change").into())
                    }
                    Err(_) => Err(ApiError::new(
                        "credentials/modify-timeout",
                        "the plugin did not decide the record change within 30 seconds",
                    )
                    .into()),
                }
            }
            .boxed()
        });
        let (settled_tx, settled_rx) = oneshot::channel();
        // 写入另起任务：插件交回结论之后即使撤下流，写入也照常做完，不会只写一半
        tokio::spawn(async move {
            let _ = settled_tx.send(space.modify_record(&address, mutate).await);
        });
        let modifying = Modifying {
            current: Some(current_rx),
            settled: settled_rx,
            lease,
            _guard: guard,
        };
        futures::stream::unfold(Some(modifying), |modifying| async move {
            let mut modifying = modifying?;
            if let Some(current) = modifying.current.take() {
                return match current.await {
                    Ok(record) => {
                        let lease = modifying.lease.to_string();
                        let frame = to_wire(record)
                            .map(|record| CredentialModifyFrame::Current { lease, record });
                        let next = frame.is_ok().then_some(modifying);
                        Some((frame, next))
                    }
                    // 变更函数没有被调用：存储在读到记录之前就失败了（等锁超时、文件损坏），交出它的错误
                    Err(_) => {
                        let error = match modifying.settled.await {
                            Ok(Err(error)) => error,
                            _ => anyhow::anyhow!(
                                "the record change ended without reading the record"
                            ),
                        };
                        Some((Err(error), None))
                    }
                };
            }
            let frame = match modifying.settled.await {
                Ok(written) => written
                    .and_then(to_wire)
                    .map(|record| CredentialModifyFrame::Settled { record }),
                Err(_) => Err(anyhow::anyhow!("the record change was dropped")),
            };
            Some((frame, None))
        })
        .boxed()
    }

    fn commit_record(
        &self,
        caller: &Caller,
        lease: String,
        record: Option<Value>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let expired = || {
                ApiError::new(
                    "credentials/lease-expired",
                    "this record change is no longer waiting for a decision",
                )
            };
            let id: u64 = lease.parse().map_err(|_| expired())?;
            // 别的插件的租约按不存在答：不能替别人定下改动
            let lease = {
                let mut leases = access.leases.lock().unwrap();
                if leases.get(&id).is_none_or(|lease| lease.plugin != plugin) {
                    return Err(expired().into());
                }
                leases.remove(&id).expect("checked above")
            };
            match record.map(from_wire).transpose() {
                Ok(next) => lease.decide.send(Ok(next)).map_err(|_| expired().into()),
                Err(invalid) => {
                    let _ = lease.decide.send(Err(invalid.clone().into()));
                    Err(invalid.into())
                }
            }
        }
        .boxed()
    }

    fn delete_record(
        &self,
        caller: &Caller,
        key: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let (access, caller) = (self.0.clone(), caller.clone());
        async move {
            let plugin = plugin_of(&caller)?;
            let key = parse_key(key)?;
            let (_, space) = access.stores()?;
            space
                .delete_record(&record_key(&access.scope_of(&plugin), &key))
                .await
        }
        .boxed()
    }

    fn updates(&self, caller: &Caller) -> BoxStream<'static, anyhow::Result<CredentialUpdate>> {
        let plugin = match plugin_of(caller) {
            Ok(plugin) => plugin,
            Err(error) => return failed_stream(error),
        };
        let (access, caller) = (self.0.clone(), caller.clone());
        let receiver = access.notices.subscribe();
        futures::stream::unfold(receiver, move |mut receiver| {
            let (access, caller, plugin) = (access.clone(), caller.clone(), plugin.clone());
            async move {
                loop {
                    match receiver.recv().await {
                        // 读不读得到按送达这一刻算：允许或撤销之后立即按新的
                        Ok(notice) if access.reaches(&caller, &plugin, &notice.audience) => {
                            return Some((Ok(notice.update), receiver));
                        }
                        Ok(_) => {}
                        // 订阅方来不及收，通知丢了；只记条数，不涉及凭据内容
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::warn!(
                                plugin = %plugin,
                                skipped,
                                "credential notices dropped, the plugin may miss changes"
                            );
                        }
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
            }
        })
        .boxed()
    }
}

/// 两份存储都在时提供 `credentials` 服务（`ctx.inject` 的作用域里），并把两份存储的变化接成给插件的通知；存储撤销时一起撤销。
pub(crate) fn provide(access: &Arc<CredentialAccess>, scope: &Context) {
    let notified = access.clone();
    scope.on::<ReferenceUpdated, _, _>(move |reference| {
        notified.shared_reference_updated(reference);
        async {}
    });
    let notified = access.clone();
    scope.on::<PluginSpaceUpdated, _, _>(move |key| {
        notified.plugin_space_updated(key);
        async {}
    });
    if let Err(error) = scope.provide(
        CREDENTIALS_API,
        Arc::new(Credentials(access.clone())) as Arc<dyn CredentialsApi>,
    ) {
        tracing::error!("cannot provide credentials to ts plugins: {error:#}");
    }
}

/// 参数不对时带它的错误码（`invalid_params`），落盘失败等其余的按 `failed`。
fn remote_error(error: anyhow::Error) -> RemoteError {
    match error.downcast::<ApiError>() {
        Ok(error) => RemoteError::new(error.code, error.message),
        Err(error) => RemoteError::new("failed", format!("{error:#}")),
    }
}

/// 设置页的凭据访问（宿主协议）：`pluginCredentials.watch` 连上时先给一份，之后每次变化给一份；`allow`、`revoke` 改一条允许。
pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    access: &Arc<CredentialAccess>,
) -> anyhow::Result<()> {
    let watched = access.clone();
    remote.stream(ctx, "pluginCredentials.watch", move |(): ()| {
        let changes = watched.changes.subscribe();
        futures::stream::unfold(
            (watched.clone(), changes, true),
            |(access, mut changes, first)| async move {
                if !first && changes.changed().await.is_err() {
                    return None;
                }
                changes.borrow_and_update();
                let snapshot = access.snapshot();
                Some((Ok::<_, RemoteError>(snapshot), (access, changes, false)))
            },
        )
    })?;
    let allowing = access.clone();
    remote.call(
        ctx,
        "pluginCredentials.allow",
        move |entry: CredentialAccessEntry| {
            let result = allowing.allow(entry).map_err(remote_error);
            async move { result }
        },
    )?;
    let revoking = access.clone();
    remote.call(
        ctx,
        "pluginCredentials.revoke",
        move |entry: CredentialAccessEntry| {
            let result = revoking.revoke(entry).map_err(remote_error);
            async move { result }
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use ftai_framework::App;
    use ftai_plugin_credentials_keyring::file::{Config, FileProvider};
    use serde_json::json;

    use super::*;

    const A: &str = "@acme/plugin-a";
    const B: &str = "@acme/plugin-b";
    const FIRST_PARTY: &str = "@ftai/plugin-feedback";

    struct Fixture {
        home: tempfile::TempDir,
        app: App,
        env: Arc<Mutex<HashMap<String, String>>>,
        access: Arc<CredentialAccess>,
    }

    impl Fixture {
        /// 开发版的两份文件存储，FtAi 的那份的启动环境与插件的启动环境是同一份表。
        fn new() -> Fixture {
            let home = tempfile::tempdir().unwrap();
            let app = App::new();
            let env: Arc<Mutex<HashMap<String, String>>> = Arc::default();
            let environment = |env: &Arc<Mutex<HashMap<String, String>>>| -> Environment {
                let env = env.clone();
                Arc::new(move |name| env.lock().unwrap().get(name).cloned())
            };
            let stores = app.context().child("credentials");
            let shared = FileProvider::new(
                stores.clone(),
                Config {
                    home: home.path().into(),
                    path: None,
                },
                environment(&env),
            );
            stores
                .provide(CREDENTIALS, Arc::new(shared) as Arc<dyn CredentialProvider>)
                .unwrap();
            let space = FileProvider::plugin_space(stores.clone(), home.path());
            stores
                .provide(
                    PLUGIN_CREDENTIALS,
                    Arc::new(space) as Arc<dyn CredentialProvider>,
                )
                .unwrap();
            let access =
                CredentialAccess::new(app.context().clone(), home.path(), environment(&env));
            provide(&access, &app.context().child("credentials-api"));
            Fixture {
                home,
                app,
                env,
                access,
            }
        }

        fn api(&self) -> Credentials {
            Credentials(self.access.clone())
        }

        fn shared(&self) -> Arc<dyn CredentialProvider> {
            self.app.context().get(CREDENTIALS).unwrap()
        }

        fn space(&self) -> Arc<dyn CredentialProvider> {
            self.app.context().get(PLUGIN_CREDENTIALS).unwrap()
        }
    }

    fn third(plugin: &str) -> Caller {
        Caller {
            plugin: Some(plugin.into()),
            first_party: false,
            app: None,
            capabilities: ftai_ext::Capabilities::ALL,
        }
    }

    fn first(plugin: &str) -> Caller {
        Caller {
            plugin: Some(plugin.into()),
            first_party: true,
            app: None,
            capabilities: ftai_ext::Capabilities::ALL,
        }
    }

    fn entry(plugin: &str, reference: &str) -> CredentialAccessEntry {
        CredentialAccessEntry {
            plugin: plugin.into(),
            reference: reference.into(),
        }
    }

    fn reference(name: &str) -> CredentialRef {
        CredentialRef::new(name).unwrap()
    }

    fn api_key_record(value: &str) -> Value {
        json!({ "kind": "api-key", "key": value })
    }

    async fn modify(api: &Credentials, caller: &Caller, key: &str, record: Option<Value>) {
        let mut frames = api.modify_record(caller, key.into());
        let Some(Ok(CredentialModifyFrame::Current { lease, .. })) = frames.next().await else {
            panic!("expected the current record");
        };
        api.commit_record(caller, lease, record).await.unwrap();
        assert!(matches!(
            frames.next().await,
            Some(Ok(CredentialModifyFrame::Settled { .. }))
        ));
    }

    async fn resolved(api: &Credentials, caller: &Caller, name: &str) -> Option<(String, String)> {
        api.resolve(caller, name.into())
            .await
            .unwrap()
            .map(|found| (found.value, found.source))
    }

    async fn next_update(
        updates: &mut BoxStream<'static, anyhow::Result<CredentialUpdate>>,
    ) -> Option<CredentialUpdate> {
        tokio::time::timeout(Duration::from_millis(200), updates.next())
            .await
            .ok()
            .flatten()
            .map(Result::unwrap)
    }

    /// 记录只在自己的空间里：别的插件与 FtAi 自己同地址的记录都看不到，插件空间不在 FtAi 的那份存储里。
    #[tokio::test]
    async fn records_live_in_each_plugins_own_space() {
        let fixture = Fixture::new();
        let api = fixture.api();
        let key = "llm-pi-ai/openai-codex";
        fixture
            .shared()
            .modify_record(
                &CredentialKey::parse(key).unwrap(),
                Box::new(|_| {
                    async {
                        Ok(Some(CredentialRecord::Grant {
                            payload: json!("ftai"),
                        }))
                    }
                    .boxed()
                }),
            )
            .await
            .unwrap();
        assert_eq!(api.read_record(&third(A), key.into()).await.unwrap(), None);

        let grant = json!({ "kind": "grant", "payload": { "token": "a" } });
        modify(&api, &third(A), key, Some(grant.clone())).await;
        assert_eq!(
            api.read_record(&third(A), key.into()).await.unwrap(),
            Some(grant)
        );
        assert_eq!(api.read_record(&third(B), key.into()).await.unwrap(), None);
        assert_eq!(
            api.list_records(&third(A)).await.unwrap(),
            [CredentialRecordEntry {
                key: key.into(),
                kind: CredentialRecordKind::Grant,
            }]
        );
        assert_eq!(api.list_records(&third(B)).await.unwrap(), []);
        // FtAi 的那份存储里只有它自己的记录
        assert_eq!(fixture.shared().list_records().await.unwrap().len(), 1);
        assert!(
            !std::fs::read_to_string(fixture.home.path().join(".credentials.yaml"))
                .unwrap()
                .contains("token")
        );
        assert!(
            api.describe_record(&third(B), key.into())
                .await
                .unwrap()
                .kind
                .is_none()
        );

        api.delete_record(&third(A), key.into()).await.unwrap();
        assert_eq!(api.list_records(&third(A)).await.unwrap(), []);
    }

    /// 引用的分层：自己的空间、启动环境、别人保管的。写只写自己的空间，不被启动环境挡住。
    #[tokio::test]
    async fn references_resolve_own_space_then_environment() {
        let fixture = Fixture::new();
        let api = fixture.api();
        fixture
            .env
            .lock()
            .unwrap()
            .insert("SHARED_TOKEN".into(), "from-env".into());
        assert_eq!(
            resolved(&api, &third(A), "SHARED_TOKEN").await,
            Some(("from-env".into(), "env".into()))
        );
        api.set(&third(A), "SHARED_TOKEN".into(), "mine".into())
            .await
            .unwrap();
        assert_eq!(
            resolved(&api, &third(A), "SHARED_TOKEN").await,
            Some(("mine".into(), "plugin".into()))
        );
        // FtAi 的存储没有被写
        fixture.env.lock().unwrap().clear();
        assert_eq!(
            fixture
                .shared()
                .resolve(&reference("SHARED_TOKEN"))
                .await
                .unwrap(),
            None
        );
        api.unset(&third(A), "SHARED_TOKEN".into()).await.unwrap();
        assert_eq!(resolved(&api, &third(A), "SHARED_TOKEN").await, None);
        assert!(
            api.set(&third(A), "SHARED_TOKEN".into(), String::new())
                .await
                .is_err()
        );
        assert!(api.resolve(&third(A), "not a ref".into()).await.is_err());
    }

    /// 别人保管的引用：没允许时按没配置答并记一条请求（只记一次），允许后下一次就读得到，撤销后又读不到；没人存的不记请求。
    /// 允许落盘，重启后还在。
    #[tokio::test]
    async fn foreign_references_need_a_grant() {
        let fixture = Fixture::new();
        let api = fixture.api();
        fixture
            .shared()
            .set(&reference("PROVIDER_KEY"), "ftai")
            .await
            .unwrap();
        assert_eq!(resolved(&api, &third(A), "PROVIDER_KEY").await, None);
        let info = api
            .describe(&third(A), "PROVIDER_KEY".into())
            .await
            .unwrap();
        assert!(!info.configured && info.source.is_none());
        assert_eq!(resolved(&api, &third(A), "NOBODY_HAS_IT").await, None);
        assert_eq!(
            fixture.access.snapshot(),
            CredentialAccessSnapshot {
                grants: vec![],
                requests: vec![entry(A, "PROVIDER_KEY")],
            }
        );

        fixture.access.allow(entry(A, "PROVIDER_KEY")).unwrap();
        assert_eq!(
            resolved(&api, &third(A), "PROVIDER_KEY").await,
            Some(("ftai".into(), "file".into()))
        );
        assert_eq!(
            fixture.access.snapshot(),
            CredentialAccessSnapshot {
                grants: vec![entry(A, "PROVIDER_KEY")],
                requests: vec![],
            }
        );
        // 允许只给这个插件
        assert_eq!(resolved(&api, &third(B), "PROVIDER_KEY").await, None);

        let reloaded = CredentialAccess::new(
            fixture.app.context().clone(),
            fixture.home.path(),
            Arc::new(|_| None),
        );
        assert_eq!(reloaded.snapshot().grants, [entry(A, "PROVIDER_KEY")]);

        fixture.access.revoke(entry(A, "PROVIDER_KEY")).unwrap();
        assert_eq!(resolved(&api, &third(A), "PROVIDER_KEY").await, None);
        assert_eq!(
            fixture.access.snapshot().requests,
            [entry(A, "PROVIDER_KEY"), entry(B, "PROVIDER_KEY")]
        );
    }

    /// 一方插件读别人保管的不要允许，也不记请求；别的插件存的同名引用在 FtAi 的之后。
    #[tokio::test]
    async fn first_party_plugins_and_other_plugins_spaces() {
        let fixture = Fixture::new();
        let api = fixture.api();
        api.set(&third(B), "GITHUB_TOKEN".into(), "b".into())
            .await
            .unwrap();
        assert_eq!(
            resolved(&api, &first(FIRST_PARTY), "GITHUB_TOKEN").await,
            Some(("b".into(), "plugin".into()))
        );
        assert_eq!(resolved(&api, &third(A), "GITHUB_TOKEN").await, None);
        fixture.access.allow(entry(A, "GITHUB_TOKEN")).unwrap();
        assert_eq!(
            resolved(&api, &third(A), "GITHUB_TOKEN").await,
            Some(("b".into(), "plugin".into()))
        );
        fixture
            .shared()
            .set(&reference("GITHUB_TOKEN"), "ftai")
            .await
            .unwrap();
        assert_eq!(
            resolved(&api, &first(FIRST_PARTY), "GITHUB_TOKEN").await,
            Some(("ftai".into(), "file".into()))
        );
        assert_eq!(fixture.access.snapshot().requests, []);
        // 不归属插件的调用没有空间
        let anonymous = Caller {
            plugin: None,
            first_party: true,
            app: None,
            capabilities: ftai_ext::Capabilities::ALL,
        };
        assert!(
            api.resolve(&anonymous, "GITHUB_TOKEN".into())
                .await
                .is_err()
        );
    }

    /// 变化只给读得到的插件：自己的记录只给自己，FtAi 存储里的引用给允许过它的与一方插件，允许与撤销给那个插件。
    #[tokio::test]
    async fn updates_reach_only_plugins_that_can_read_them() {
        let fixture = Fixture::new();
        let api = fixture.api();
        fixture.access.allow(entry(B, "PROVIDER_KEY")).unwrap();
        let mut a = api.updates(&third(A));
        let mut b = api.updates(&third(B));
        let mut ftai = api.updates(&first(FIRST_PARTY));

        modify(&api, &third(A), "own/record", Some(api_key_record("x"))).await;
        assert_eq!(
            next_update(&mut a).await,
            Some(CredentialUpdate::Record {
                key: "own/record".into()
            })
        );
        fixture
            .shared()
            .set(&reference("PROVIDER_KEY"), "ftai")
            .await
            .unwrap();
        let provider_key = Some(CredentialUpdate::Reference {
            reference: "PROVIDER_KEY".into(),
        });
        assert_eq!(next_update(&mut b).await, provider_key);
        assert_eq!(next_update(&mut ftai).await, provider_key);
        // A 既没有允许，也不是一方插件；B 与一方插件收不到 A 的记录
        assert_eq!(next_update(&mut a).await, None);

        api.set(&third(A), "A_TOKEN".into(), "a".into())
            .await
            .unwrap();
        let a_token = Some(CredentialUpdate::Reference {
            reference: "A_TOKEN".into(),
        });
        assert_eq!(next_update(&mut a).await, a_token);
        assert_eq!(next_update(&mut ftai).await, a_token);
        assert_eq!(next_update(&mut b).await, None);

        fixture.access.allow(entry(A, "PROVIDER_KEY")).unwrap();
        assert_eq!(next_update(&mut a).await, provider_key);
        assert_eq!(next_update(&mut b).await, None);
    }

    /// `modifyRecord`：插件撤下流时什么也不写；别的插件交不了它的结论；交回非法的记录时这次改动失败。
    #[tokio::test]
    async fn record_changes_are_decided_by_the_plugin_that_started_them() {
        let fixture = Fixture::new();
        let api = fixture.api();
        let mut frames = api.modify_record(&third(A), "own/record".into());
        let Some(Ok(CredentialModifyFrame::Current { lease, record })) = frames.next().await else {
            panic!("expected the current record");
        };
        assert_eq!(record, None);
        let stolen = api
            .commit_record(&third(B), lease.clone(), Some(api_key_record("b")))
            .await
            .unwrap_err();
        assert!(stolen.to_string().contains("lease-expired"), "{stolen:#}");
        drop(frames);
        assert!(
            api.commit_record(&third(A), lease, Some(api_key_record("a")))
                .await
                .is_err()
        );
        assert_eq!(
            api.read_record(&third(A), "own/record".into())
                .await
                .unwrap(),
            None
        );

        let mut frames = api.modify_record(&third(A), "own/record".into());
        let Some(Ok(CredentialModifyFrame::Current { lease, .. })) = frames.next().await else {
            panic!("expected the current record");
        };
        assert!(
            api.commit_record(&third(A), lease, Some(json!({ "kind": "nope" })))
                .await
                .is_err()
        );
        assert!(matches!(frames.next().await, Some(Err(_))));
        assert_eq!(
            api.read_record(&third(A), "own/record".into())
                .await
                .unwrap(),
            None
        );
    }

    /// 换插件进程失败时，卸载仍清掉凭据空间与允许，并把失败交回。
    #[tokio::test]
    async fn uninstall_cleans_up_even_when_reload_fails() {
        let fixture = Fixture::new();
        let api = fixture.api();
        api.set(&third(A), "A_TOKEN".into(), "a".into())
            .await
            .unwrap();
        fixture.access.allow(entry(A, "PROVIDER_KEY")).unwrap();
        let result: Result<(), &str> = fixture.access.forget_after(A, Err("reload failed")).await;
        assert_eq!(result, Err("reload failed"));
        assert!(fixture.space().list_records().await.unwrap().is_empty());
        assert!(fixture.access.snapshot().grants.is_empty());
    }

    /// 广播落后丢了通知时记一条 warn（只含条数，不含凭据），之后的通知照常收。
    #[tokio::test]
    async fn lagged_notices_are_logged() {
        use std::sync::atomic::{AtomicBool, Ordering};

        /// 只记有没有出现过 warn 事件
        struct WarnSeen(Arc<AtomicBool>);
        impl tracing::Subscriber for WarnSeen {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                if *event.metadata().level() == tracing::Level::WARN {
                    self.0.store(true, Ordering::SeqCst);
                }
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }

        let warned = Arc::new(AtomicBool::new(false));
        let _guard = tracing::subscriber::set_default(WarnSeen(warned.clone()));
        let fixture = Fixture::new();
        let api = fixture.api();
        let mut a = api.updates(&third(A));
        for _ in 0..200 {
            fixture.access.notify(
                Audience::Owner(A.into()),
                CredentialUpdate::Reference {
                    reference: "X".into(),
                },
            );
        }
        assert!(next_update(&mut a).await.is_some());
        assert!(warned.load(Ordering::SeqCst));
    }

    /// 卸载清掉这个插件的空间、允许与请求，别的插件的不动。
    #[tokio::test]
    async fn forgetting_a_plugin_clears_its_space_and_grants() {
        let fixture = Fixture::new();
        let api = fixture.api();
        fixture
            .shared()
            .set(&reference("PROVIDER_KEY"), "ftai")
            .await
            .unwrap();
        api.set(&third(A), "A_TOKEN".into(), "a".into())
            .await
            .unwrap();
        modify(&api, &third(A), "own/record", Some(api_key_record("x"))).await;
        api.set(&third(B), "B_TOKEN".into(), "b".into())
            .await
            .unwrap();
        fixture.access.allow(entry(A, "PROVIDER_KEY")).unwrap();
        fixture.access.allow(entry(B, "PROVIDER_KEY")).unwrap();
        resolved(&api, &third(A), "B_TOKEN").await;

        fixture.access.forget(A).await;
        assert_eq!(fixture.space().list_records().await.unwrap().len(), 1);
        assert_eq!(
            resolved(&api, &third(B), "B_TOKEN").await,
            Some(("b".into(), "plugin".into()))
        );
        assert_eq!(
            fixture.access.snapshot(),
            CredentialAccessSnapshot {
                grants: vec![entry(B, "PROVIDER_KEY")],
                requests: vec![],
            }
        );
        let saved: Value = serde_json::from_str(
            &std::fs::read_to_string(fixture.home.path().join(GRANTS_FILENAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(
            saved,
            json!({ "version": 1, "grants": { B: ["PROVIDER_KEY"] } })
        );
    }

    /// 插件空间的地址可以解回插件写的地址，作用域段定长。
    #[test]
    fn space_addresses_round_trip() {
        let scope = space_scope("@scope/a-very-long-plugin-name");
        assert_eq!(scope.len(), 33);
        let key = CredentialKey::parse("llm-pi-ai/openai-codex").unwrap();
        assert!(matches!(
            item_of(&record_key(&scope, &key)),
            Some(Item::Record(decoded)) if decoded == "llm-pi-ai/openai-codex"
        ));
        assert!(matches!(
            item_of(&reference_key(&scope, &reference("OPENAI_API_KEY"))),
            Some(Item::Reference(decoded)) if decoded == "OPENAI_API_KEY"
        ));
        assert_ne!(space_scope("a"), space_scope("b"));
    }
}
