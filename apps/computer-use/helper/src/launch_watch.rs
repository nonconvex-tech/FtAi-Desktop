//! 小程序启动的应用：记下启动的进展，并在后台盯着它，直到不用再管。与平台无关。
//!
//! 请求只等一小段（`Limits::launch_wait`）就回。窗口什么时候出现、应用有没有跳到前台，都由这里的
//! 后台线程看。它们不拿串行锁，不会挡住别的请求。
//!
//! 分两个线程，因为快慢不同：看前台每个轮询周期都要按时做；读窗口要跨进程问正在启动的应用，
//! 一次可能卡 1 秒（AX 调用的超时）。放在一起的话，窗口出现时目标跳上来，要等这次问完才还得回去。
//!
//! 看前台分快慢两档：每 `Limits::launch_front_check` 同步问一次前台进程
//! （`System::frontmost_app_now`，几微秒），前台一变就当场观察、该还就还；前台没变时按
//! `Limits::focus_poll` 观察。只按 `focus_poll` 看的话，目标跳上来要几百毫秒才还回去，用户看得见
//! 一闪（11-16 实机：Cherry Studio 在前台停了约 230 毫秒，慢在发现，还前台的请求当场生效）。
//!
//! 剩下挡不住的：前台当场还回去之后，目标自己晚一步处理那次激活，仍可能把窗口叠到最上层，原来的
//! 应用过 59～247 毫秒才盖回去（11-16 实机，6 次里 3 次）。还完前台再对用户窗口做 AXRaise 试过，更糟；
//! 要拦住得在系统层面拦激活，只能用私有接口，没做。

use crate::config::Limits;
use crate::conversation::Conversation;
use crate::focus_guard::{FocusGuard, FocusGuardPolicy, FocusObservation, FrontApp};
use crate::service::loggable_bundle;
use crate::system::System;
use cu_protocol::FocusStolen;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

/// 一次启动的进展。请求线程与后台线程共用。
pub(crate) struct Launch {
    bundle_id: String,
    /// 发起启动的对话：启动耗时、启动期间应用抢了前台，只回报给它。
    conversation: Conversation,
    started: Instant,
    /// 从发起启动算，最多盯多久（`Limits::launch_watch`）。
    watch_for: Duration,
    /// 窗口出现之后再盯多久（`Limits::focus_watch_after_window`）。
    after_window: Duration,
    progress: Mutex<Progress>,
    window_seen: Condvar,
    stopped: AtomicBool,
    /// 盯前台的线程已经结束（应用退出、还的次数用完、到了时限）。
    foreground_done: AtomicBool,
}

#[derive(Default)]
struct Progress {
    /// 见过的进程号。只记第一个：进程换了就不是这次启动了。
    pid: Option<i32>,
    first_window_at: Option<Instant>,
    launched_reported: bool,
    /// 等下一次 `app.state` 回报的前台被抢。又被抢就覆盖，只报最新的结果。
    focus_stolen: Option<FocusStolen>,
}

impl Launch {
    pub(crate) fn new(
        bundle_id: &str,
        conversation: &Conversation,
        limits: &Limits,
    ) -> Arc<Launch> {
        Arc::new(Launch {
            bundle_id: bundle_id.to_string(),
            conversation: conversation.clone(),
            started: Instant::now(),
            watch_for: limits.launch_watch,
            after_window: limits.focus_watch_after_window,
            progress: Mutex::new(Progress::default()),
            window_seen: Condvar::new(),
            stopped: AtomicBool::new(false),
            foreground_done: AtomicBool::new(false),
        })
    }

    pub(crate) fn conversation(&self) -> &Conversation {
        &self.conversation
    }

    /// 启动监视在 `now` 还盯不盯前台。到了时限就不算：线程要过一个轮询周期才发现，这之间跳上来的它不会还。
    pub(crate) fn watching(&self, now: Instant) -> bool {
        if self.is_stopped() || self.foreground_done.load(Ordering::SeqCst) {
            return false;
        }
        let until = self.started + self.watch_for;
        let until = match self.first_window_at() {
            Some(at) => until.min(at + self.after_window),
            None => until,
        };
        now < until
    }

    /// `front` 是不是这次启动的应用：按包名认；没有包名的按进程号认（见 `recognize_target`）。
    pub(crate) fn is_target(&self, front: &FrontApp) -> bool {
        front.is_app(&self.bundle_id)
            || (front.bundle_id.is_none() && self.pid() == Some(front.pid))
    }

