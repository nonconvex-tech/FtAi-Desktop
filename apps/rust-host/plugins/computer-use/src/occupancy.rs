//! 占用：同一时刻只让一个对话操作电脑。
//!
//! 插件里只记一个占用者（会话 id）。获取时别的会话正在用就报 `Busy`，调用不执行。
//! 释放时机：占用会话的轮次结束（正常结束、用户中止、出错都算，按会话事件里的 `turn/end`）、用户点横幅「停止」、
//! 会话归档。
//!
//! 「停止」除了释放，还要取消**进行中**的调用：调用方拿着 [`Lease`]，执行每一步之前
//! `check()`，或 `cancelled()` 等停止信号。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Serialize;
use tokio::sync::Notify;

/// 另一个对话正在使用电脑：横幅显示谁在用哪个应用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Busy {
    pub session_id: String,
    pub bundle_id: String,
    pub app_name: String,
}

/// 一次调用能不能继续。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallRefusal {
    /// 用户点了横幅停止，本轮的剩余调用一律取消。
    Stopped,
}

/// 当前的占用者。只有一条：同一时刻只让一个会话操作电脑。
#[derive(Clone)]
struct Owner {
    session_id: String,
    /// 占用的轮次：停止与轮末释放都按它认。
    turn: u64,
    bundle_id: String,
    app_name: String,
}

struct State {
    owner: Option<Owner>,
    /// 用户点过停止的轮次：会话 → 轮次。停在这一轮之后，本轮的剩余调用一律取消。
    /// 只记最近一次，下一轮重新取占用时自然不再命中。
    stopped: HashMap<String, u64>,
    /// 停止信号：`cancelled()` 靠它立刻醒来，不用轮询。
    notify: Arc<Notify>,
}

impl Default for State {
    fn default() -> Self {
        State {
            owner: None,
            stopped: HashMap::new(),
            notify: Arc::new(Notify::new()),
        }
    }
}

/// 占用会话手里的一张租约：执行期间拿着它检查停止信号。
#[derive(Clone)]
pub struct Lease {
    state: Arc<Mutex<State>>,
    session_id: String,
    turn: u64,
}

impl Lease {
    /// 现在能不能继续做。停止之后一律 `Stopped`。
    pub fn check(&self) -> Result<(), CallRefusal> {
        let stopped = self
            .state
            .lock()
            .unwrap()
            .stopped
            .get(&self.session_id)
            .copied();
        if stopped == Some(self.turn) {
            Err(CallRefusal::Stopped)
        } else {
            Ok(())
        }
    }

    /// 等到用户停止；没停就一直等。
    pub fn cancelled(&self) -> BoxFuture<'static, ()> {
        let state = self.state.clone();
        let session_id = self.session_id.clone();
        let turn = self.turn;
        async move {
            loop {
                // 先取通知再复查：`notify_waiters` 只唤醒已经挂上的等待，中间这段空隙里发生的
                // 停止会漏掉，所以挂上之后必须再看一次状态。
                let notify = state.lock().unwrap().notify.clone();
                let mut notified = Box::pin(notify.notified());
                // `enable` 让这次等待在第一次 poll 之前就登记到通知器上。
                notified.as_mut().enable();
                let stopped = state.lock().unwrap().stopped.get(&session_id).copied() == Some(turn);
                if stopped {
                    return;
                }
                notified.await;
            }
        }
        .boxed()
    }
}

pub struct Occupancy {
    state: Arc<Mutex<State>>,
}

impl Occupancy {
    pub fn new() -> Arc<Occupancy> {
        Arc::new(Occupancy {
            state: Arc::new(Mutex::new(State::default())),
        })
    }

    /// 取得占用。已经在用的会话再取是幂等的；别的会话在用返回 `Busy`。
    pub fn acquire(
        &self,
        session_id: &str,
        turn: u64,
        bundle_id: &str,
        app_name: &str,
    ) -> Result<Lease, Busy> {
        self.try_acquire(session_id, turn, bundle_id, app_name)
            .map_err(|(busy, _)| busy)
    }

