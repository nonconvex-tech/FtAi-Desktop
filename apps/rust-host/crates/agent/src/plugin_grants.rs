//! 插件危险能力的授权（docs/rust-host/plugin-capabilities.md「按插件授权」）。授权存在插件宿主（设置的「插件权限」），由它
//! 交给 Agent 核心（[`Engine::set_plugin_grants`]）；没有插件宿主的组合（测试）一律不放行。
//!
//! 代答审批的授权由插件宿主在合并插件的结论时核对（它知道调用方在哪个进程），这里只管切到完全访问：它是插件调用的服务，
//! 结论要等用户答。

use std::sync::Arc;

use futures::future::BoxFuture;

use crate::engine::Engine;

/// 插件宿主给的授权。
pub trait PluginGrants: Send + Sync {
    /// 插件要把会话切到完全访问（调用方已经声明了 `permissions.full-access`）：一方插件、外部应用里的插件与已授权的照常；
    /// 没授权时问桌面端的用户，桌面端没开时、用户拒绝或超时时不放行。
    fn full_access(&self, caller: &ftai_ext::Caller, session_id: &str) -> BoxFuture<'static, bool>;
}

impl Engine {
    /// 插件宿主交出（Some）或收回（None）授权。
    pub fn set_plugin_grants(&self, grants: Option<Arc<dyn PluginGrants>>) {
        *self.plugin_grants.write().unwrap() = grants;
    }

    pub(crate) fn plugin_grants(&self) -> Option<Arc<dyn PluginGrants>> {
        self.plugin_grants.read().unwrap().clone()
    }
}
