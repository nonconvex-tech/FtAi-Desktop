//! 凭据服务 `credentials`：插件与配置里只写凭据的引用（环境变量名）或记录的地址，值由提供方保管。
//! 接口与 0.12 的 `CredentialProvider` 一致，提供方有两个，对应组合包原来的两行：
//!
//! - `credentials-keyring`（[`keyring`]）：打包版。经宿主可执行文件提供的服务 [`HOST_KEYRING`] 读写：macOS 上由桌面端主进程加密成
//!   数据目录下的一个文件，旧版本写在钥匙串里的条目搬过来（[`migrate`]）；Windows 上宿主自己读写凭据管理器，条目地址照 0.12
//!   （docs/architecture.md「凭据」）。存放处用不了时改用只在内存里的（[`store`]）。
//! - `credentials-file`（[`file`]）：开发版与走查（`FTAI_DEV_FILE_CREDENTIALS=1`）。值在 `$FTAI_HOST_HOME/.credentials.yaml`，
//!   格式与 0.12 的 credentials-local 相同，写入与 0.12 宿主经同一把文件锁互斥。
//!
//! 两者共同的规则：启动环境里的同名变量只读且优先；空值等同于不存在；读取不缓存，每次直达存储
//! （旧版本或另一个宿主可能刚轮换过共用的条目）；写入成功后发 `credentials/*-updated` 事件。
//!
//! 每个提供方另外提供一份同一种后端的插件空间（[`PLUGIN_CREDENTIALS`]），给 TS 插件的 `ctx.credentials` 存插件自己的条目
//! （crates/plugin-host 的 credentials.rs）。

pub mod file;
pub mod keyring;
pub mod migrate;
mod remote;
pub mod store;
mod types;

use std::sync::Arc;

use ftai_framework::{Context, Event, ServiceKey};
use futures::future::BoxFuture;

pub use types::{
    CredentialInfo, CredentialKey, CredentialRecord, CredentialRecordEntry, CredentialRecordInfo,
    CredentialRef, RecordKind, ResolvedCredential,
};

/// 凭据服务。名字沿用 0.12 的 `ctx.credentials`。
pub const CREDENTIALS: ServiceKey<dyn CredentialProvider> = ServiceKey::new("credentials");

/// 凭据的存放处。由宿主可执行文件提供；测试里换成内存替身。
pub const HOST_KEYRING: ServiceKey<dyn keyring::HostKeyring> = ServiceKey::new("hostKeyring");

/// 旧版本写在 macOS 钥匙串里的条目。由宿主可执行文件提供，其他平台上没有。
pub const LEGACY_KEYRING: ServiceKey<dyn migrate::LegacyKeyring> = ServiceKey::new("legacyKeyring");

/// TS 插件凭据空间所在的存储：与 [`CREDENTIALS`] 同一种后端，另一份存储（开发版是另一个文件，打包版是钥匙串里另一个
/// service 与另一份索引）。FtAi 自己与 0.12 只读写 [`CREDENTIALS`] 那一份，插件的条目放在这里就永远碰不到它们，装回 0.12 也
/// 不会把插件的条目当成没有主人的记录列出来。只存记录，地址由 plugin-host 按插件编码；写入后发 [`PluginSpaceUpdated`]。
pub const PLUGIN_CREDENTIALS: ServiceKey<dyn CredentialProvider> =
    ServiceKey::new("pluginCredentials");

/// 一个提供方实例管的是哪一份存储：决定写入提交之后发哪个事件。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Space {
    /// FtAi 自己的（与 0.12 共用）：发 `credentials/*-updated`。
    Shared,
    /// TS 插件的（[`PLUGIN_CREDENTIALS`]）：地址是编码过的，不能当 `credentials/*-updated` 发，只发 [`PluginSpaceUpdated`]。
    Plugins,
}

/// 插件空间里的一条记录有了变化（写入或删除）。地址是 plugin-host 编码过的，只在 Rust 插件之间，由它翻译后按插件发给 TS 插件。
pub struct PluginSpaceUpdated;

impl Event for PluginSpaceUpdated {
    const NAME: &'static str = "credentials/plugin-space-updated";
    type Input = CredentialKey;
    type Output = ();
}

/// 引用的值有了变化（本宿主的 set、unset）。
pub struct ReferenceUpdated;

impl Event for ReferenceUpdated {
    const NAME: &'static str = "credentials/reference-updated";
    type Input = CredentialRef;
    type Output = ();
}

/// 记录有了变化（本宿主的 modifyRecord 写入、deleteRecord 删除）。
pub struct RecordUpdated;

impl Event for RecordUpdated {
    const NAME: &'static str = "credentials/record-updated";
    type Input = CredentialKey;
    type Output = ();
}