    /// 同 `acquire`；报忙时一并给出占用方占用的轮次，与 `Busy` 在同一把锁里读出。
    fn try_acquire(
        &self,
        session_id: &str,
        turn: u64,
        bundle_id: &str,
        app_name: &str,
    ) -> Result<Lease, (Busy, u64)> {
        let mut state = self.state.lock().unwrap();
        if let Some(owner) = &state.owner {
            if owner.session_id != session_id {
                let busy = Busy {
                    session_id: owner.session_id.clone(),
                    bundle_id: owner.bundle_id.clone(),
                    app_name: owner.app_name.clone(),
                };
                return Err((busy, owner.turn));
            }
            // 同一会话自己占着自己：幂等，顺手更新成这一轮的应用与轮次。
            let owner = state.owner.as_mut().expect("owner exists");
            owner.turn = turn;
            owner.bundle_id = bundle_id.to_string();
            owner.app_name = app_name.to_string();
        } else {
            state.owner = Some(Owner {
                session_id: session_id.to_string(),
                turn,
                bundle_id: bundle_id.to_string(),
                app_name: app_name.to_string(),
            });
        }
        Ok(Lease {
            state: self.state.clone(),
            session_id: session_id.to_string(),
            turn,
        })
    }

    /// 取得占用；别的会话占着时，问 `owner_ended`（占用方会话、它占用的轮次）那一轮是不是其实已经结束，
    /// 结束了就放掉再取一次。
    ///
    /// 占用方的轮次只读一次，和报忙在同一把锁里读出；`owner_ended` 问的、释放时用的都是这一个轮次。
    /// `owner_ended` 要读会话事件，在锁外调用：这期间占用方可能已经开始新一轮、重新取得占用，按核对过的
    /// 旧轮次释放放不掉它（`release_turn` 只放不晚于给定轮次的），照常报忙。不能在释放前再读一次轮次，
    /// 那样会读到新一轮，把正在运行的新一轮放掉（MR !80 评审）。
    pub fn acquire_reclaiming(
        &self,
        session_id: &str,
        turn: u64,
        bundle_id: &str,
        app_name: &str,
        owner_ended: impl FnOnce(&str, u64) -> bool,
    ) -> Result<Lease, Busy> {
        let (busy, owner_turn) = match self.try_acquire(session_id, turn, bundle_id, app_name) {
            Ok(lease) => return Ok(lease),
            Err(refused) => refused,
        };
        if !owner_ended(&busy.session_id, owner_turn) {
            return Err(busy);
        }
        self.release_turn(&busy.session_id, owner_turn);
        self.acquire(session_id, turn, bundle_id, app_name)
    }

    /// 横幅「停止」：释放占用，并让这个会话这一轮进行中的调用全部取消。
    pub fn stop(&self, session_id: &str, turn: u64) {
        let mut state = self.state.lock().unwrap();
        state.stopped.insert(session_id.to_string(), turn);
        // 只释放这一轮的占用：停止的是「当前这次操作」，别的轮次不受影响。
        if state
            .owner
            .as_ref()
            .is_some_and(|owner| owner.session_id == session_id && owner.turn == turn)
        {
            state.owner = None;
        }
        state.notify.notify_waiters();
    }

    /// 一轮结束：占用会话的这一轮或更晚的轮次结束就释放；更早的轮次、别的会话都不受影响。
    ///
    /// 同一会话的轮次严格递增、一轮接一轮跑：迟到的旧 `turn/end` 放不掉新一轮的占用；占用的那一轮
    /// 若因落盘出错没记下 `turn/end`，后面任何一轮结束也会把它放掉，不至于一直占着。
    pub fn release_turn(&self, session_id: &str, turn: u64) {
        let mut state = self.state.lock().unwrap();
        if state
            .owner
            .as_ref()
            .is_some_and(|owner| owner.session_id == session_id && owner.turn <= turn)
        {
            state.owner = None;
        }
    }

    /// 会话归档：不看轮次，直接释放。
    pub fn release_session(&self, session_id: &str) {
        let mut state = self.state.lock().unwrap();
        if state
            .owner
            .as_ref()
            .is_some_and(|owner| owner.session_id == session_id)
        {
            state.owner = None;
        }
    }

    /// 这个会话当前占用的轮次。横幅「停止」要按轮次取消，又拿不到调用时的轮次，
    /// 就只能问占用者自己。
    pub fn owner_turn(&self, session_id: &str) -> Option<u64> {
        self.state
            .lock()
            .unwrap()
            .owner
            .as_ref()
            .filter(|owner| owner.session_id == session_id)
            .map(|owner| owner.turn)
    }

    /// 横幅用：现在谁在用哪个应用。
    pub fn busy(&self) -> Option<Busy> {
        self.state.lock().unwrap().owner.as_ref().map(|owner| Busy {
            session_id: owner.session_id.clone(),
            bundle_id: owner.bundle_id.clone(),
            app_name: owner.app_name.clone(),
        })
    }
}
