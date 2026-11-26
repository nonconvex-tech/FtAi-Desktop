//! 一个终端的窗口持有与保守的空闲回收，同 0.12 的 `retention.ts`。
//!
//! 有窗口持有时不回收；没有持有时按间隔观察，shell 连续空闲（同一个修订号）满无人值守的时限才关掉。
//! 观察失败、有输入、修订号变化都让已累计的空闲作废。关掉失败时 id 保持关闭、不再接受持有，按重试间隔再关一次。
//! 计时用 tokio 的时钟，测试里可以暂停推进。

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_remote::RemoteError;
use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::abort::Abort;
use crate::process::{Activity, ActivityState};
use crate::types::{TerminalRetentionFrame, unavailable};

/// 宿主的计时策略。无人值守的时限为 0 时不自动回收。
#[derive(Debug, Clone, Copy)]
pub struct RetentionPolicy {
    pub unattended_timeout: Duration,
    pub poll_interval: Duration,
    pub cleanup_retry: Duration,
}

pub type Inspect = Arc<dyn Fn() -> BoxFuture<'static, Result<Activity, String>> + Send + Sync>;
pub type Terminate = Arc<dyn Fn() -> BoxFuture<'static, Result<(), RemoteError>> + Send + Sync>;
pub type Failed = Arc<dyn Fn(RemoteError) + Send + Sync>;

type Cleanup = Shared<BoxFuture<'static, Result<(), RemoteError>>>;

struct Idle {
    since: Instant,
    revision: u64,
    observed_at: Instant,
}

#[derive(Default)]
struct State {
    holders: HashSet<u64>,
    next_holder: u64,
    epoch: u64,
    timer: Option<JoinHandle<()>>,
    observation: Option<Shared<BoxFuture<'static, ()>>>,
    /// 观察进行中时又要求观察（窗口刚断开）：这次结束后立即再观察一次，不等下一个间隔。
    rerun: bool,
    idle: Option<Idle>,
    closing: bool,
    disposed: bool,
    cleanup: Option<Cleanup>,
}

struct Inner {
    policy: RetentionPolicy,
    inspect: Inspect,
    terminate: Terminate,
    failed: Failed,
    /// 关掉时置位：结束所有持有流。
    lifetime: Abort,
    state: Mutex<State>,
}

/// 唯一的回收方：持有、观察与可重试的进程清理都在这里排序。
#[derive(Clone)]
pub struct TerminalRetention {
    inner: Arc<Inner>,
}

impl TerminalRetention {
    /// `terminate` 先把 id 标为关闭、等进程安静、再删掉持有者的记录；`failed` 收自动清理的失败（只记日志）。
    pub fn new(
        policy: RetentionPolicy,
        inspect: Inspect,
        terminate: Terminate,
        failed: Failed,
    ) -> TerminalRetention {
        let retention = TerminalRetention {
            inner: Arc::new(Inner {
                policy,
                inspect,
                terminate,
                failed,
                lifetime: Abort::new(),
                state: Mutex::new(State::default()),
            }),
        };
        schedule(&retention.inner, Duration::ZERO);
        retention
    }

    /// 一个窗口持有终端，与屏幕订阅无关：先回一帧确认，之后一直开着，直到窗口断开或终端关掉。
    pub fn retain(
        &self,
    ) -> Result<
        impl futures::Stream<Item = Result<TerminalRetentionFrame, RemoteError>> + use<>,
        RemoteError,
    > {
        let inner = self.inner.clone();
        let holder = {
            let mut state = inner.state.lock().unwrap();
            if state.closing || state.disposed {
                return Err(unavailable("Terminal is closing or unavailable"));
            }
            let holder = state.next_holder;
            state.next_holder += 1;
            state.holders.insert(holder);
            state.epoch += 1;
            state.idle = None;
            cancel_timer(&mut state);
            holder
        };
        // 流被丢掉（窗口断开）时放掉持有，开始新一轮的空闲观察
        struct Hold {
            inner: Arc<Inner>,
            holder: u64,
        }
        impl Drop for Hold {
            fn drop(&mut self) {
                let released = {
                    let mut state = self.inner.state.lock().unwrap();
                    let released = state.holders.remove(&self.holder);
                    if released {
                        state.epoch += 1;
                        state.idle = None;
                    }
                    released
                };
                if released {
                    schedule(&self.inner, Duration::ZERO);
                }
            }
        }
        let hold = Hold { inner, holder };
        Ok(futures::stream::unfold(
            (hold, true),
            |(hold, first)| async move {
                if first {
                    return Some((Ok(TerminalRetentionFrame::Retained), (hold, false)));
                }
                hold.inner.lifetime.wait().await;
                None
            },
        ))
    }

