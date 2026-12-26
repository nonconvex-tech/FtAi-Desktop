//! 可以共享给远程设备的能力：这台机器当控制端时，把本机插件的一组工具借给它连着的被控端用（协议与授权在 remote-control
//! 插件，这里只管「本机有哪些能力、此刻能不能用」）。
//!
//! 分两步登记，都随登记者的作用域撤销：
//!
//! - [`PeerCapabilities::declare`]：插件启动时声明有这项能力。界面据此列出共享开关，能力关着时也列得出来。
//! - [`PeerCapabilities::provide`]：能力真的能用时（功能开着、已登录）给出工具。它的作用域撤销后能力变回不可用，用着它的
//!   被控端随之收回。
//!
//! 只收本插件自己的工具。从别的设备借来的工具不在这里登记，所以不会转手再借出去。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ftai_framework::{Context, ServiceKey};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use ts_rs::TS;

use crate::registry::Tool;

pub const PEER_CAPABILITIES: ServiceKey<PeerCapabilities> = ServiceKey::new("peerCapabilities");

/// 给用户看的名字，中英两份，界面按当前语言取。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LocalizedText {
    pub en: String,
    pub zh: String,
}

impl LocalizedText {
    pub fn new(en: impl Into<String>, zh: impl Into<String>) -> LocalizedText {
        LocalizedText {
            en: en.into(),
            zh: zh.into(),
        }
    }
}

/// 一项能力里的一个工具。执行时没有本机会话：`exec.agent` 是空的，`cwd` 没有意义，执行者不能依赖它们。
#[derive(Clone)]
pub struct PeerTool {
    /// 给用户看的操作名，如「搜索消息」。
    pub title: LocalizedText,
    pub tool: Tool,
}

/// 能力可用时交给被控端的内容，文字都是给模型看的英文。文中提到本组工具时写它们的原名，被控端会换成带设备前缀的名字。
#[derive(Clone)]
pub struct PeerToolset {
    /// 什么时候用这组工具，一行，进索引表。
    pub purpose: String,
    /// 用法，工具加载后才进系统提示词。
    pub instructions: String,
    pub tools: Vec<PeerTool>,
}

/// 一项声明了的能力；`toolset` 为 None 时此刻不可用。
#[derive(Clone)]
pub struct PeerCapability {
    /// 稳定的标识，授权按它记。
    pub id: String,
    pub label: LocalizedText,
    pub toolset: Option<Arc<PeerToolset>>,
}

struct Entry {
    serial: u64,
    capability: PeerCapability,
    /// 给出工具的那一次登记；撤销时只撤自己那次的。
    provided: u64,
}

pub struct PeerCapabilities {
    next: AtomicU64,
    entries: Mutex<Vec<Entry>>,
    changes: watch::Sender<u64>,
}

impl Default for PeerCapabilities {
    fn default() -> PeerCapabilities {
        PeerCapabilities {
            next: AtomicU64::new(1),
            entries: Mutex::default(),
            changes: watch::Sender::new(0),
        }
    }
}

impl PeerCapabilities {
    fn changed(&self) {
        self.changes.send_modify(|version| *version += 1);
    }

    fn serial(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }

    /// 声明一项能力，随 `ctx` 撤销。标识已被声明时拒绝：授权按标识记，不能让后来的顶替。
    pub fn declare(
        self: &Arc<Self>,
        ctx: &Context,
        id: &str,
        label: LocalizedText,
    ) -> anyhow::Result<()> {
        let serial = self.serial();
        {
            let mut entries = self.entries.lock().unwrap();
            anyhow::ensure!(
                !entries.iter().any(|entry| entry.capability.id == id),
                "peer capability `{id}` is already declared"
            );
            entries.push(Entry {
                serial,
                capability: PeerCapability {
                    id: id.to_owned(),
                    label,
                    toolset: None,
                },
                provided: 0,
            });
        }
        self.changed();
        let capabilities = Arc::downgrade(self);
        ctx.effect(move || {
            if let Some(capabilities) = capabilities.upgrade() {
                capabilities
                    .entries
                    .lock()
                    .unwrap()
                    .retain(|entry| entry.serial != serial);
                capabilities.changed();
            }
        });
        Ok(())
    }

