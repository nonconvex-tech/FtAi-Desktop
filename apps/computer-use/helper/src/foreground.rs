//! 自动短抢前台留在后台跑的两样东西：暂扣的看门狗、动作之后的善后。与平台无关，用假系统测。
//!
//! - 看门狗（`Hold`）：短抢前台时暂扣用户的键鼠，最多扣 `Limits::foreground_hold`。时限由这里的
//!   线程自己计，到点就放行、还前台，不等请求线程：请求线程可能正卡在一次 AX 调用或一次拖拽里。
//! - 善后（`Aftercare`）：写动作结束后盯 `Limits::focus_watch_after_action`，目标自己跳到前台、或别的
//!   应用被这次动作带到前台（如天气 App 把网页交给浏览器）就还给动作前的前台；期间有新应用启动时
//!   延长到 `Limits::focus_watch_after_launch`（冷启动的浏览器几秒后才出窗口）。结果留给这个应用的
//!   下一次 `app.state` 或下一个动作，谁先到谁拿。
//!
//! 两者都不拿服务的串行锁：拿了就会被正在处理的请求挡住，时限和「约 0.1 秒内还回去」都保证不了。

use crate::config::Limits;
use crate::focus_guard::{FocusGuard, FocusGuardPolicy, FocusObservation, FrontApp, user_switched};
use crate::service::loggable_bundle;
use crate::system::System;
use cu_protocol::FocusStolen;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

// ---------- 暂扣的看门狗 ----------

/// 一次暂扣。请求线程、看门狗、退出收尾三方都可能来结束它，谁先到谁做，只做一次。
pub(crate) struct Hold {
    state: Mutex<HoldState>,
    ended: Condvar,
    deadline: Instant,
    /// 暂扣前用户在用的前台应用：强制放行时把前台还给它。读不到为 `None`，那时只放行不还。
    user_front: Option<FrontApp>,
}

#[derive(Default)]
struct HoldState {
    /// 已经结束（正常收尾或强制放行）。
    done: bool,
}

impl Hold {
    /// 暂扣已经开始（`System::hold_input` 成功）之后调用：记下截止时刻，起看门狗。
    ///
    /// 看门狗线程起不来时只记日志：请求线程收尾时照样会放行，只是失去了「卡住也到点放行」这层保护。
    pub(crate) fn start<S: System>(
        system: &Arc<S>,
        user_front: Option<FrontApp>,
        limit: Duration,
    ) -> Arc<Hold> {
        let hold = Arc::new(Hold {
            state: Mutex::new(HoldState::default()),
            ended: Condvar::new(),
            deadline: Instant::now() + limit,
            user_front,
        });
        let watchdog = {
            let (system, hold) = (Arc::clone(system), Arc::clone(&hold));
            move || hold.watch(system.as_ref())
        };
        if let Err(e) = thread::Builder::new()
            .name("foreground-hold-watchdog".to_string())
            .spawn(watchdog)
        {
            log::warn!("cannot start the hold watchdog: {e}");
        }
        hold
    }

    pub(crate) fn deadline(&self) -> Instant {
        self.deadline
    }

    /// 请求线程正常收尾：认领成功返回 `true`，之后由请求线程自己还前台、放行。
    /// 返回 `false` 表示看门狗或退出收尾已经强制放行过，请求线程不要再碰前台。
    pub(crate) fn finish(&self) -> bool {
        let mut state = self.lock();
        if state.done {
            return false;
        }
        state.done = true;
        self.ended.notify_all();
        true
    }

    /// 强制放行：先放开暂扣的键鼠，再把前台还给用户。已经结束过就什么都不做。
    ///
    /// 顺序是先放行：键鼠被扣着是用户直接感受到的卡死，还前台慢一点只是多闪一下。
    pub(crate) fn force<S: System>(&self, system: &S) {
        {
            let mut state = self.lock();
            if state.done {
                return;
            }
            state.done = true;
            self.ended.notify_all();
        }
        system.release_input();
        if let Some(front) = &self.user_front
            && let Err(error) = system.activate_app(front.pid)
        {
            log::warn!(
                "cannot give the foreground back to pid {} after a forced release: {error:?}",
                front.pid
            );
        }
    }

