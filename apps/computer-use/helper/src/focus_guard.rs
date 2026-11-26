//! 盯前台：一个应用不请自来地跳到前台时，决定要不要把前台还回去。只有判断，不碰系统，与平台无关。
//!
//! 调用方定期把观察到的东西喂进来（前台、时间、目标还在不在），这里回答还给谁、要不要结束。
//! 自动启动应用时用它。目标和时限都由调用方给，这里不知道「启动」，点击之后的善后也能用。
//!
//! 启动时（`observe`）目标跳上来一律还，不分是用户自己切的还是目标自己跳的：
//! 输入监视连移动鼠标、滚动都算操作，用户在用电脑时几乎总是「刚操作过」，拿它当判据就基本都不还了。
//! 代价是盯守期间用户主动切到目标也会被切回，最多 `max_restores` 次。
//!
//! 动作之后的善后（`observe_with_user`）只认两种「用户自己切」的信号：目标变成前台前 1 秒内
//! 鼠标左键按在目标的窗口或程序坞上，或松开过 Cmd（Cmd-Tab）。打字、移动鼠标、滚动都不算。
//!
//! 善后还管「第三个应用」：动作之后跳到前台的应用既不是目标、也不是动作前用户的前台
//! （`remember_front` 记下的），用户又没有按上面的信号自己切过去，就当它是被这次动作带起来的
//! （比如天气 App 把预警网页交给浏览器），同样还给动作前的前台，回报里标明是别的应用。
//! 启动盯守不记动作前的前台，不管第三个应用：启动要好几秒，用户这期间切去别的应用是常事。

use crate::system::USER_ACTIVE_SECONDS;
use cu_protocol::FocusStolen;
use std::time::Instant;

/// 鼠标左键按下时光标下面是谁。由平台的输入监视在按下那一刻判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PointerOwner {
    /// 某个进程的窗口。
    App(i32),
    /// 程序坞。
    Dock,
    /// 判断不了（桌面、菜单栏、读不到窗口归属）。
    Unknown,
}

/// 输入监视记下的「用户自己切应用」的信号，各只留最近一次。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SwitchSignals {
    /// 最近一次鼠标左键按下：时刻，光标下是谁。
    pub left_down: Option<(Instant, PointerOwner)>,
    /// 最近一次松开 Cmd 的时刻（Cmd-Tab 切应用以松开 Cmd 收尾）。
    pub cmd_up: Option<Instant>,
}

/// 目标在 `now` 跳到前台，算不算用户自己切过去的。
///
/// `now` 之前 `USER_ACTIVE_SECONDS` 秒内满足任一条就算：① 鼠标左键按在目标（`target_pid`）的窗口
/// 或程序坞上；② 松开过 Cmd。其余一律不算，包括打字、移动鼠标、滚动，以及左键按在别的应用上。
pub fn user_switched(signals: &SwitchSignals, target_pid: i32, now: Instant) -> bool {
    // 信号的时刻晚于 `now`（监视线程刚记下）按「就在刚才」算：饱和减法得 0。
    let recent =
        |at: Instant| now.saturating_duration_since(at).as_secs_f64() <= USER_ACTIVE_SECONDS;
    // 判断不了光标下是谁（`Unknown`）不算：宁可还回去，也不把目标自己跳上来当成用户切的。
    let clicked_target = signals.left_down.is_some_and(|(at, owner)| {
        let on_target = owner == PointerOwner::Dock || owner == PointerOwner::App(target_pid);
        on_target && recent(at)
    });
    let released_cmd = signals.cmd_up.is_some_and(recent);
    clicked_target || released_cmd
}

/// 判断用到的几个数。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FocusGuardPolicy {
    /// 一次盯守最多还几次前台，再跳就不还了。
    pub max_restores: u32,
}

/// 此刻的前台应用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontApp {
    pub pid: i32,
    /// 没有包名的应用（未打包的程序）也可能在前台，它不会是目标，但可以还给它。
    pub bundle_id: Option<String>,
}

impl FrontApp {
    /// 是不是包名为 `bundle_id` 的应用（不区分大小写）。没有包名的一律不是。
    pub fn is_app(&self, bundle_id: &str) -> bool {
        self.bundle_id
            .as_deref()
            .is_some_and(|own| own.eq_ignore_ascii_case(bundle_id))
    }
}