    pub(crate) fn started(&self) -> Instant {
        self.started
    }

    pub(crate) fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    pub(crate) fn pid(&self) -> Option<i32> {
        self.lock().pid
    }

    pub(crate) fn note_pid(&self, pid: i32) {
        self.lock().pid.get_or_insert(pid);
    }

    /// 记下窗口首次出现的时刻。后台线程和请求都可能先看到，以先看到的为准。
    pub(crate) fn note_window(&self, at: Instant) {
        self.lock().first_window_at.get_or_insert(at);
        self.window_seen.notify_all();
    }

    pub(crate) fn first_window_at(&self) -> Option<Instant> {
        self.lock().first_window_at
    }

    /// 等窗口首次出现，最多等到 `until`。
    pub(crate) fn wait_for_window(&self, until: Instant) {
        let mut progress = self.lock();
        while progress.first_window_at.is_none() && !self.is_stopped() {
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return;
            }
            progress = self
                .window_seen
                .wait_timeout(progress, remaining)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    /// 不用再盯这次启动了（启动失败、应用退出后又要重新启动）。
    pub(crate) fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.window_seen.notify_all();
    }

    /// 取走成功的 `app.state` 要回报的内容：启动耗时（窗口出现后只给一次）、前台被抢（每次被抢给一次）。
    pub(crate) fn take_report(&self) -> (Option<u64>, Option<FocusStolen>) {
        let mut progress = self.lock();
        let launched_ms = match progress.first_window_at {
            Some(at) if !progress.launched_reported => {
                progress.launched_reported = true;
                Some(at.saturating_duration_since(self.started).as_millis() as u64)
            }
            _ => None,
        };
        (launched_ms, progress.focus_stolen.take())
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    fn record_stolen(&self, stolen: FocusStolen) {
        self.lock().focus_stolen = Some(stolen);
    }

    fn lock(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 开始盯这次启动。要在发起启动之前调用：第一眼前台就在这里看，目标一跳上来才知道该还给谁。
///
/// `shutdown` 置位后线程在下一个轮询周期结束。收尾不等它们，进程退出时它们随之结束。
///
/// `grabbing` 置位期间（动作正在短抢前台）不看前台：那时目标在前台是自己抢的，还回去会把抢到
/// 一半的前台夺走；抢的若是别的应用，也不能把它记成「最近在用的应用」。
pub(crate) fn watch<S: System>(
    system: &Arc<S>,
    launch: &Arc<Launch>,
    limits: &Limits,
    shutdown: &Arc<AtomicBool>,
    grabbing: &Arc<AtomicBool>,
) {
    let policy = FocusGuardPolicy {
        max_restores: limits.focus_max_restores,
    };
    let mut guard = FocusGuard::new(&launch.bundle_id, policy, launch.started + launch.watch_for);
    let mut last_front = system.frontmost_app_now();
    look_at_foreground(system.as_ref(), launch, &mut guard, last_front.as_ref());

    let poll = limits.focus_poll;
    let check = limits.launch_front_check;
    let keep_going = {
        let launch = Arc::clone(launch);
        let shutdown = Arc::clone(shutdown);
        move || !launch.is_stopped() && !shutdown.load(Ordering::SeqCst)
    };

    let foreground = {
        let (system, launch, keep_going, grabbing) = (
            Arc::clone(system),
            Arc::clone(launch),
            keep_going.clone(),
            Arc::clone(grabbing),
        );
        move || {
            let mut last_look = Instant::now();
            // 睡醒先看还要不要盯：退出已经开始了，就不能再去动别人的前台。
            loop {
                thread::sleep(check);
                if !keep_going() {
                    return;
                }
                if grabbing.load(Ordering::SeqCst) {
                    continue;
                }
                // 前台没变就不观察，等到 `focus_poll` 再看：时限、目标退出靠这一档发现；目标占着
                // 前台还不回去时，也按这个周期再还。不能每次检查都还：还前台的请求要几毫秒到几十毫秒
                // 才生效，这期间每次检查都看到目标还在前台，每次都还会把次数上限一下用光。
                let front = system.frontmost_app_now();
                if front == last_front && last_look.elapsed() < poll {
                    continue;
                }
                last_front = front;
                last_look = Instant::now();
                if look_at_foreground(system.as_ref(), &launch, &mut guard, last_front.as_ref()) {
                    launch.foreground_done.store(true, Ordering::SeqCst);
                    return;
                }
            }
        }
    };
    let give_up_after = launch.watch_for;
    let windows = {
        let (system, launch) = (Arc::clone(system), Arc::clone(launch));
        move || {
            while keep_going() && launch.elapsed() < give_up_after {
                if look_for_window(system.as_ref(), &launch) {
                    return;
                }
                thread::sleep(poll);
            }
        }
    };
    // 起不来也不影响请求：请求自己还会读窗口，只是前台被抢时没人还，那就不能再算它在盯。
    if !spawn("launch-foreground", foreground) {
        launch.foreground_done.store(true, Ordering::SeqCst);
    }
    spawn("launch-windows", windows);
}

/// 起一个线程，返回起没起来。
fn spawn(name: &str, body: impl FnOnce() + Send + 'static) -> bool {
    match thread::Builder::new().name(name.to_string()).spawn(body) {
        Ok(_) => true,
        Err(e) => {
            log::warn!("cannot start {name}: {e}");
            false
        }
    }
}

/// 按刚查到的前台 `front` 观察一次，该还就还。返回 `true` 表示不用再盯了。
fn look_at_foreground<S: System>(
    system: &S,
    launch: &Launch,
    guard: &mut FocusGuard,
    front: Option<&FrontApp>,
) -> bool {
    if let Some(at) = launch.first_window_at() {
        guard.stop_at(at + launch.after_window);
    }
    let front = front.map(|front| recognize_target(front, launch));
    let front = front.as_ref();
    // 目标在前台时显然在运行，不先查运行中的应用就观察：那一步要遍历 NSWorkspace 的应用列表，
    // 实机上目标刚跳上来的那一刻要 46～76 毫秒（平时 2～9 毫秒），还前台会跟着晚这么久。
    let front_is_target = front.is_some_and(|front| front.is_app(&launch.bundle_id));
    let target_running = match front {
        Some(front) if front_is_target => {
            launch.note_pid(front.pid);
            true
        }
        _ => {
            let running = system.running_app(&launch.bundle_id);
            if let Some(app) = &running {
                launch.note_pid(app.pid);
            }
            running.is_some()
        }
    };
    let verdict = guard.observe(FocusObservation {
        now: Instant::now(),
        front,
        target_running,
    });
    if let Some(pid) = verdict.restore_to {
        // 还不成下一轮还会看到目标在前台，接着还，到次数上限为止。这里只记日志。
        if let Err(error) = system.activate_app(pid) {
            log::warn!("cannot give the foreground back to pid {pid}: {error:?}");
        }
    }
    if let Some(stolen) = verdict.stolen {
        log::info!(
            "foreground taken by {} during launch; restore_to={:?}",
            loggable_bundle(&stolen.by),
            verdict.restore_to
        );
        launch.record_stolen(stolen);
    }
    if let Some(end) = verdict.ended {
        log::info!(
            "stopped watching the foreground of {}: {end:?}",
            loggable_bundle(&launch.bundle_id)
        );
        return true;
    }
    false
}

/// 没有包名、进程号却是这次启动的目标的前台，补上目标的包名。
///
/// 冷启动的进程会在 LaunchServices 登记好之前就成为前台，同步查询这时只查得到进程号（11-16 实机）。
/// 交给守卫的话它不算目标，会被记成该还给的应用；包名一查到，前台就被「还」给目标自己，一直还到
/// 次数用完（实机复现过两次）。macOS 的实现已经尽量认包名、认不出就不报这个进程，这里再兜一层：
/// 不依赖平台实现，假系统也测得到。
fn recognize_target(front: &FrontApp, launch: &Launch) -> FrontApp {
    if front.bundle_id.is_none() && launch.pid() == Some(front.pid) {
        return FrontApp {
            pid: front.pid,
            bundle_id: Some(launch.bundle_id.clone()),
        };
    }
    front.clone()
}

/// 看窗口出来没有。返回 `true` 表示不用再看了：窗口出来了，或进程退出了。
fn look_for_window<S: System>(system: &S, launch: &Launch) -> bool {
    if launch.first_window_at().is_some() {
        return true;
    }
    let Some(app) = system.running_app(&launch.bundle_id) else {
        return launch.pid().is_some();
    };
    launch.note_pid(app.pid);
    // 读窗口出错不算什么：应用还在启动时 AX 可能答不上来，下一轮再问。
    let seen = system
        .windows(app.pid)
        .is_ok_and(|windows| !windows.is_empty());
    if seen {
        launch.note_window(Instant::now());
    }
    seen
}
