//! 占用：一个窗口同一时刻只给一个对话，不同窗口（含同一应用的不同窗口）可以同时用。
//!
//! 锁的键是窗口号，一个窗口记一个占用方（会话、轮次、应用）。别的会话取已被占的窗口报 `Busy`，调用不执行；
//! 同一会话再取自己的窗口是幂等的。读状态不填窗口号时事先不知道小程序会读哪个窗口：先 `begin` 记下
//! 「这个会话这一轮在用这个应用」（不占窗口），托盘马上看得到、能停，结果回来再按实际读的窗口取锁。
//!
//! 释放时机：占用会话的轮次结束（正常结束、用户中止、出错都算，按会话事件里的 `turn/end`）、用户点托盘「停止」、
//! 会话归档，都作用于这个会话的全部窗口与 `begin` 记的应用；占用方自己发现窗口关掉时只放那一个窗口。
//!
//! 别的会话来取被占的窗口时，还要当场核对占用方那一轮（[`owner_turn_state`]）：轮次没写下 `turn/end` 就结束、
//! 或者卡住不动时，占用不能一直挂着把别的对话挡在外面。那一轮已经不在跑的，按那一轮放掉；用户已经停止、驱动还没退出的，
//! 照托盘「停止」处理——驱动可能还在执行这一轮的调用，只放占用会让两个对话同时操作同一个窗口。
//!
//! 「停止」除了释放，还要取消**进行中**的调用：调用方拿着 [`Lease`]，执行每一步之前
//! `check()`，或 `cancelled()` 等停止信号。停止或归档之后，同一轮再来的调用照样拿到租约，但租约一上来就是停止的，
//! 占用表里什么都不记：已经排在队里、停止前就发出的调用不能把刚放掉的窗口又占回去、让托盘里又冒出来。

use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Serialize;
use tokio::sync::Notify;
use ts_rs::TS;

/// 别的会话占着这个窗口：谁、哪个应用、哪个窗口。只在宿主里用，不上线。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Busy {
    pub session_id: String,
    pub bundle_id: String,
    pub app_name: String,
    pub window_id: u32,
}

/// 托盘用：一个会话在用的应用，最近用的在前（宿主 `busy` 流推的列表元素）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseInUse")]
pub struct InUse {
    pub session_id: String,
    pub apps: Vec<UsedApp>,
}

/// 托盘里会话下的一个应用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseUsedApp")]
pub struct UsedApp {
    /// 应用的包名。
    pub bundle_id: String,
    /// 应用显示名；认不得时是包名。
    pub app_name: String,
}

/// 一次调用能不能继续。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallRefusal {
    /// 用户点了托盘停止，或会话已归档：本轮的剩余调用一律取消。
    Stopped,
}

/// 取锁报忙时，占用方占用的那一轮此刻的状况。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerTurn {
    /// 还在跑：照常报忙。
    Running,
    /// 已经结束：按那一轮放掉。
    Ended,
    /// 用户已停止这一轮、驱动还没退出：照托盘「停止」处理，放掉并取消那一轮的调用。
    Stopping,
}

/// 占用方会话的驱动此刻的状况（从引擎读出）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OwnerRun {
    pub running: bool,
    pub cancel_requested: bool,
}

/// 判定占用方那一轮的状况。`events` 是占用方会话在内存里的事件（JSON 形状）；`run` 为 None 表示会话不在宿主内存里。
///
/// 按下面的顺序判定，先命中的为准：
/// 1. 那一轮或更晚的一轮已经有 `turn/end`：已经结束。
/// 2. 会话不在宿主内存里，或者在内存里但没有驱动在跑：已经结束。驱动只跑在内存里的会话上，没有驱动就没有哪一轮
///    还在跑；那一轮没写下 `turn/end` 就结束了（落盘出错、驱动出错退出等），占用不能因此一直挂着。
/// 3. 驱动在跑的已经是更晚的一轮（事件里最后一个 `turn/start` 比占用的那一轮晚）：同一会话一轮接一轮跑，
///    占用的那一轮早已结束。更晚那一轮是不是被取消了与它无关，所以排在看取消之前。
/// 4. 驱动在跑的就是占用的那一轮、已经请求取消（用户停止等），驱动还没退出：已经停止。
/// 5. 其余：还在跑。
pub fn owner_turn_state(
    events: &[serde_json::Value],
    owner_turn: u64,
    run: Option<OwnerRun>,
) -> OwnerTurn {
    if turn_ended(events, owner_turn) {
        return OwnerTurn::Ended;
    }
    let Some(run) = run.filter(|run| run.running) else {
        return OwnerTurn::Ended;
    };
    let latest_start = events
        .iter()
        .rev()
        .find(|event| event["type"] == "turn/start")
        .and_then(|event| event["data"]["turn"].as_u64());
    if latest_start.is_some_and(|latest| latest > owner_turn) {
        return OwnerTurn::Ended;
    }
    if run.cancel_requested {
        OwnerTurn::Stopping
    } else {
        OwnerTurn::Running
    }
}

