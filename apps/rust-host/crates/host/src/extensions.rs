//! 下游发行版向宿主注入的扩展点。
//!
//! 默认二进制使用 [`HostExtensions::empty`]；下游发行版的薄壳二进制构造自己的
//! [`HostExtensions`] 传给 [`crate::run_cli`]，无需修改宿主任何代码。

use ftai_framework::App;
use serde_json::{Map, Value};

use crate::{Bundled, Paths};

/// 宿主组合扩展点集合：未设置的钩子默认无操作。
#[derive(Default, Clone, Copy)]
pub struct HostExtensions {
    /// 追加注册的核心 Rust 插件。
    pub register_plugins: Option<fn(&App) -> anyhow::Result<()>>,
    /// 追加随应用分发的一方 TS 插件行。
    pub bundled_ts_plugins: Option<fn(&Paths) -> anyhow::Result<Vec<Bundled>>>,
    /// 追加核心插件组合项（在 `storage-usage` 与 `model-network` 之前并入）。
    pub composition: Option<fn(&Paths) -> anyhow::Result<Vec<(&'static str, Value)>>>,
    /// 追加设置页「存储空间」的扩展分类。
    pub storage_categories: Option<fn(&Paths) -> Vec<Value>>,
    /// 追加钥匙串旧条目映射（`credentials-keyring` 的 `legacyRefs`）。
    pub legacy_credential_refs: Option<fn(&Paths) -> Map<String, Value>>,
    /// 追加丢了就无法再生成的凭据（`credentials-keyring` 的 `irreplaceable`，每项 `{ key, name: { en, zh }, path }`）。
    pub irreplaceable_credentials: Option<fn(&Paths) -> Vec<Value>>,
    /// 宿主启动阶段的后台钩子（如异步清理历史明文数据）。
    pub on_startup: Option<fn(&Paths)>,
}

impl HostExtensions {
    /// 不附带任何扩展（纯开源默认组合）。
    pub const fn empty() -> Self {
        Self {
            register_plugins: None,
            bundled_ts_plugins: None,
            composition: None,
            storage_categories: None,
            legacy_credential_refs: None,
            irreplaceable_credentials: None,
            on_startup: None,
        }
    }
}
