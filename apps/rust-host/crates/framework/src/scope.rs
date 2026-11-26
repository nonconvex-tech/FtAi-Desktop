//! 作用域：一组注册的生命周期。注册（子作用域、监听、服务、任务、effect）都以撤销函数的形式挂在作用域上，
//! 作用域撤销时按注册的逆序执行；子作用域先于父作用域单独撤销时从父作用域摘掉自己，不留残留。

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use tokio::sync::watch;

pub(crate) type Disposer = Box<dyn FnOnce() + Send>;

/// 全局递增的登记号：同一作用域里号小的先注册，撤销时号大的先执行。
static NEXT_SLOT: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_slot() -> u64 {
    NEXT_SLOT.fetch_add(1, Ordering::Relaxed)
}

pub(crate) struct Scope {
    pub(crate) name: String,
    parent: Weak<Scope>,
    /// 自己在父作用域里的登记号；根作用域为 0。
    slot: u64,
    state: Mutex<State>,
    live: Arc<AtomicUsize>,
    /// 撤销的信号（[`crate::Disposal`]）：撤销时置为 true。
    closed: watch::Sender<bool>,
    /// 会话过滤（[`crate::SessionFilter`]）：子作用域继承。
    pub(crate) filter: Option<crate::SessionFilter>,
}

struct State {
    disposed: bool,
    entries: BTreeMap<u64, Disposer>,
}

impl Scope {
    pub(crate) fn root(name: &str, live: Arc<AtomicUsize>) -> Arc<Scope> {
        live.fetch_add(1, Ordering::Relaxed);
        Arc::new(Scope {
            name: name.to_owned(),
            parent: Weak::new(),
            slot: 0,
            state: Mutex::new(State {
                disposed: false,
                entries: BTreeMap::new(),
            }),
            live,
            closed: watch::Sender::new(false),
            filter: None,
        })
    }

    /// 建一个子作用域并挂到本作用域上；本作用域已撤销时返回的子作用域也是已撤销的。子作用域继承本作用域的会话过滤。
    pub(crate) fn child(self: &Arc<Self>, name: &str) -> Arc<Scope> {
        self.child_with(name, self.filter.clone())
    }

    /// 同 [`Scope::child`]，会话过滤换成给定的。
    pub(crate) fn child_with(
        self: &Arc<Self>,
        name: &str,
        filter: Option<crate::SessionFilter>,
    ) -> Arc<Scope> {
        self.live.fetch_add(1, Ordering::Relaxed);
        let slot = next_slot();
        let child = Arc::new(Scope {
            name: name.to_owned(),
            parent: Arc::downgrade(self),
            slot,
            state: Mutex::new(State {
                disposed: false,
                entries: BTreeMap::new(),
            }),
            live: self.live.clone(),
            closed: watch::Sender::new(false),
            filter,
        });
        let held = child.clone();
        // 本作用域已撤销时 insert 立即执行它，子作用域随之撤销
        self.insert(slot, Box::new(move || held.dispose()));
        child
    }

    pub(crate) fn is_active(&self) -> bool {
        !self.state.lock().unwrap().disposed
    }

    pub(crate) fn closed(&self) -> watch::Receiver<bool> {
        self.closed.subscribe()
    }

    /// 挂一个撤销函数，返回登记号；作用域已撤销时立即执行它并返回 None，注册不会落到已撤销的作用域上。
    pub(crate) fn add(&self, disposer: Disposer) -> Option<u64> {
        let slot = next_slot();
        if self.insert(slot, disposer) {
            Some(slot)
        } else {
            None
        }
    }

    /// 已撤销时立即执行撤销函数并返回 false。
    fn insert(&self, slot: u64, disposer: Disposer) -> bool {
        let rejected = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                Some(disposer)
            } else {
                state.entries.insert(slot, disposer);
                None
            }
        };
        match rejected {
            Some(disposer) => {
                run(&self.name, disposer);
                false
            }
            None => true,
        }
    }

    /// 摘掉一条登记而不执行它（登记的对象已自行结束，如任务跑完、子作用域单独撤销）。
    pub(crate) fn remove(&self, slot: u64) {
        let removed = self.state.lock().unwrap().entries.remove(&slot);
        // 撤销函数可能持有子作用域等对象，在锁外释放
        drop(removed);
    }

    /// 撤销：逆序执行全部登记，再从父作用域摘掉自己。重复调用无效果。
    pub(crate) fn dispose(&self) {
        let entries = {
            let mut state = self.state.lock().unwrap();
            if state.disposed {
                return;
            }
            state.disposed = true;
            std::mem::take(&mut state.entries)
        };
        // 执行撤销函数之前先发信号：挂在这个作用域上的进行中的调用（宿主协议、工具）随之取消
        self.closed.send_replace(true);
        // 在锁外执行：撤销函数会撤销子作用域、发出服务变化，可能回到本作用域
        for (_, disposer) in entries.into_iter().rev() {
            run(&self.name, disposer);
        }
        if let Some(parent) = self.parent.upgrade() {
            parent.remove(self.slot);
        }
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        self.live.fetch_sub(1, Ordering::Relaxed);
    }
}

/// 执行一个撤销函数。撤销函数 panic 时记日志并继续执行其余的，一个插件的缺陷不让整棵树停在半撤销状态。
fn run(scope: &str, disposer: Disposer) {
    if catch_unwind(AssertUnwindSafe(disposer)).is_err() {
        tracing::error!(scope, "disposer panicked");
    }
}