/// 回收占用方那一轮时要不要一并收起它在画中画里的卡片与操控光标。
///
/// 没写下 `turn/end` 就结束的那一轮要收：它不会再有 `turn/end` 送来的收尾，回收之后它在托盘里也随之消失，用户点不到
/// 「停止使用」，卡片与光标就会一直留着。已经停止的那一轮也收，同托盘「停止」：驱动可能卡着，`turn/end` 不知道什么时候
/// 才来，托盘入口又随回收消失；停止的一轮本来就不打对勾，提前收起不丢什么。有 `turn/end` 的不收：卡片随 `turn/end`
/// 按结束原因收尾（完成的打对勾），抢先收掉反而丢了对勾。还在跑的什么都不动。
pub fn retires_views(events: &[serde_json::Value], owner_turn: u64, state: OwnerTurn) -> bool {
    match state {
        OwnerTurn::Running => false,
        OwnerTurn::Stopping => true,
        OwnerTurn::Ended => !turn_ended(events, owner_turn),
    }
}

/// 事件里占用的那一轮或更晚的一轮已经有 `turn/end`。
fn turn_ended(events: &[serde_json::Value], owner_turn: u64) -> bool {
    events.iter().any(|event| {
        event["type"] == "turn/end"
            && event["data"]["turn"]
                .as_u64()
                .is_some_and(|ended| ended >= owner_turn)
    })
}

/// 一个窗口的占用方。
struct Holder {
    session_id: String,
    /// 占用的轮次：停止与轮末释放都按它认。
    turn: u64,
    bundle_id: String,
    app_name: String,
}

/// `begin` 记的一条：这个会话这一轮在用这个应用，还不知道是哪个窗口。
struct Begun {
    session_id: String,
    turn: u64,
    bundle_id: String,
    /// 同一会话同一轮对同一应用 `begin` 了几次还没撤：并行的几次读状态各记一次，`cancel_begin` 一次只撤一次，
    /// 一次报忙不会把另一次还在进行的抹掉。
    count: usize,
}

/// 一个会话对一个应用最近一次成功的 `begin` 或 `acquire`：托盘按它排序、显示应用名。
struct Used {
    /// 单调递增的序号，越大越近。
    seq: u64,
    bundle_id: String,
    app_name: String,
}

#[derive(Default)]
struct State {
    /// 窗口号 → 占用方。
    windows: HashMap<u32, Holder>,
    begun: Vec<Begun>,
    /// （会话，小写包名）→ 最近一次使用。只留还有窗口或 `begin` 记着的，放掉时一并清掉。
    ///
    /// 单独记、不从窗口上取：同一应用的几个窗口里最近用的那个关掉了，这个应用最近用过的时刻也不该往回退。
    used: HashMap<(String, String), Used>,
    /// 给 [`Used::seq`] 发号。
    clock: u64,
    /// 停掉的轮次：会话 → 轮次。用户点停止、或会话归档时记下；这一轮剩下的调用一律取消，也不再记占用。
    /// 只记最近停掉的一轮（停止时只升不降，见 [`Occupancy::stop`]），下一轮重新取占用时自然不再命中。
    stopped: HashMap<String, u64>,
    /// 停止信号：`cancelled()` 靠它立刻醒来，不用轮询。
    notify: Arc<Notify>,
}