/// [`CredentialProvider::modify_record`] 的变更函数：拿到锁内读到的最新记录，返回替换它的记录，None 表示不改。
pub type Mutate = Box<
    dyn FnOnce(
            Option<CredentialRecord>,
        ) -> BoxFuture<'static, anyhow::Result<Option<CredentialRecord>>>
        + Send,
>;

/// 启动环境：按名字取进程环境变量。测试里换成固定的表。
pub type Environment = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// 读宿主进程的环境变量。
pub fn process_environment() -> Environment {
    Arc::new(|name| std::env::var(name).ok())
}

/// 空的启动环境：插件空间只存记录，没有启动环境这一层（插件的启动环境由 plugin-host 自己查）。
fn no_environment() -> Environment {
    Arc::new(|_| None)
}

pub trait CredentialProvider: Send + Sync {
    /// 解析一个引用；没有配置时为 None。每次操作现解析，不跨操作缓存。
    fn resolve<'a>(
        &'a self,
        reference: &'a CredentialRef,
    ) -> BoxFuture<'a, anyhow::Result<Option<ResolvedCredential>>>;

    /// 描述一个引用（来源与可写性），不含值。
    fn describe<'a>(
        &'a self,
        reference: &'a CredentialRef,
    ) -> BoxFuture<'a, anyhow::Result<CredentialInfo>>;

    /// 存一个非空值。被启动环境遮蔽时拒绝：写入会「成功」，解析结果却仍是环境变量的值。
    fn set<'a>(
        &'a self,
        reference: &'a CredentialRef,
        value: &'a str,
    ) -> BoxFuture<'a, anyhow::Result<()>>;

    /// 删除一个引用；本来就没有时什么也不做。被启动环境遮蔽时同样拒绝。
    fn unset<'a>(&'a self, reference: &'a CredentialRef) -> BoxFuture<'a, anyhow::Result<()>>;

    /// 读一条记录；没有时为 None。存储里的值损坏时报错，不当作没有。
    fn read_record<'a>(
        &'a self,
        key: &'a CredentialKey,
    ) -> BoxFuture<'a, anyhow::Result<Option<CredentialRecord>>>;

    /// 描述一条记录，不含值。记录没有可以遮蔽它的层，存在即已配置。
    fn describe_record<'a>(
        &'a self,
        key: &'a CredentialKey,
    ) -> BoxFuture<'a, anyhow::Result<CredentialRecordInfo>> {
        Box::pin(async move {
            Ok(match self.read_record(key).await? {
                Some(record) => CredentialRecordInfo {
                    configured: true,
                    kind: Some(record.kind()),
                    writable: true,
                },
                None => CredentialRecordInfo {
                    configured: false,
                    kind: None,
                    writable: true,
                },
            })
        })
    }

    /// 列出全部记录的地址与类型。
    fn list_records(&self) -> BoxFuture<'_, anyhow::Result<Vec<CredentialRecordEntry>>>;

    /// 对一条记录做串行化的读—改—写，这是写记录的唯一途径。存储支持时跨进程互斥：两个进程同时轮换同一个
    /// 刷新令牌，先写的那份不会被后写的覆盖掉。返回写入后的记录；`mutate` 不改时返回当前记录。
    fn modify_record<'a>(
        &'a self,
        key: &'a CredentialKey,
        mutate: Mutate,
    ) -> BoxFuture<'a, anyhow::Result<Option<CredentialRecord>>>;

    /// 删除一条记录；本来就没有时什么也不做。
    fn delete_record<'a>(&'a self, key: &'a CredentialKey) -> BoxFuture<'a, anyhow::Result<()>>;
}

/// 启动环境里的同名变量（非空才算）。
fn inherited(environment: &Environment, reference: &CredentialRef) -> Option<String> {
    environment(reference.as_str()).filter(|value| !value.is_empty())
}

/// 写入在提交之后才通知；监听者跑在锁外，回调里再用凭据服务不会死锁。插件空间不存引用（plugin-host 把插件的引用也存成
/// 记录），那里的引用写入不发事件。
async fn notify_reference(ctx: &Context, space: Space, reference: &CredentialRef) {
    if space == Space::Shared {
        ctx.emit::<ReferenceUpdated>(reference.clone()).await;
    }
}

async fn notify_record(ctx: &Context, space: Space, key: &CredentialKey) {
    match space {
        Space::Shared => ctx.emit::<RecordUpdated>(key.clone()).await,
        Space::Plugins => ctx.emit::<PluginSpaceUpdated>(key.clone()).await,
    }
}

pub use file::plugin as file_plugin;
pub use keyring::plugin as keyring_plugin;
pub use store::{CREDENTIAL_STORE, CredentialStore, StoreRestored, StoreState};