/// 一次观察到的东西。
#[derive(Debug, Clone, Copy)]
pub struct FocusObservation<'a> {
    pub now: Instant,
    /// 读不到前台时为 `None`。
    pub front: Option<&'a FrontApp>,
    /// 目标现在有没有在运行。
    pub target_running: bool,
}

/// 为什么不再盯了。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardEnd {
    /// 到了时限。
    TimeUp,
    /// 目标退出了。
    TargetExited,
    /// 还的次数用完了，再跳也不还。
    GaveUp,
    /// 用户自己切到了目标（只有 `observe_with_user` 会这样结束）：之后不再管，不跟用户抢。
    UserSwitched,
}

/// 观察之后的结论。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FocusVerdict {
    /// 把前台还给这个进程。
    pub restore_to: Option<i32>,
    /// 这一次认定前台被抢走了，要回报给调用方。
    pub stolen: Option<FocusStolen>,
    /// 不再盯了。之后不用再观察。
    pub ended: Option<GuardEnd>,
}

pub struct FocusGuard {
    target_bundle: String,
    policy: FocusGuardPolicy,
    until: Instant,
    /// 最近一个不是目标的前台应用。
    last_other: Option<i32>,
    restores: u32,
    /// 上一次观察时目标就在前台。
    target_in_front: bool,
    /// 见过目标在运行：之后再看不到才算退出，还没起来的不算。
    target_seen: bool,
    ended: Option<GuardEnd>,
    /// 善后：动作开始前用户的前台（可能就是目标）。记了它才认第三个应用跳上来；启动盯守不记。
    user_front: Option<i32>,
    /// 上一次观察到的前台进程：判断第三个应用是不是刚跳上来。
    last_front: Option<i32>,
}

impl FocusGuard {
    pub fn new(target_bundle: &str, policy: FocusGuardPolicy, until: Instant) -> FocusGuard {
        FocusGuard {
            target_bundle: target_bundle.to_string(),
            policy,
            until,
            last_other: None,
            restores: 0,
            target_in_front: false,
            target_seen: false,
            ended: None,
            user_front: None,
            last_front: None,
        }
    }

    /// 记下动作开始前用户的前台：目标跳上来时就还给它。
    ///
    /// 善后要用：目标可能在动作还没返回时就跳上来了，那时第一眼看到的前台已经是目标，光靠
    /// 观察不知道该还给谁。是目标自己的就不记。
    ///
    /// 记下之后也认第三个应用跳上来（见模块说明）。动作前前台就是目标时，目标留在前台是用户自己的
    /// 状态，不算被抢；第三个应用跳上来就还给目标。
    pub fn remember_front(&mut self, front: &FrontApp) {
        self.user_front = Some(front.pid);
        if !self.is_target(front) {
            self.last_other = Some(front.pid);
        }
    }

    /// 把结束时刻延后。比现在的早就不动：只能延长，不能提前（提前用 `stop_at`）。
    pub fn extend_to(&mut self, until: Instant) {
        self.until = self.until.max(until);
    }

    /// 把结束时刻提前。比现在的晚就不动：只能提前，不能延长。
    pub fn stop_at(&mut self, until: Instant) {
        self.until = self.until.min(until);
    }