impl State {
    /// 这个会话的这一轮已经被停掉（停止或归档）：这一轮的调用照样给租约，但不再记占用。
    fn stopped(&self, session_id: &str, turn: u64) -> bool {
        self.stopped.get(session_id) == Some(&turn)
    }

    /// 这个会话记着的窗口与 `begin` 里最大的轮次；什么都没记着时为 `None`。
    fn latest_turn(&self, session_id: &str) -> Option<u64> {
        let windows = self
            .windows
            .values()
            .filter(|holder| holder.session_id == session_id)
            .map(|holder| holder.turn);
        let begun = self
            .begun
            .iter()
            .filter(|begun| begun.session_id == session_id)
            .map(|begun| begun.turn);
        windows.chain(begun).max()
    }

    /// 记一次使用：这个会话的这个应用排到最近。
    fn touch(&mut self, session_id: &str, bundle_id: &str, app_name: &str) {
        self.clock += 1;
        self.used.insert(
            (session_id.to_string(), bundle_id.to_ascii_lowercase()),
            Used {
                seq: self.clock,
                bundle_id: bundle_id.to_string(),
                app_name: app_name.to_string(),
            },
        );
    }

    /// 这个会话还有没有窗口或 `begin` 记着这个应用（包名不分大小写）。
    fn holds_app(&self, session_id: &str, bundle_id: &str) -> bool {
        self.windows.values().any(|holder| {
            holder.session_id == session_id && holder.bundle_id.eq_ignore_ascii_case(bundle_id)
        }) || self.begun.iter().any(|begun| {
            begun.session_id == session_id && begun.bundle_id.eq_ignore_ascii_case(bundle_id)
        })
    }

    /// 放掉这个会话里轮次满足 `released` 的窗口与 `begin` 记的应用。
    fn release_where(&mut self, session_id: &str, released: impl Fn(u64) -> bool) {
        self.windows
            .retain(|_, holder| !(holder.session_id == session_id && released(holder.turn)));
        self.begun
            .retain(|begun| !(begun.session_id == session_id && released(begun.turn)));
        self.prune();
    }

