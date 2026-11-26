//! 宿主的分级：宿主是常驻的后台服务，没有客户端（桌面端主进程、外部入口；手机远程
//! 控制不算）连着时，会自己找活干的插件停下来，服务本体留着。只给核心插件用，不进 TS 插件的服务表。
//!
//! - [`Tier::Attended`]：有客户端连着，一切照常；
//! - [`Tier::Draining`]：客户端都走了，还有轮次在跑：等它们跑完。不再从外面接活（定时任务、远程控制等停下），
//!   轮次要用的（MCP 服务器）留着；
//! - [`Tier::Idle`]：没有客户端，也没有轮次在跑：轮次要用的也停下。
//!
//! 由宿主提供并维护（crates/host 的 tier.rs）；插件经 [`subscribe`] 订阅，按 [`Tier::attended`] 或 [`Tier::awake`] 启停自己的
//! 后台活动。宿主没提供（测试、只有部分插件的组合）时一直是 Attended，插件照旧运行。
//!
//! 核心插件可以经 [`hold`] 让宿主没有客户端时也按 Attended 运行，拿着的 [`Hold`] 丢掉为止：命令行安装的宿主开着远程控制时
//! 由远程控制拿着（无人值守，手机就是来用的人）。

use std::sync::{Arc, Weak};

use ftai_framework::{Context, ServiceKey};
use serde::Serialize;
use tokio::sync::watch;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Tier {
    Attended,
    Draining,
    Idle,
}

impl Tier {
    /// 有客户端连着：从外面接活的插件（定时任务、远程控制等）照常。
    pub fn attended(self) -> bool {
        self == Tier::Attended
    }

    /// 有客户端连着或还有轮次在跑：轮次要用的（MCP 服务器）留着。
    pub fn awake(self) -> bool {
        self != Tier::Idle
    }
}

pub struct Presence {
    tier: watch::Sender<Tier>,
    /// 拿着的 [`Hold`] 数。
    holds: watch::Sender<usize>,
}

impl Presence {
    /// 宿主刚起来时还没有客户端连上。
    pub fn new() -> Presence {
        Presence {
            tier: watch::Sender::new(Tier::Idle),
            holds: watch::Sender::new(0),
        }
    }

    /// 有没有插件拿着（[`hold`]）：有就和有客户端连着一样是 Attended。
    pub fn held(&self) -> bool {
        *self.holds.borrow() > 0
    }

    /// 拿着的数目变了时通知，宿主据此重新定分级。
    pub fn holds(&self) -> watch::Receiver<usize> {
        self.holds.subscribe()
    }

    pub fn tier(&self) -> Tier {
        *self.tier.borrow()
    }

    /// 只由宿主调用。分级变了时返回 true。
    pub fn set(&self, tier: Tier) -> bool {
        self.tier.send_if_modified(|current| {
            let changed = *current != tier;
            *current = tier;
            changed
        })
    }

    pub fn subscribe(&self) -> watch::Receiver<Tier> {
        self.tier.subscribe()
    }
}

impl Default for Presence {
    fn default() -> Presence {
        Presence::new()
    }
}

pub const PRESENCE: ServiceKey<Presence> = ServiceKey::new("presence");

/// 让宿主没有客户端时也按 Attended 运行，丢掉为止（见模块说明）。宿主退出、分级不再维护时丢掉也无妨。
pub struct Hold {
    presence: Weak<Presence>,
}

impl Drop for Hold {
    fn drop(&mut self) {
        if let Some(presence) = self.presence.upgrade() {
            presence.holds.send_modify(|holds| *holds -= 1);
        }
    }
}

/// 拿一份 [`Hold`]。宿主没提供分级时一直是 Attended，不用拿，返回 None。
pub fn hold(ctx: &Context) -> Option<Hold> {
    let presence = ctx.get(PRESENCE)?;
    presence.holds.send_modify(|holds| *holds += 1);
    Some(Hold {
        presence: Arc::downgrade(&presence),
    })
}

