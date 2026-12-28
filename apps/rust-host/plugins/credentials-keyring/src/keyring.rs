//! 打包版的凭据提供方（插件 `credentials-keyring`），条目地址逐项照 0.12 的 TS 插件 `@ftai/plugin-credentials-keyring`，
//! 0.12 与本宿主读写同一批条目，装回 0.12 照常可用：
//!
//! - 引用存为条目 `<service>` / `ref:<名字>`。`legacyRefs` 把某个引用直接映射到更早版本写下的条目（如企业 SSO 的
//!   刷新令牌），新旧版本读写同一条。
//! - 记录存为条目 `<service>` / `record:<scope>/<id>`，值是记录的 JSON。钥匙串没有可移植的枚举接口，记录的键与类型另存
//!   一份不含机密的索引（`$FTAI_HOST_HOME/credentials-index.json`），`list_records` 只读索引。`legacyRecordScopes` 把一个作用域
//!   映射到旧版本逐条写下的条目（如数据源凭据）：记录 id 是旧条目名的十六进制编码（`x<hex>`），条目里只存 payload。
//! - 默认 service 是 `ftai-harness:<FTAI_HOST_HOME 规范路径的 sha256 前 16 位>`：钥匙串是全机共享的，按数据目录区分，
//!   开发版与正式版的条目互不覆盖。
//! - TS 插件的凭据空间（[`PLUGIN_CREDENTIALS`]）是另一个 service（FtAi 的 service 加 [`PLUGIN_SPACE_SUFFIX`]）与另一份索引
//!   （`plugin-credentials-index.json`），只存记录；0.12 不读这个 service。
//!
//! 以上是 Windows 的存法：宿主自己读写凭据管理器。macOS 的条目只信任创建它的应用，0.17 起改存在桌面端主进程加密的文件里（宿主可执行
//! 文件提供的 [`HostKeyring`] 经主进程代办），两份空间的 service 就叫 `shared` 与 `plugins`，不再有单独映射；上面那些位置只用来把
//! 旧条目搬过来（[`crate::migrate`]，由宿主提供 [`LEGACY_KEYRING`] 时）。
//!
//! 存放处整个用不了时改用临时的凭据，见 [`crate::store`]。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_atomic_write::{Loaded, Rejected, WriteOptions, load, with_file_lock, write_file_atomic};
use ftai_framework::{Context, PluginSpec};
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::migrate::{LegacyLayout, Migration, PLUGIN_SPACE, SHARED_SPACE};
use crate::store::{CREDENTIAL_STORE, CredentialStore, Irreplaceable, Protected};
use crate::{
    CREDENTIALS, CredentialInfo, CredentialKey, CredentialProvider, CredentialRecord,
    CredentialRecordEntry, CredentialRef, Environment, HOST_KEYRING, LEGACY_KEYRING, Mutate,
    PLUGIN_CREDENTIALS, RecordKind, ResolvedCredential, Space, inherited, no_environment,
    notify_record, notify_reference, process_environment, remote,
};

const SERVICE_PREFIX: &str = "ftai-harness";
const INDEX_FILENAME: &str = "credentials-index.json";
const INDEX_VERSION: u64 = 1;

/// TS 插件凭据空间的 service 后缀（接在 FtAi 的 service 后面）与索引文件名。
pub const PLUGIN_SPACE_SUFFIX: &str = ":plugins";
const PLUGIN_SPACE_INDEX_FILENAME: &str = "plugin-credentials-index.json";

/// 记录写入在跨进程锁内执行调用方的变更函数，而刷新令牌这类变更本身含一次网络往返，等锁上限按一次提供方请求的耗时取（同 0.12）。
const INDEX_LOCK_WAIT: Duration = Duration::from_secs(30);

/// 一个钥匙串条目的地址。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyringEntry {
    pub service: String,
    pub account: String,
}

impl KeyringEntry {
    pub(crate) fn record(service: &str, key: &CredentialKey) -> KeyringEntry {
        KeyringEntry {
            service: service.to_owned(),
            account: format!("record:{key}"),
        }
    }

    /// 在新的存放处里的键：`<空间>/<ref|record>:<名字>`。
    pub fn key(&self) -> String {
        format!("{}/{}", self.service, self.account)
    }
}

/// 宿主提供的存放处。条目不存在时 `get` 返回 None；读不出时报错，不当作没有；整个用不了时报 [`crate::store::StoreUnusable`]。
pub trait HostKeyring: Send + Sync {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>>;
    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>>;
    /// 返回是否真的删掉了一个条目。
    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>>;