    /// 清掉已经没有窗口与 `begin` 记着的使用记录：托盘里就不再有它。
    fn prune(&mut self) {
        let stale: Vec<(String, String)> = self
            .used
            .keys()
            .filter(|(session_id, bundle_id)| !self.holds_app(session_id, bundle_id))
            .cloned()
            .collect();
        for key in stale {
            self.used.remove(&key);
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

    fn lease(&self, session_id: &str, turn: u64) -> Lease {
        Lease {
            state: self.state.clone(),
            session_id: session_id.to_string(),
            turn,
        }
    }

    /// 记下这个会话这一轮在用这个应用（不占窗口）：冷启动时窗口还不知道，托盘先显示、能停。
    pub fn begin(&self, session_id: &str, turn: u64, bundle_id: &str, app_name: &str) -> Lease {
        let mut state = self.state.lock().unwrap();
        // 这一轮已经停掉：给一张一上来就是停止的租约，什么都不记（见模块文档）。
        if state.stopped(session_id, turn) {
            drop(state);
            return self.lease(session_id, turn);
        }
        let existing = state.begun.iter_mut().find(|begun| {
            begun.session_id == session_id
                && begun.turn == turn
                && begun.bundle_id.eq_ignore_ascii_case(bundle_id)
        });
        match existing {
            Some(begun) => begun.count += 1,
            None => state.begun.push(Begun {
                session_id: session_id.to_string(),
                turn,
                bundle_id: bundle_id.to_string(),
                count: 1,
            }),
        }
        state.touch(session_id, bundle_id, app_name);
        drop(state);
        self.lease(session_id, turn)
    }

    /// 撤掉 begin 记的那一条（读状态最后报忙时）。只撤一次 `begin`；这个会话还占着同一应用的窗口时，
    /// 托盘里这个应用照旧在。
    pub fn cancel_begin(&self, session_id: &str, turn: u64, bundle_id: &str) {
        let mut state = self.state.lock().unwrap();
        let Some(index) = state.begun.iter().position(|begun| {
            begun.session_id == session_id
                && begun.turn == turn
                && begun.bundle_id.eq_ignore_ascii_case(bundle_id)
        }) else {
            return;
        };
        let begun = &mut state.begun[index];
        begun.count -= 1;
        if begun.count == 0 {
            state.begun.remove(index);
        }
        state.prune();
    }

    /// 取一个窗口的锁；别的会话占着返回 Busy（带窗口号）。
    pub fn acquire(
        &self,
        session_id: &str,
        turn: u64,
        window_id: u32,
        bundle_id: &str,
        app_name: &str,
    ) -> Result<Lease, Busy> {
        self.try_acquire(session_id, turn, window_id, bundle_id, app_name)
            .map_err(|(busy, _)| busy)
    }

    /// 同 `acquire`；报忙时一并给出占用方占用的轮次，与 `Busy` 在同一把锁里读出。
    fn try_acquire(
        &self,
        session_id: &str,
        turn: u64,
        window_id: u32,
        bundle_id: &str,
        app_name: &str,
    ) -> Result<Lease, (Busy, u64)> {
        let mut state = self.state.lock().unwrap();
        // 这一轮已经停掉：给一张一上来就是停止的租约，不占窗口（见模块文档）。放在报忙之前：调用反正做不成，
        // 报成「被占」会让模型去换窗口，报成「已停止」它才知道这一轮别再试。
        if state.stopped(session_id, turn) {
            drop(state);
            return Ok(self.lease(session_id, turn));
        }
        if let Some(holder) = state.windows.get(&window_id)
            && holder.session_id != session_id
        {
            let busy = Busy {
                session_id: holder.session_id.clone(),
                bundle_id: holder.bundle_id.clone(),
                app_name: holder.app_name.clone(),
                window_id,
            };
            return Err((busy, holder.turn));
        }
        // 没人占，或同一会话再取自己的窗口：幂等，顺手更新成这一轮的轮次与应用。
        state.windows.insert(
            window_id,
            Holder {
                session_id: session_id.to_string(),
                turn,
                bundle_id: bundle_id.to_string(),
                app_name: app_name.to_string(),
            },
        );
        state.touch(session_id, bundle_id, app_name);
        // 换了应用的同一个窗口（模型给的包名变了）：旧应用可能已经没有窗口记着，托盘里不该还留着它。
        state.prune();
        drop(state);
        Ok(self.lease(session_id, turn))
    }

    /// 取得占用；别的会话占着时，问 `check_owner`（占用方会话、它占用的轮次）那一轮此刻的状况（见
    /// [`owner_turn_state`]）：已经结束的按那一轮放掉，用户已经停止的照托盘「停止」处理（放掉，并让那一轮进行中与
    /// 之后的调用取消），然后再取一次；还在跑照常报忙。
    ///
    /// 占用方的轮次只读一次，和报忙在同一把锁里读出；`check_owner` 问的、处置时用的都是这一个轮次。
    /// `check_owner` 要读会话事件与驱动状况，在锁外调用：这期间占用方可能已经开始新一轮、重新取得占用，按核对过的
    /// 旧轮次处置放不掉它（`release_turn` 与 `stop` 只放不晚于给定轮次的），照常报忙。不能在处置前再读一次轮次，
    /// 那样会读到新一轮，把正在运行的新一轮放掉（评审时发现）。
    pub fn acquire_reclaiming(
        &self,
        session_id: &str,
        turn: u64,
        window_id: u32,
        bundle_id: &str,
        app_name: &str,
        check_owner: impl FnOnce(&str, u64) -> OwnerTurn,
    ) -> Result<Lease, Busy> {
        let (busy, held_turn) =
            match self.try_acquire(session_id, turn, window_id, bundle_id, app_name) {
                Ok(lease) => return Ok(lease),
                Err(refused) => refused,
            };
        let state = check_owner(&busy.session_id, held_turn);
        if !self.settle_owner(&busy.session_id, held_turn, state) {
            return Err(busy);
        }
        self.acquire(session_id, turn, window_id, bundle_id, app_name)
    }

    /// 按核对结果处置占用方 `owner` 的第 `turn` 轮：已经结束按那一轮放掉，用户已经停止照托盘「停止」处理；
    /// 处置了返回真。还在跑什么都不动，返回假。
    fn settle_owner(&self, owner: &str, turn: u64, state: OwnerTurn) -> bool {
        match state {
            OwnerTurn::Running => false,
            OwnerTurn::Ended => {
                self.release_turn(owner, turn);
                true
            }
            OwnerTurn::Stopping => {
                self.stop(owner, turn);
                true
            }
        }
    }

    /// 此刻同一应用里被别的会话占着的窗口（交给小程序），不定顺序。包名不分大小写。
    ///
    /// 只读占用表，不核对占用方那一轮此刻的状况：核对要读会话事件，每次调用都做太重。占用方那一轮其实已经结束
    /// （`turn/end` 的通知还在排队、没写下 `turn/end` 就结束）或用户已经停止时，这里会多交出它的窗口；小程序因此回
    /// `window_busy` 时再按 [`Self::reclaim`] 核对。
    pub fn others(&self, session_id: &str, bundle_id: &str) -> Vec<u32> {
        self.state
            .lock()
            .unwrap()
            .windows
            .iter()
            .filter(|(_, holder)| {
                holder.session_id != session_id && holder.bundle_id.eq_ignore_ascii_case(bundle_id)
            })
            .map(|(window_id, _)| *window_id)
            .collect()
    }

    /// 按窗口的占用方那一轮此刻的状况（见 [`owner_turn_state`]）回收这个窗口：已经结束的按那一轮放掉，用户已经停止的
    /// 照托盘「停止」处理，都返回真；没人占（不核对）或还在跑返回假。
    ///
    /// 与 `acquire_reclaiming` 一样：占用方的轮次在锁里读一次，`check_owner` 要读会话事件与驱动状况、在锁外问，
    /// 处置时按读到的那一轮。核对期间占用方开始了新一轮、重新占上这个窗口的，按旧轮次放不掉。
    pub fn reclaim(
        &self,
        window_id: u32,
        check_owner: impl FnOnce(&str, u64) -> OwnerTurn,
    ) -> bool {
        let holder = self
            .state
            .lock()
            .unwrap()
            .windows
            .get(&window_id)
            .map(|holder| (holder.session_id.clone(), holder.turn));
        let Some((owner, held_turn)) = holder else {
            return false;
        };
        let state = check_owner(&owner, held_turn);
        self.settle_owner(&owner, held_turn, state)
    }

    /// 窗口关掉：放掉这一个窗口的锁。只放 `session_id` 自己占着的；窗口归别的会话或没人占时什么都不做：
    /// 发现窗口关掉到来放锁之间，别的会话可能已经占上了同一个窗口号，不能替它放。
    pub fn release_window(&self, session_id: &str, window_id: u32) {
        let mut state = self.state.lock().unwrap();
        let own = state
            .windows
            .get(&window_id)
            .is_some_and(|holder| holder.session_id == session_id);
        if own {
            state.windows.remove(&window_id);
            state.prune();
        }
    }

    /// 宿主学到了一个应用的显示名：把占用表里这个应用记着的名字一并换掉（包名不分大小写），最近使用的先后不变。
    ///
    /// 带窗口号的调用在问小程序之前就取锁，那时宿主可能还不认得这个应用（宿主重启后第一次用它），记下的名字是包名；
    /// 小程序回来才学到名字。不换的话，托盘与报忙的话里会一直显示包名，直到这个会话下次再用这个应用。
    /// `begin` 记的不带名字，托盘的名字取自最近使用的记录，所以只换窗口与最近使用两处。
    pub fn rename_app(&self, bundle_id: &str, app_name: &str) {
        let mut state = self.state.lock().unwrap();
        let same_app = |recorded: &str| recorded.eq_ignore_ascii_case(bundle_id);
        for holder in state.windows.values_mut() {
            if same_app(&holder.bundle_id) {
                holder.app_name = app_name.to_string();
            }
        }
        for used in state.used.values_mut() {
            if same_app(&used.bundle_id) {
                used.app_name = app_name.to_string();
            }
        }
    }

    /// 托盘用：每个会话一项，会话按最近使用排，会话里的应用也按最近使用排。同一应用的几个窗口与 `begin`
    /// 只算一个。
    pub fn in_use(&self) -> Vec<InUse> {
        let state = self.state.lock().unwrap();
        // 会话 → 它的应用（带序号）；会话的序号取它最近用的那个应用的。
        let mut sessions: HashMap<&str, Vec<&Used>> = HashMap::new();
        for ((session_id, _), used) in &state.used {
            sessions.entry(session_id.as_str()).or_default().push(used);
        }
        let mut entries: Vec<(u64, InUse)> = sessions
            .into_iter()
            .map(|(session_id, mut apps)| {
                apps.sort_unstable_by_key(|used| Reverse(used.seq));
                let latest = apps.first().map_or(0, |used| used.seq);
                let apps = apps
                    .into_iter()
                    .map(|used| UsedApp {
                        bundle_id: used.bundle_id.clone(),
                        app_name: used.app_name.clone(),
                    })
                    .collect();
                (
                    latest,
                    InUse {
                        session_id: session_id.to_string(),
                        apps,
                    },
                )
            })
            .collect();
        entries.sort_unstable_by_key(|(latest, _)| Reverse(*latest));
        entries.into_iter().map(|(_, entry)| entry).collect()
    }

    /// 托盘「停止」：释放这个会话这一轮与更早轮次的全部窗口与 `begin` 记的应用，并让这一轮进行中的调用全部取消，
    /// 这一轮之后再来的调用也不再占用（见模块文档）。
    ///
    /// 更早轮次的占用只会是 `turn/end` 没送到或落盘出错留下的，那几轮早已结束，用户点停止就是要它们都放掉；
    /// 更晚的轮次不动。取消与「不再占用」只对这一轮：下一轮照常。
    ///
    /// 停止记录只升不降：别的会话回收时按核对时读到的旧轮次停止，核对在锁外做，这期间占用方可能已经开始更晚的一轮、
    /// 又被托盘停掉；把记录改回旧轮次会让更晚那一轮之后的调用又拿到正常租约。同一会话的轮次严格递增，较小的轮次
    /// 一定是早已结束的一轮，不用再记。
    pub fn stop(&self, session_id: &str, turn: u64) {
        let mut state = self.state.lock().unwrap();
        let recorded = state.stopped.entry(session_id.to_string()).or_insert(turn);
        *recorded = (*recorded).max(turn);
        state.release_where(session_id, |held| held <= turn);
        state.notify.notify_waiters();
    }

    /// 一轮结束：占用会话的这一轮或更早的轮次记下的都释放；更晚的轮次、别的会话都不受影响。
    ///
    /// 同一会话的轮次严格递增、一轮接一轮跑：迟到的旧 `turn/end` 放不掉新一轮的占用；占用的那一轮
    /// 若因落盘出错没记下 `turn/end`，后面任何一轮结束也会把它放掉，不至于一直占着。
    pub fn release_turn(&self, session_id: &str, turn: u64) {
        self.state
            .lock()
            .unwrap()
            .release_where(session_id, |held| held <= turn);
    }

    /// 会话归档：不看轮次，这个会话的全部窗口与 `begin` 记的应用都释放。
    ///
    /// 与停止一样，记着的最大轮次之后再来的调用不再占用、进行中的调用取消：归档时还在路上的调用不能把锁又占回去，
    /// 那样锁要留到很久以后才放（归档的会话不会再有 `turn/end`）。什么都没记着时不挡任何轮次。
    pub fn release_session(&self, session_id: &str) {
        let mut state = self.state.lock().unwrap();
        if let Some(turn) = state.latest_turn(session_id) {
            state.stopped.insert(session_id.to_string(), turn);
        }
        state.release_where(session_id, |_| true);
        state.notify.notify_waiters();
    }

    /// 这个会话当前占用的轮次：它的任何窗口或 `begin` 记的应用所在的轮次都算，有几轮时取最近的。
    /// 托盘「停止」要按轮次取消，又拿不到调用时的轮次，就只能问占用者自己；冷启动还没占到窗口时也找得到。
    pub fn owner_turn(&self, session_id: &str) -> Option<u64> {
        self.state.lock().unwrap().latest_turn(session_id)
    }
}