/// 订阅宿主的分级。宿主没提供时一直是 Attended（[`constant`]）。
pub fn subscribe(ctx: &Context) -> watch::Receiver<Tier> {
    match ctx.get(PRESENCE) {
        Some(presence) => presence.subscribe(),
        None => constant(Tier::Attended),
    }
}

/// 此刻的分级：插件起来时据此定初值，免得先起后停（[`follow`] 的第一次调用随后才到）。
pub fn current(ctx: &Context) -> Tier {
    *subscribe(ctx).borrow()
}

/// 不会再变的分级（发送端已丢掉：`changed()` 立即出错，[`wait_for`] 照当前值答）。宿主没提供时与测试用。
pub fn constant(tier: Tier) -> watch::Receiver<Tier> {
    watch::channel(tier).1
}

/// 等到 `pred` 成立。分级不会再变（宿主没提供，或宿主正在退出）而当前又不成立时一直等下去。
pub async fn wait_for(tiers: &mut watch::Receiver<Tier>, pred: impl FnMut(&Tier) -> bool) {
    if tiers.wait_for(pred).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// 在 `ctx` 上跟随分级：先按当前的调一次 `apply`，之后 `pick` 的结果变了才再调（如只关心 [`Tier::attended`] 时，
/// Draining 与 Idle 之间的切换不调）。`apply` 依次执行，上一次做完才做下一次。随 `ctx` 撤销停止跟随。
pub fn follow<F, Fut>(ctx: &Context, pick: fn(Tier) -> bool, apply: F)
where
    F: Fn(bool) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut tiers = subscribe(ctx);
    let apply = Arc::new(apply);
    ctx.spawn(async move {
        let mut last = None;
        loop {
            let now = pick(*tiers.borrow_and_update());
            if last != Some(now) {
                last = Some(now);
                apply(now).await;
            }
            if tiers.changed().await.is_err() {
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiers_tell_what_keeps_running() {
        assert!(Tier::Attended.attended() && Tier::Attended.awake());
        assert!(!Tier::Draining.attended() && Tier::Draining.awake());
        assert!(!Tier::Idle.attended() && !Tier::Idle.awake());
        let presence = Presence::new();
        assert_eq!(presence.tier(), Tier::Idle);
        assert!(presence.set(Tier::Attended));
        assert!(!presence.set(Tier::Attended));
    }

    /// 拿着的丢光了才不再算。
    #[test]
    fn holds_count_until_all_are_dropped() {
        let app = ftai_framework::App::new();
        assert!(hold(&app.context()).is_none(), "without presence");
        let presence = Arc::new(Presence::new());
        app.context().provide(PRESENCE, presence.clone()).unwrap();
        let (first, second) = (hold(&app.context()), hold(&app.context()));
        assert!(presence.held());
        drop(first);
        assert!(presence.held());
        drop(second);
        assert!(!presence.held());
    }

    /// 只在挑出的条件变了时调用；宿主没提供时按 Attended 调一次。
    #[tokio::test]
    async fn following_calls_on_changes_of_the_picked_condition() {
        let app = ftai_framework::App::new();
        let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = |calls: &Arc<std::sync::Mutex<Vec<bool>>>| {
            let calls = calls.clone();
            move |now: bool| {
                calls.lock().unwrap().push(now);
                async {}
            }
        };
        follow(&app.context(), Tier::attended, record(&calls));
        tokio::task::yield_now().await;
        assert_eq!(*calls.lock().unwrap(), [true]);

        let presence = Arc::new(Presence::new());
        let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let ctx = app.context().child("follower");
        ctx.provide(PRESENCE, presence.clone()).unwrap();
        follow(&ctx, Tier::attended, record(&calls));
        let settle = || async {
            for _ in 0..10 {
                tokio::task::yield_now().await;
            }
        };
        settle().await;
        for tier in [Tier::Attended, Tier::Draining, Tier::Idle, Tier::Attended] {
            presence.set(tier);
            settle().await;
        }
        assert_eq!(*calls.lock().unwrap(), [false, true, false, true]);
    }
}