    /// 能力可用了：给出工具，随 `ctx` 撤销。没声明过，或已经给出过时拒绝。
    pub fn provide(
        self: &Arc<Self>,
        ctx: &Context,
        id: &str,
        toolset: PeerToolset,
    ) -> anyhow::Result<()> {
        let serial = self.serial();
        {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries
                .iter_mut()
                .find(|entry| entry.capability.id == id)
                .ok_or_else(|| anyhow::anyhow!("peer capability `{id}` is not declared"))?;
            anyhow::ensure!(
                entry.capability.toolset.is_none(),
                "peer capability `{id}` is already provided"
            );
            entry.capability.toolset = Some(Arc::new(toolset));
            entry.provided = serial;
        }
        self.changed();
        let capabilities = Arc::downgrade(self);
        ctx.effect(move || {
            if let Some(capabilities) = capabilities.upgrade() {
                if let Some(entry) = capabilities
                    .entries
                    .lock()
                    .unwrap()
                    .iter_mut()
                    .find(|entry| entry.provided == serial)
                {
                    entry.capability.toolset = None;
                    entry.provided = 0;
                }
                capabilities.changed();
            }
        });
        Ok(())
    }

    /// 此刻声明了的能力，按标识排序。
    pub fn snapshot(&self) -> Vec<PeerCapability> {
        let mut list: Vec<PeerCapability> = self
            .entries
            .lock()
            .unwrap()
            .iter()
            .map(|entry| entry.capability.clone())
            .collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }

    /// 声明或可用状态变了的通知。
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use ftai_framework::App;

    use super::*;

    fn label() -> LocalizedText {
        LocalizedText::new("Notes", "笔记")
    }

    fn toolset() -> PeerToolset {
        PeerToolset {
            purpose: "Look up notes".into(),
            instructions: String::new(),
            tools: Vec::new(),
        }
    }

    /// 标识与此刻能不能用。
    fn available(capabilities: &PeerCapabilities) -> Vec<(String, bool)> {
        capabilities
            .snapshot()
            .into_iter()
            .map(|capability| (capability.id, capability.toolset.is_some()))
            .collect()
    }

    #[test]
    fn a_capability_is_available_only_while_its_work_scope_lives() {
        let app = App::new();
        let capabilities = Arc::new(PeerCapabilities::default());
        let plugin = app.context().child("plugin");
        capabilities.declare(&plugin, "notes", label()).unwrap();
        assert_eq!(available(&capabilities), [("notes".to_owned(), false)]);

        let work = plugin.child("work");
        let mut changes = capabilities.subscribe();
        capabilities.provide(&work, "notes", toolset()).unwrap();
        assert!(changes.has_changed().unwrap());
        assert_eq!(available(&capabilities), [("notes".to_owned(), true)]);

        changes.borrow_and_update();
        work.dispose();
        assert!(changes.has_changed().unwrap());
        assert_eq!(available(&capabilities), [("notes".to_owned(), false)]);

        // 重新开启后还能再给出
        let again = plugin.child("work");
        capabilities.provide(&again, "notes", toolset()).unwrap();
        assert_eq!(available(&capabilities), [("notes".to_owned(), true)]);

        plugin.dispose();
        assert!(available(&capabilities).is_empty());
    }

    #[test]
    fn duplicate_declarations_and_undeclared_or_repeated_provisions_are_rejected() {
        let app = App::new();
        let capabilities = Arc::new(PeerCapabilities::default());
        let ctx = app.context();
        assert!(capabilities.provide(ctx, "notes", toolset()).is_err());
        capabilities.declare(ctx, "notes", label()).unwrap();
        assert!(capabilities.declare(ctx, "notes", label()).is_err());
        capabilities.provide(ctx, "notes", toolset()).unwrap();
        assert!(capabilities.provide(ctx, "notes", toolset()).is_err());
    }
}