    /// 核对能不能用，启动时与用户要求重试时调用。默认读一个不存在的条目。
    fn open(&self) -> BoxFuture<'static, anyhow::Result<()>> {
        let probe = self.get(KeyringEntry {
            service: format!("{SERVICE_PREFIX}:probe"),
            account: "probe".to_owned(),
        });
        Box::pin(async move { probe.await.map(|_| ()) })
    }

    /// 一次写几条，要么都写下要么都没写。默认逐条写。
    fn set_many(
        &self,
        entries: Vec<(KeyringEntry, String)>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let writes: Vec<_> = entries
            .into_iter()
            .map(|(entry, value)| self.set(entry, value))
            .collect();
        Box::pin(async move {
            for write in writes {
                write.await?;
            }
            Ok(())
        })
    }

    /// 不要解不开的那份，从空的开始。只有会解不开的存放处才有。
    fn start_over(&self) -> BoxFuture<'static, anyhow::Result<()>> {
        Box::pin(async { anyhow::bail!("this credential store cannot start over") })
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyRecordScope {
    pub service: String,
}

/// 插件配置。除 `home` 外与 TS 插件的配置同名同义；`home` 是宿主数据目录（FTAI_HOST_HOME），由宿主组合时给出（TS 版读环境变量）。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub home: PathBuf,
    /// 新建条目用的 service；默认按 FTAI_HOST_HOME 区分。
    #[serde(default)]
    pub service: Option<String>,
    /// 直接映射到既有条目的引用：引用名 → 条目地址。
    #[serde(default)]
    pub legacy_refs: BTreeMap<String, KeyringEntry>,
    /// 按作用域映射到旧版本逐条写下的条目。
    #[serde(default)]
    pub legacy_record_scopes: BTreeMap<String, LegacyRecordScope>,
    /// 记录索引文件；默认 `$FTAI_HOST_HOME/credentials-index.json`。
    #[serde(default)]
    pub index_path: Option<PathBuf>,
    /// 丢了就无法再生成的几条（[`Irreplaceable`]）。
    #[serde(default)]
    pub irreplaceable: Vec<Irreplaceable>,
    /// 插件自己生成、别处的数据靠它的其余几条（[`Protected`]），写条目名。
    #[serde(default)]
    pub protected: Vec<String>,
    /// `home` 是默认的数据目录：上面单独映射的旧条目同机的数据目录共用，搬完之后只有它可以清掉。
    #[serde(default)]
    pub owns_shared_entries: bool,
}

/// 插件：等宿主提供 [`HOST_KEYRING`] 后提供 [`CREDENTIALS`]、[`PLUGIN_CREDENTIALS`] 与 [`CREDENTIAL_STORE`]。宿主另外提供了
/// [`LEGACY_KEYRING`] 时，条目换到新的位置，旧的搬过来。
pub fn plugin() -> PluginSpec {
    PluginSpec::new(
        "credentials-keyring",
        |ctx: Context, mut config: Config| async move {
            let backend = ctx
                .get(HOST_KEYRING)
                .ok_or_else(|| anyhow::anyhow!("hostKeyring is not provided"))?;
            let own = match config.service.take() {
                Some(service) => service,
                None => default_service(&config.home)?,
            };
            let index = config
                .index_path
                .clone()
                .unwrap_or_else(|| config.home.join(INDEX_FILENAME));
            let plugin_index = config.home.join(PLUGIN_SPACE_INDEX_FILENAME);
            let (migration, service, plugin_service) = match ctx.get(LEGACY_KEYRING) {
                None => {
                    let plugins = format!("{own}{PLUGIN_SPACE_SUFFIX}");
                    (None, own, plugins)
                }
                Some(legacy) => {
                    let layout = LegacyLayout {
                        service: own,
                        refs: std::mem::take(&mut config.legacy_refs)
                            .into_iter()
                            .collect(),
                        record_scopes: std::mem::take(&mut config.legacy_record_scopes)
                            .into_iter()
                            .map(|(scope, mapped)| (scope, mapped.service))
                            .collect(),
                        owns_shared: config.owns_shared_entries,
                        indexes: [index, plugin_index],
                    };
                    let migration = Migration::new(&config.home, legacy, layout);
                    (
                        Some(migration),
                        SHARED_SPACE.to_owned(),
                        PLUGIN_SPACE.to_owned(),
                    )
                }
            };
            let store = CredentialStore::new(
                ctx.clone(),
                backend,
                migration,
                &service,
                Protected {
                    irreplaceable: std::mem::take(&mut config.irreplaceable),
                    accounts: std::mem::take(&mut config.protected),
                },
            );
            let plugins = Arc::new(KeyringProvider::plugin_space(
                ctx.clone(),
                store.clone(),
                &config.home,
                plugin_service,
            ));
            config.service = Some(service);
            let shared = Arc::new(KeyringProvider::new(
                ctx.clone(),
                store.clone(),
                config,
                process_environment(),
            )?);
            // 核对与搬迁在后台做，读写等它做完；系统可能要请用户解锁，不挡宿主就绪
            let starting = store.clone();
            ctx.spawn(async move { starting.start().await });
            remote::register(
                &ctx,
                Some((store.clone(), [shared.clone(), plugins.clone()])),
            )?;
            ctx.provide(CREDENTIAL_STORE, store)?;
            ctx.provide(CREDENTIALS, shared as Arc<dyn CredentialProvider>)?;
            ctx.provide(PLUGIN_CREDENTIALS, plugins as Arc<dyn CredentialProvider>)
        },
    )
    .inject(&[HOST_KEYRING.name()])
}