    /// 看门狗：等到截止时刻还没结束就强制放行。
    fn watch<S: System>(&self, system: &S) {
        {
            let mut state = self.lock();
            while !state.done {
                let remaining = self.deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                state = self
                    .ended
                    .wait_timeout(state, remaining)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
            if state.done {
                return;
            }
        }
        log::warn!(
            "foreground hold reached its limit; releasing input and giving the foreground back"
        );
        self.force(system);
    }

    fn lock(&self) -> MutexGuard<'_, HoldState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

// ---------- 动作之后的善后 ----------

/// 各应用的善后：盯守线程的停止开关，以及等着回报的被抢结果。键是小写的包名。
#[derive(Default)]
pub(crate) struct Aftercare {
    /// 等下一次 `app.state` 或动作回报的被抢结果。又被抢就覆盖：反复被抢只回报最新一次。
    reports: Mutex<HashMap<String, FocusStolen>>,
    /// 正在盯的线程的停止开关。同一个应用只留最近一个动作的盯守。
    watches: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Aftercare {
    /// 取走这个应用等着回报的被抢结果，只报一次。
    pub(crate) fn take(&self, bundle_id: &str) -> Option<FocusStolen> {
        lock(&self.reports).remove(&bundle_id.to_lowercase())
    }

    /// 停掉所有正在盯的善后（各个应用的）。用户点画中画的卡片切前台（`app.focus`）之前调：那次切换是用户自己的，
    /// 不能被上一个动作的善后当成「目标应用抢了前台」切回去。线程在下一次醒来时看到开关就退出；
    /// 已经记下、等着回报给模型的被抢结果不动。
    pub(crate) fn stop_all(&self) {
        for (_, stop) in lock(&self.watches).drain() {
            stop.store(true, Ordering::SeqCst);
        }
    }

    fn record(&self, bundle_id: &str, stolen: FocusStolen) {
        lock(&self.reports).insert(bundle_id.to_lowercase(), stolen);
    }

    /// 开始盯这次动作之后的前台，替掉这个应用之前的盯守。`user_front` 是动作开始前用户的前台：
    /// 目标在动作还没返回时就跳上来，也知道该还给谁。
    ///
    /// 只替同一个应用的：两次盯守同时还同一个目标，会对同一次跳上来各还一次、各占一次次数。
    /// `grabbing` 置位期间（正在短抢前台，可能是别的应用）不看前台：那时目标在前台是自己抢的，
    /// 别的应用的盯守看到也不能把它记成「最近在用的应用」。
    pub(crate) fn watch<S: System>(
        self: &Arc<Self>,
        system: &Arc<S>,
        bundle_id: &str,
        user_front: Option<&FrontApp>,
        running_before: &HashSet<i32>,
        limits: &Limits,
        shutdown: &Arc<AtomicBool>,
        grabbing: &Arc<AtomicBool>,
    ) {
        let stop = Arc::new(AtomicBool::new(false));
        if let Some(previous) =
            lock(&self.watches).insert(bundle_id.to_lowercase(), Arc::clone(&stop))
        {
            previous.store(true, Ordering::SeqCst);
        }
        let policy = FocusGuardPolicy {
            max_restores: limits.focus_max_restores,
        };
        let mut guard = FocusGuard::new(
            bundle_id,
            policy,
            Instant::now() + limits.focus_watch_after_action,
        );
        if let Some(front) = user_front {
            guard.remember_front(front);
        }
        let mut launches = LaunchExtension::new(
            running_before.clone(),
            Instant::now() + limits.focus_watch_after_launch,
        );
        let poll = limits.focus_poll;
        let (aftercare, system, shutdown, grabbing) = (
            Arc::clone(self),
            Arc::clone(system),
            Arc::clone(shutdown),
            Arc::clone(grabbing),
        );
        let bundle_id = bundle_id.to_string();
        // 第一眼在回复之前、就在请求线程里看：目标在动作中途就跳上来了的话，这一眼马上还回去，
        // 不用等线程起来。
        // 诊断「用户点击仍被还原」：左键的判定在 resolver 线程里异步回填，这一眼可能抢在
        // 回填之前看到 `left_down=None`、判成「用户没切」。时刻与信号状态打出来，与
        // `left down ... judged at` 那一行对照即可确认是不是这个竞态。
        log::info!(
            "aftercare first look at {:?}: left_down={:?}",
            Instant::now(),
            system.switch_signals().left_down
        );
        launches.check(system.as_ref(), &mut guard);
        if aftercare.look(system.as_ref(), &bundle_id, &mut guard, &grabbing) {
            return;
        }
        let body = move || {
            loop {
                thread::sleep(poll);
                if stop.load(Ordering::SeqCst) || shutdown.load(Ordering::SeqCst) {
                    return;
                }
                launches.check(system.as_ref(), &mut guard);
                if !grabbing.load(Ordering::SeqCst)
                    && aftercare.look(system.as_ref(), &bundle_id, &mut guard, &grabbing)
                {
                    return;
                }
            }
        };
        // 起不来不影响这次动作：只是目标跳上来时没人还。
        if let Err(e) = thread::Builder::new()
            .name("aftercare-foreground".to_string())
            .spawn(body)
        {
            log::warn!("cannot start the aftercare watch: {e}");
        }
    }

    /// 看一眼前台，该还就还。返回 `true` 表示不用再盯了。
    fn look<S: System>(
        &self,
        system: &S,
        bundle_id: &str,
        guard: &mut FocusGuard,
        grabbing: &AtomicBool,
    ) -> bool {
        let running = system.running_app(bundle_id).is_some();
        let front = system.frontmost_app();
        let now = Instant::now();
        // 按此刻在前台的那个应用判断是不是用户自己切的：目标在前台时就是目标（与原来一样），
        // 第三个应用在前台时看用户是不是点了它的窗口、程序坞或按过 Cmd-Tab。
        let switched = front
            .as_ref()
            .is_some_and(|front| user_switched(&system.switch_signals(), front.pid, now));
        let verdict = guard.observe_with_user(
            FocusObservation {
                now,
                front: front.as_ref(),
                target_running: running,
            },
            switched,
        );
        // 先记结果再还：还前台之后马上来的请求要能拿到这次回报。
        if let Some(stolen) = verdict.stolen {
            log::info!(
                "foreground taken by {} after an action (other app: {}); restore_to={:?}",
                loggable_bundle(&stolen.by),
                stolen.other_app,
                verdict.restore_to
            );
            self.record(bundle_id, stolen);
        }
        // 看前台与这里之间刚开始短抢前台的话，目标在前台是自己抢的：不还，免得把抢到一半的前台夺回去。
        if let Some(pid) = verdict.restore_to
            && !grabbing.load(Ordering::SeqCst)
            && let Err(error) = system.activate_app(pid)
        {
            log::warn!("cannot give the foreground back to pid {pid}: {error:?}");
        }
        if let Some(end) = verdict.ended {
            log::info!(
                "stopped the aftercare of {}: {end:?}",
                loggable_bundle(bundle_id)
            );
            return true;
        }
        false
    }
}

/// 善后期间有没有新应用启动：比照动作开始前在运行的普通应用（`Act::running_before`），出现了新的进程
/// 就把善后延长一次。
///
/// 被操作的应用把网页、文件交给另一个应用时，那个应用常常是冷启动的（实测 Chrome 从启动到窗口出现
/// 0.8～6.8 秒），原来 3 秒的善后等不到它跳上来。只认程序坞里有图标的普通应用（`running_apps`），
/// 后台进程与各类 Helper 起起落落不算。
struct LaunchExtension {
    before: HashSet<i32>,
    until: Instant,
    done: bool,
}

impl LaunchExtension {
    fn new(before: HashSet<i32>, until: Instant) -> LaunchExtension {
        LaunchExtension {
            before,
            until,
            done: false,
        }
    }

    fn check<S: System>(&mut self, system: &S, guard: &mut FocusGuard) {
        if self.done {
            return;
        }
        let launched = system
            .running_apps()
            .iter()
            .find(|app| !self.before.contains(&app.pid))
            .map(|app| app.bundle_id.clone());
        if let Some(bundle_id) = launched {
            log::info!(
                "{} launched after an action; keep watching the foreground",
                loggable_bundle(&bundle_id)
            );
            guard.extend_to(self.until);
            self.done = true;
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}
