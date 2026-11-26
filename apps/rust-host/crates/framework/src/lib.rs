//! 插件框架。借 Cordis 的概念，只做现有插件用到的部分（docs/rust-host/architecture.md 的「插件框架」）：
//!
//! - 作用域：插件是作用域树上的节点，注册挂在注册者的作用域上，作用域撤销时逆序释放；插件不自己保管撤销函数。
//! - 服务：按名字提供与依赖；依赖未就绪时等待，依赖撤销时依赖方随之停用。
//! - 事件：通知（emit）、逐个询问直到有结果（bail）与瀑布（waterfall，带 `next` 的中间件链），监听者有序，支持 prepend。
//!   所有监听者都是异步的；分发时先取监听者快照再逐个调用，等待监听者期间不持有任何锁。
//! - 插件：带配置的 `apply`，配置在组合时校验；运行中启用、停用，不卸载代码。

mod context;
mod event;
mod plugin;
mod scope;
mod service;

pub use context::{Context, Disposal, SessionFilter};
pub use event::{Event, HookError, Next, Waterfall};
pub use plugin::{App, PLUGINS, PluginSpec, PluginStatus, Plugins};
pub use service::ServiceKey;

/// 框架内部对象的存活数，用于测试启用、停用多轮后没有残留。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Census {
    /// 未释放的作用域（含已撤销但还有引用的）。
    pub scopes: usize,
    /// 已登记的事件监听者。
    pub listeners: usize,
    /// 已提供的服务。
    pub services: usize,
    /// 依赖等待（`inject`）。
    pub injections: usize,
}