/// 索引文件的内容：只有记录的键与类型，没有任何机密。
#[derive(Debug, Serialize, Deserialize)]
struct RecordIndex {
    version: u64,
    records: BTreeMap<String, RecordKind>,
}

impl RecordIndex {
    fn empty() -> RecordIndex {
        RecordIndex {
            version: INDEX_VERSION,
            records: BTreeMap::new(),
        }
    }
}

pub struct KeyringProvider {
    ctx: Context,
    store: Arc<CredentialStore>,
    service: String,
    legacy_refs: HashMap<String, KeyringEntry>,
    legacy_record_scopes: HashMap<String, String>,
    index_path: PathBuf,
    environment: Environment,
    space: Space,
    /// 进程内的记录写入串行化；跨进程互斥由索引文件锁负责。
    operations: tokio::sync::Mutex<()>,
}

impl KeyringProvider {
    /// 配置不合法（映射的键不是引用名、地址为空）时启动即失败。
    pub fn new(
        ctx: Context,
        store: Arc<CredentialStore>,
        config: Config,
        environment: Environment,
    ) -> anyhow::Result<KeyringProvider> {
        let service = match config.service {
            Some(service) => service,
            None => default_service(&config.home)?,
        };
        let mut legacy_refs = HashMap::new();
        for (name, entry) in config.legacy_refs {
            // 映射的键同时是引用名，必须满足引用文法，否则永远解析不到
            CredentialRef::new(name.clone())?;
            if entry.service.is_empty() || entry.account.is_empty() {
                anyhow::bail!(
                    "credentials-keyring: legacy ref \"{name}\" needs a non-empty service and account"
                );
            }
            legacy_refs.insert(name, entry);
        }
        let mut legacy_record_scopes = HashMap::new();
        for (scope, LegacyRecordScope { service }) in config.legacy_record_scopes {
            if service.is_empty() {
                anyhow::bail!(
                    "credentials-keyring: legacy record scope \"{scope}\" needs a non-empty service"
                );
            }
            legacy_record_scopes.insert(scope, service);
        }
        let index_path = config
            .index_path
            .unwrap_or_else(|| config.home.join(INDEX_FILENAME));
        Ok(KeyringProvider {
            ctx,
            store,
            service,
            legacy_refs,
            legacy_record_scopes,
            index_path,
            environment,
            space: Space::Shared,
            operations: tokio::sync::Mutex::new(()),
        })
    }

    /// TS 插件的凭据空间：索引在 `home` 下的 `plugin-credentials-index.json`，没有旧版本的映射；写入后发
    /// [`crate::PluginSpaceUpdated`]。
    pub fn plugin_space(
        ctx: Context,
        store: Arc<CredentialStore>,
        home: &Path,
        service: String,
    ) -> KeyringProvider {
        KeyringProvider {
            ctx,
            store,
            service,
            legacy_refs: HashMap::new(),
            legacy_record_scopes: HashMap::new(),
            index_path: home.join(PLUGIN_SPACE_INDEX_FILENAME),
            environment: no_environment(),
            space: Space::Plugins,
            operations: tokio::sync::Mutex::new(()),
        }
    }

    fn ref_address(&self, reference: &CredentialRef) -> KeyringEntry {
        self.legacy_refs
            .get(reference.as_str())
            .cloned()
            .unwrap_or_else(|| KeyringEntry {
                service: self.service.clone(),
                account: format!("ref:{reference}"),
            })
    }