    /// 收到输入前作废进行中的空闲观察。
    pub fn invalidate(&self) {
        let mut state = self.inner.state.lock().unwrap();
        state.epoch += 1;
        state.idle = None;
    }

    /// 开始或加入清理；失败时 id 保持关闭，并安排一次重试。
    pub fn close(
        &self,
    ) -> impl std::future::Future<Output = Result<(), RemoteError>> + Send + 'static + use<> {
        close(&self.inner)
    }

    /// 停下计时与持有流，等进行中的观察与最后的清理都结束；清理失败报给调用方。
    pub async fn dispose(&self) -> Result<(), RemoteError> {
        let observation = {
            let mut state = self.inner.state.lock().unwrap();
            state.disposed = true;
            cancel_timer(&mut state);
            state.observation.clone()
        };
        let closed = close(&self.inner).await;
        if let Some(observation) = observation {
            observation.await;
        }
        closed
    }
}

fn cancel_timer(state: &mut State) {
    if let Some(timer) = state.timer.take() {
        timer.abort();
    }
}

fn close(inner: &Arc<Inner>) -> Cleanup {
    let mut state = inner.state.lock().unwrap();
    if let Some(cleanup) = &state.cleanup {
        return cleanup.clone();
    }
    state.closing = true;
    state.epoch += 1;
    state.idle = None;
    inner.lifetime.abort("Terminal closed");
    cancel_timer(&mut state);
    let owner = inner.clone();
    // 清理在单独的任务里跑完：等它的调用方走开（请求取消）也不会停在半路
    let task = tokio::spawn(async move {
        let result = (owner.terminate)().await;
        if result.is_err() {
            owner.state.lock().unwrap().cleanup = None;
            schedule(&owner, owner.policy.cleanup_retry);
        }
        result
    });
    let cleanup = async move {
        task.await
            .unwrap_or_else(|error| Err(RemoteError::internal(error)))
    }
    .boxed()
    .shared();
    state.cleanup = Some(cleanup.clone());
    cleanup
}

fn schedule(inner: &Arc<Inner>, delay: Duration) {
    let mut state = inner.state.lock().unwrap();
    if state.disposed || state.timer.is_some() {
        return;
    }
    if !state.closing && (!state.holders.is_empty() || inner.policy.unattended_timeout.is_zero()) {
        return;
    }
    let owner = inner.clone();
    let due = Instant::now() + delay;
    state.timer = Some(tokio::spawn(async move {
        tokio::time::sleep_until(due).await;
        let closing = {
            let mut state = owner.state.lock().unwrap();
            state.timer = None;
            state.closing
        };
        if closing {
            let failed = owner.failed.clone();
            if let Err(error) = close(&owner).await {
                failed(error);
            }
            return;
        }
        observe(&owner);
    }));
}

fn observe(inner: &Arc<Inner>) {
    let mut state = inner.state.lock().unwrap();
    if state.observation.is_some() {
        state.rerun = true;
        return;
    }
    let epoch = state.epoch;
    let owner = inner.clone();
    let observation = async move {
        let activity = (owner.inspect)().await.unwrap_or(Activity {
            state: ActivityState::Unknown,
            revision: 0,
        });
        let expired = {
            let mut state = owner.state.lock().unwrap();
            if state.disposed || state.closing || !state.holders.is_empty() || epoch != state.epoch
            {
                false
            } else if activity.state != ActivityState::Idle {
                state.idle = None;
                false
            } else {
                let now = Instant::now();
                let fresh = match &state.idle {
                    Some(idle) => {
                        idle.revision != activity.revision
                            || now.duration_since(idle.observed_at) > owner.policy.poll_interval * 2
                    }
                    None => true,
                };
                if fresh {
                    state.idle = Some(Idle {
                        since: now,
                        revision: activity.revision,
                        observed_at: now,
                    });
                } else if let Some(idle) = &mut state.idle {
                    idle.observed_at = now;
                }
                state.idle.as_ref().is_some_and(|idle| {
                    now.duration_since(idle.since) >= owner.policy.unattended_timeout
                })
            }
        };
        if expired && let Err(error) = close(&owner).await {
            (owner.failed)(error);
        }
        let (closing, rerun) = {
            let mut state = owner.state.lock().unwrap();
            state.observation = None;
            (state.closing, std::mem::take(&mut state.rerun))
        };
        if !closing {
            schedule(
                &owner,
                if rerun {
                    Duration::ZERO
                } else {
                    owner.policy.poll_interval
                },
            );
        }
    }
    .boxed()
    .shared();
    state.observation = Some(observation.clone());
    drop(state);
    tokio::spawn(observation);
}
