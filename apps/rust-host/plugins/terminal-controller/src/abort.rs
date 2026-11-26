//! 取消信号（同 JS 的 AbortSignal）：一次性置位、带原因，等待方被唤醒。

use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

#[derive(Default)]
struct State {
    reason: Mutex<Option<String>>,
    notify: Notify,
}

#[derive(Clone, Default)]
pub struct Abort(Arc<State>);

impl Abort {
    pub fn new() -> Abort {
        Abort::default()
    }

    /// 置位；已置位时保留第一次的原因。
    pub fn abort(&self, reason: impl Into<String>) {
        let mut current = self.0.reason.lock().unwrap();
        if current.is_none() {
            *current = Some(reason.into());
            drop(current);
            self.0.notify.notify_waiters();
        }
    }

    pub fn reason(&self) -> Option<String> {
        self.0.reason.lock().unwrap().clone()
    }

    pub fn aborted(&self) -> bool {
        self.reason().is_some()
    }

    /// 等到置位。
    pub async fn wait(&self) {
        loop {
            let notified = self.0.notify.notified();
            if self.aborted() {
                return;
            }
            notified.await;
        }
    }
}

/// 几个信号里第一个置位的原因。
pub fn first_reason(signals: &[Abort]) -> Option<String> {
    signals.iter().find_map(Abort::reason)
}