    fn record_address(&self, key: &CredentialKey) -> KeyringEntry {
        KeyringEntry::record(&self.service, key)
    }

    /// 映射到旧版本条目的记录地址；作用域没有映射、或 id 不是 `x<十六进制>` 时为 None（按新条目存）。
    fn legacy_record_address(&self, key: &CredentialKey) -> Option<KeyringEntry> {
        let service = self.legacy_record_scopes.get(key.scope())?;
        Some(KeyringEntry {
            service: service.clone(),
            account: decode_legacy_account(key.id())?,
        })
    }

    /// 读条目；不存在或为空时为 None（凭据服务的约定：空值等同于不存在）。
    async fn read_entry(&self, entry: KeyringEntry) -> anyhow::Result<Option<String>> {
        Ok(self
            .store
            .get(entry)
            .await?
            .filter(|value| !value.is_empty()))
    }

    /// 拒绝会被启动环境遮蔽的写入。
    fn assert_unshadowed(&self, reference: &CredentialRef, verb: &str) -> anyhow::Result<()> {
        if inherited(&self.environment, reference).is_some() {
            anyhow::bail!(
                "credentials-keyring: \"{reference}\" is supplied read-only by the launching environment, so {verb} would be shadowed"
            );
        }
        Ok(())
    }

    /// 读索引。索引坏了时留底并从空的开始：条目还在钥匙串里，按键照样读得到，只是列不出来，下次写入时补回；读不了或由更新的版本写下时报错。
    fn read_index(&self) -> anyhow::Result<RecordIndex> {
        Ok(load(&self.index_path, parse_index)
            .for_update()?
            .unwrap_or_else(RecordIndex::empty))
    }

    /// 读—改—写索引；调用方已持有索引文件锁。`edit` 返回 false 表示没有变化，不落盘。
    async fn update_index(
        &self,
        edit: impl FnOnce(&mut RecordIndex) -> bool,
    ) -> anyhow::Result<bool> {
        let mut index = self.read_index()?;
        if !edit(&mut index) {
            return Ok(false);
        }
        let text = format!("{}\n", serde_json::to_string_pretty(&index)?);
        write_file_atomic(
            &self.index_path,
            text.as_bytes(),
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )?;
        Ok(true)
    }

    /// 存放处从空的开始之后，把已经没有的记录从索引里去掉。
    pub(crate) async fn prune_index(&self) -> anyhow::Result<()> {
        self.exclusive(async move || {
            let mut kept = BTreeSet::new();
            for key in self.read_index()?.records.into_keys() {
                let entry = self.record_address(&CredentialKey::parse(&key)?);
                if self.read_entry(entry).await?.is_some() {
                    kept.insert(key);
                }
            }
            self.update_index(|index| {
                let before = index.records.len();
                index.records.retain(|key, _| kept.contains(key));
                index.records.len() != before
            })
            .await?;
            Ok(())
        })
        .await
    }

    /// 进程内排队，再持索引文件锁执行，跨进程同样互斥。
    async fn exclusive<T, F, Fut>(&self, operation: F) -> anyhow::Result<T>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<T>>,
    {
        let _queued = self.operations.lock().await;
        if let Some(parent) = self.index_path.parent() {
            create_private_dir(parent)?;
        }
        with_file_lock(&self.index_path, INDEX_LOCK_WAIT, operation).await
    }
}