    pub fn observe(&mut self, observation: FocusObservation<'_>) -> FocusVerdict {
        if let Some(end) = self.ended {
            return ended(end);
        }
        if observation.target_running {
            self.target_seen = true;
        } else if self.target_seen {
            return self.end(GuardEnd::TargetExited);
        }
        if observation.now >= self.until {
            return self.end(GuardEnd::TimeUp);
        }
        let Some(front) = observation.front else {
            return FocusVerdict::default();
        };
        self.last_front = Some(front.pid);
        if !self.is_target(front) {
            self.target_in_front = false;
            if self.is_foreign(front) {
                return self.foreign_in_front(front);
            }
            self.last_other = Some(front.pid);
            return FocusVerdict::default();
        }

        let arrived = !self.target_in_front;
        self.target_in_front = true;
        // 动作前前台就是目标：它留在前台是用户自己的状态，不是跳上来抢的。
        if self.user_front == Some(front.pid) {
            return FocusVerdict::default();
        }

        let by = front
            .bundle_id
            .clone()
            .unwrap_or_else(|| self.target_bundle.clone());
        let Some(restore_to) = self.last_other else {
            // 不知道该还给谁：回报一次。不结束，切走之后就知道了，下次还能还。
            return FocusVerdict {
                stolen: arrived.then_some(FocusStolen {
                    by,
                    restored: false,
                    other_app: false,
                }),
                ..FocusVerdict::default()
            };
        };
        if self.restores >= self.policy.max_restores {
            return FocusVerdict {
                stolen: Some(FocusStolen {
                    by,
                    restored: false,
                    other_app: false,
                }),
                ..self.end(GuardEnd::GaveUp)
            };
        }
        // 没还成的话目标下一轮还在前台，会走到这里接着还，同样占次数：一直还不回去的
        // 不会没完没了，到上限就如实回报没还回去。
        self.restores += 1;
        FocusVerdict {
            restore_to: Some(restore_to),
            stolen: Some(FocusStolen {
                by,
                restored: true,
                other_app: false,
            }),
            ended: None,
        }
    }

    /// 动作之后的善后用：与 `observe` 相同，只是目标刚跳上来时 `user_switched` 为真（见
    /// `user_switched`）就算用户自己切的，不还、不回报被抢，并结束盯守（`GuardEnd::UserSwitched`）。
    pub fn observe_with_user(
        &mut self,
        observation: FocusObservation<'_>,
        user_switched: bool,
    ) -> FocusVerdict {
        // 只在目标「刚跳上来」的那一次认这个信号：目标一直留在前台的后续观察里，信号早已过时，
        // 而那时的去留在跳上来那一刻已经定了（还过了，或者是用户切的、已经结束）。
        // 第三个应用同理：只在它刚换到前台的那一次认（上一眼的前台不是它）。
        let arriving = self.ended.is_none()
            && observation.now < self.until
            && observation.front.is_some_and(|front| {
                if self.is_target(front) {
                    !self.target_in_front && self.user_front != Some(front.pid)
                } else {
                    self.is_foreign(front) && self.last_front != Some(front.pid)
                }
            });
        if arriving && user_switched {
            if let Some(front) = observation.front {
                self.last_front = Some(front.pid);
                self.target_in_front = self.is_target(front);
            }
            return self.end(GuardEnd::UserSwitched);
        }
        self.observe(observation)
    }

    /// 第三个应用：既不是目标，也不是动作前用户的前台。没记过动作前的前台（启动盯守）就一律不算。
    fn is_foreign(&self, front: &FrontApp) -> bool {
        self.user_front.is_some_and(|user| user != front.pid)
    }

    /// 第三个应用在前台：还给动作前的前台，与目标跳上来共用还的次数。没还成的话它下一轮还在前台，
    /// 会走到这里接着还；到上限就如实回报没还回去并结束。
    fn foreign_in_front(&mut self, front: &FrontApp) -> FocusVerdict {
        let Some(restore_to) = self.user_front else {
            return FocusVerdict::default();
        };
        // 没有包名的进程（未打包的程序）也可能被拉起来：回报里写进程号，模型至少知道有别的东西跳上来了。
        let by = front
            .bundle_id
            .clone()
            .unwrap_or_else(|| format!("pid {}", front.pid));
        if self.restores >= self.policy.max_restores {
            return FocusVerdict {
                stolen: Some(FocusStolen {
                    by,
                    restored: false,
                    other_app: true,
                }),
                ..self.end(GuardEnd::GaveUp)
            };
        }
        self.restores += 1;
        FocusVerdict {
            restore_to: Some(restore_to),
            stolen: Some(FocusStolen {
                by,
                restored: true,
                other_app: true,
            }),
            ended: None,
        }
    }

    fn is_target(&self, front: &FrontApp) -> bool {
        front.is_app(&self.target_bundle)
    }

    fn end(&mut self, end: GuardEnd) -> FocusVerdict {
        self.ended = Some(end);
        ended(end)
    }
}

fn ended(end: GuardEnd) -> FocusVerdict {
    FocusVerdict {
        ended: Some(end),
        ..FocusVerdict::default()
    }
}