impl CredentialProvider for KeyringProvider {
    fn resolve<'a>(
        &'a self,
        reference: &'a CredentialRef,
    ) -> BoxFuture<'a, anyhow::Result<Option<ResolvedCredential>>> {
        Box::pin(async move {
            if let Some(value) = inherited(&self.environment, reference) {
                return Ok(Some(ResolvedCredential {
                    value,
                    source: "env".into(),
                }));
            }
            Ok(self
                .read_entry(self.ref_address(reference))
                .await?
                .map(|value| ResolvedCredential {
                    value,
                    source: "keyring".into(),
                }))
        })
    }

    fn describe<'a>(
        &'a self,
        reference: &'a CredentialRef,
    ) -> BoxFuture<'a, anyhow::Result<CredentialInfo>> {
        Box::pin(async move {
            if inherited(&self.environment, reference).is_some() {
                return Ok(CredentialInfo {
                    configured: true,
                    source: Some("env".into()),
                    writable: false,
                });
            }
            Ok(match self.read_entry(self.ref_address(reference)).await? {
                Some(_) => CredentialInfo {
                    configured: true,
                    source: Some("keyring".into()),
                    writable: true,
                },
                None => CredentialInfo {
                    configured: false,
                    source: None,
                    writable: true,
                },
            })
        })
    }

    fn set<'a>(
        &'a self,
        reference: &'a CredentialRef,
        value: &'a str,
    ) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            if value.is_empty() {
                anyhow::bail!(
                    "credentials-keyring: an empty value cannot be stored for \"{reference}\"; use unset"
                );
            }
            self.assert_unshadowed(reference, "set")?;
            self.store
                .set(self.ref_address(reference), value.to_owned())
                .await?;
            notify_reference(&self.ctx, self.space, reference).await;
            Ok(())
        })
    }

    fn unset<'a>(&'a self, reference: &'a CredentialRef) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            self.assert_unshadowed(reference, "unset")?;
            if self.store.delete(self.ref_address(reference)).await? {
                notify_reference(&self.ctx, self.space, reference).await;
            }
            Ok(())
        })
    }

    fn read_record<'a>(
        &'a self,
        key: &'a CredentialKey,
    ) -> BoxFuture<'a, anyhow::Result<Option<CredentialRecord>>> {
        Box::pin(async move {
            let legacy = self.legacy_record_address(key);
            let is_legacy = legacy.is_some();
            let Some(text) = self
                .read_entry(legacy.unwrap_or_else(|| self.record_address(key)))
                .await?
            else {
                return Ok(None);
            };
            Ok(Some(if is_legacy {
                CredentialRecord::Grant {
                    payload: parse_legacy_payload(key, &text)?,
                }
            } else {
                parse_record(key, &text)?
            }))
        })
    }

    fn list_records(&self) -> BoxFuture<'_, anyhow::Result<Vec<CredentialRecordEntry>>> {
        Box::pin(async move {
            let index = self.read_index()?;
            index
                .records
                .into_iter()
                .map(|(key, kind)| {
                    Ok(CredentialRecordEntry {
                        key: CredentialKey::parse(&key)?,
                        kind,
                    })
                })
                .collect()
        })
    }

    fn modify_record<'a>(
        &'a self,
        key: &'a CredentialKey,
        mutate: Mutate,
    ) -> BoxFuture<'a, anyhow::Result<Option<CredentialRecord>>> {
        Box::pin(async move {
            let (record, written) = self
                .exclusive(async move || {
                    // 索引不能改写时先停下：等写完钥匙串再发现，就留下一条列不出来的条目，还报了失败
                    self.read_index()?;
                    // 在锁内重新读：另一个进程可能刚轮换过这条记录，变更函数必须基于最新值做决定
                    let current = self.read_record(key).await?;
                    let Some(next) = mutate(current.clone()).await? else {
                        return Ok((current, false));
                    };
                    let legacy = self.legacy_record_address(key);
                    // 先确认能完整往返 JSON 再写，写进去的东西下次一定读得回来
                    let text = match (&legacy, &next) {
                        (Some(_), CredentialRecord::Grant { payload }) => {
                            let text = serde_json::to_string(payload)?;
                            parse_legacy_payload(key, &text)?;
                            text
                        }
                        (Some(_), CredentialRecord::ApiKey { .. }) => anyhow::bail!(
                            "credentials-keyring: record \"{key}\" maps to a legacy entry that only holds grant payloads"
                        ),
                        (None, _) => {
                            let text = serde_json::to_string(&next)?;
                            parse_record(key, &text)?;
                            text
                        }
                    };
                    self.store
                        .set(legacy.unwrap_or_else(|| self.record_address(key)), text)
                        .await?;
                    let kind = next.kind();
                    self.update_index(|index| {
                        index.records.insert(key.to_string(), kind);
                        true
                    })
                    .await?;
                    Ok((Some(next), true))
                })
                .await?;
            if written {
                notify_record(&self.ctx, self.space, key).await;
            }
            Ok(record)
        })
    }

    fn delete_record<'a>(&'a self, key: &'a CredentialKey) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let changed = self
                .exclusive(async move || {
                    let deleted = self
                        .store
                        .delete(
                            self.legacy_record_address(key)
                                .unwrap_or_else(|| self.record_address(key)),
                        )
                        .await?;
                    // 条目已不存在时也清理索引：先前的写入可能在两步之间中断，留下一条悬空索引
                    let indexed = self
                        .update_index(|index| index.records.remove(key.as_str()).is_some())
                        .await?;
                    Ok(deleted || indexed)
                })
                .await?;
            if changed {
                notify_record(&self.ctx, self.space, key).await;
            }
            Ok(())
        })
    }
}

/// 默认 service：`ftai-harness:<规范路径的 sha256 前 16 位十六进制>`，规范路径与 0.12 的 `resolveDshHome` 一致。
pub fn default_service(home: &Path) -> anyhow::Result<String> {
    let home = resolve_like_node(home)?;
    let digest = Sha256::digest(home.to_string_lossy().as_bytes());
    let hex: String = digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(format!("{SERVICE_PREFIX}:{hex}"))
}

/// 同 Node 的 `path.resolve(expandHomePath(path))`：展开开头的 `~`，相对路径接到当前目录上，按字面消去 `.` 与 `..`、
/// 去掉末尾的分隔符；不解析符号链接。service 名是它的哈希，差一个字符就读不到 0.12 写下的条目。
fn resolve_like_node(path: &Path) -> anyhow::Result<PathBuf> {
    let text = path.to_string_lossy();
    let expanded = if text == "~" {
        home_dir()?
    } else if let Some(rest) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
        home_dir()?.join(rest)
    } else {
        path.to_path_buf()
    };
    let absolute = if expanded.is_absolute() {
        expanded
    } else {
        std::env::current_dir()?.join(expanded)
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

fn home_dir() -> anyhow::Result<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))
}

#[cfg(unix)]
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

#[cfg(not(unix))]
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)
}

/// 一份记录索引里的键；读不出时当作没有，条目另从钥匙串列得出来。
pub(crate) fn indexed_records(path: &Path) -> Vec<String> {
    match load(path, parse_index) {
        Loaded::Ok(index) => index.records.into_keys().collect(),
        _ => Vec::new(),
    }
}

/// 旧版本的条目名编码成记录 id。
pub(crate) fn encode_legacy_account(account: &str) -> String {
    let hex: String = account.bytes().map(|byte| format!("{byte:02x}")).collect();
    format!("x{hex}")
}

/// 记录 id `x<十六进制>` 解码成旧版本的条目名；不是这个形式时为 None。
pub fn decode_legacy_account(id: &str) -> Option<String> {
    let hex = id.strip_prefix('x')?;
    if hex.is_empty()
        || hex.len() % 2 != 0
        || !hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).expect("validated hex"))
        .collect();
    // 同 Node 的 Buffer.toString('utf8')：不合法的字节换成替换字符
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// 解析索引；内容不合法时报错而不是当作空索引，免得下一次写入把已有记录从索引里抹掉。
fn parse_index(bytes: &[u8]) -> Result<RecordIndex, Rejected> {
    let corrupt = |why: &str| Rejected::Corrupt(why.to_owned());
    let value: Value =
        serde_json::from_slice(bytes).map_err(|error| Rejected::Corrupt(error.to_string()))?;
    match value.get("version").and_then(Value::as_u64) {
        Some(INDEX_VERSION) => {}
        Some(version) if version > INDEX_VERSION => return Err(Rejected::Newer(version)),
        _ => return Err(corrupt("no known version")),
    }
    let records = value
        .get("records")
        .and_then(Value::as_object)
        .ok_or_else(|| corrupt("no records"))?;
    let mut index = RecordIndex::empty();
    for (key, kind) in records {
        CredentialKey::parse(key).map_err(|_| corrupt("a malformed record key"))?;
        let kind: RecordKind = serde_json::from_value(kind.clone())
            .map_err(|_| corrupt("a record of unknown kind"))?;
        index.records.insert(key.clone(), kind);
    }
    Ok(index)
}

/// 解析钥匙串里的记录值；损坏时报错，不当作没有。
fn parse_record(key: &CredentialKey, text: &str) -> anyhow::Result<CredentialRecord> {
    serde_json::from_str(text).map_err(|_| {
        anyhow::anyhow!("credentials-keyring: record \"{key}\" holds an unreadable value")
    })
}

/// 旧版本条目里的值就是 payload（JSON 对象）；损坏时报错，不当作没有。
fn parse_legacy_payload(key: &CredentialKey, text: &str) -> anyhow::Result<Value> {
    match serde_json::from_str::<Value>(text) {
        Ok(value @ Value::Object(_)) => Ok(value),
        _ => {
            anyhow::bail!("credentials-keyring: record \"{key}\" holds an unreadable legacy value")
        }
    }
}
