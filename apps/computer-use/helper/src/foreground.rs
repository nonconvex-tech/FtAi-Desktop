//! 自动短抢前台留在后台跑的两样东西：暂扣的看门狗、动作之后的善后。与平台无关，用假系统测。
//!
//! - 看门狗（`Hold`）：短抢前台时暂扣用户的键鼠，最多扣 `Limits::foreground_hold`。时限由这里的
//!   线程自己计，到点就放行、还前台，不等请求线程：请求线程可能正卡在一次 AX 调用或一次拖拽里。
//! - 善后（`Aftercare`）：写动作结束后盯 `Limits::focus_watch_after_action`，目标自己跳到前台、或别的
//!   应用被这次动作带到前台（如天气 App 把网页交给浏览器）就还给动作前的前台；期间有新应用启动时
//!   延长到 `Limits::focus_watch_after_launch`（冷启动的浏览器几秒后才出窗口）。结果留给引起它的那个对话
//!   对这个应用的下一次 `app.state` 或下一个动作，谁先到谁拿。几个对话的善后怎么分工见 `Aftercare`。
//!
//! 两者都不拿服务的串行锁：拿了就会被正在处理的请求挡住，时限和「约 0.1 秒内还回去」都保证不了。

use crate::config::Limits;
use crate::conversation::Conversation;
use crate::focus_guard::{
    FocusGuard, FocusGuardPolicy, FocusObservation, FrontApp, user_switched, user_switched_since,
};
use crate::launch_watch::Launch;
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

/// 各个动作的善后：盯守线程的停止开关，以及等着回报的被抢结果。
///
/// 几个对话会同时有善后在盯，分工是：
/// - 自己的目标跳上来，各管各的；同一个应用只留最近一个动作的盯守（不分对话），所以同一个应用先后被两个对话
///   动过，跳上来归后动手的；
/// - 第三个应用只归最近动手的那个对话管（它的几路善后都管，与只有一个对话时一样），别的对话的善后放过它，
///   仍管自己的目标；
/// - 别的对话的善后或启动监视此刻正盯着的应用，对最近动手的对话来说不算第三个应用，同样放过：该还由盯它的
///   那一路还、记在那个对话头上。
///
/// 回报按对话分开记，引起它的对话才取得走。
#[derive(Default)]
pub(crate) struct Aftercare {
    /// 等下一次 `app.state` 或动作回报的被抢结果，键是对话与小写的包名。又被抢就覆盖：反复被抢只回报最新一次。
    ///
    /// 引起它的对话不再来读就一直不取走，小程序闲置退出时才清掉。画中画开着时（长连接）小程序不会闲置退出，
    /// 这些会一直留着；每个对话每个应用最多一条，单条很小，涨不了多少。
    reports: Mutex<HashMap<(Conversation, String), FocusStolen>>,
    duty: Mutex<Duty>,
}

/// 此刻谁在盯什么、谁在动手。各路善后每看一眼都按它判归不归自己管。
#[derive(Default)]
struct Duty {
    /// 正在盯的善后，键是小写的包名。同一个应用只留最近一个动作的盯守。一路善后结束就拿掉自己这一条。
    watches: HashMap<String, Watch>,
    /// 小程序启动、启动监视可能还在盯的应用。加新的时候顺手去掉已经不盯的。
    launches: Vec<Arc<Launch>>,
    /// 正在执行的写动作（写动作是串行的，最多一个）。
    acting: Option<Acting>,
    /// 最近动手的对话：最近一次做成、开始了善后的写动作是它的。没做成的不算：它没有善后，算它的话
    /// 第三个应用就没人管了。
    latest: Option<Conversation>,
}

struct Watch {
    conversation: Conversation,
    /// 停止开关，同时用来认这一条是不是某一路善后自己的。
    stop: Arc<AtomicBool>,
    /// 盯到什么时候。到点之后线程要过一个轮询周期才发现，这之间别的善后不能再当它还在盯。
    until: Instant,
}

/// 正在执行的一个写动作。
struct Acting {
    conversation: Conversation,
    bundle_id: String,
    /// 这个动作还没返回时，别的对话的善后替它还过前台：先放在这里，动作返回之后才成为等着回报的结果。
    /// 动作的回报里带的是「之前的动作」的被抢结果，这一份说的是它自己。
    stolen: Option<FocusStolen>,
}

/// 此刻在前台的应用归不归某一路善后管。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    /// 这一路已经被别的动作替掉、停掉了。
    Replaced,
    /// 是第三个应用的话归它管。
    Ours,
    /// 是第三个应用的话不归它管。
    NotOurs,
}

/// 一个写动作做完了，要为它开始善后。
pub(crate) struct Acted<'a> {
    pub(crate) conversation: &'a Conversation,
    pub(crate) bundle_id: &'a str,
    /// 动作开始前用户的前台（读不到为 `None`）。
    pub(crate) user_front: Option<&'a FrontApp>,
    /// 动作开始前在运行的普通应用。
    pub(crate) running_before: &'a HashSet<i32>,
    /// 真正开始向目标投递的时刻（动作前等过用户的，是等完之后）：动作返回后的第一眼从它起认用户自己切应用的
    /// 信号（见 `Patrol::first_look_since`）。
    pub(crate) started: Instant,
}

/// 一个写动作正在执行：丢弃它就是执行完了。
pub(crate) struct ActingMark(Arc<Aftercare>);

impl Drop for ActingMark {
    fn drop(&mut self) {
        // 先摘下来再放进回报：分两步做的话，中间别的善后记下的一份会跟着丢掉。
        let acting = lock(&self.0.duty).acting.take();
        if let Some(acting) = acting
            && let Some(stolen) = acting.stolen
        {
            lock(&self.0.reports).insert(key(&acting.conversation, &acting.bundle_id), stolen);
        }
    }
}

impl Aftercare {
    /// 取走 `conversation` 操作这个应用等着回报的被抢结果，只报一次。别的对话引起的取不到。
    pub(crate) fn take(&self, conversation: &Conversation, bundle_id: &str) -> Option<FocusStolen> {
        lock(&self.reports).remove(&key(conversation, bundle_id))
    }

    /// 停掉所有正在盯的善后（各个应用、各个对话的）。用户点画中画的卡片切前台（`app.focus`）之前调：那次切换是用户
    /// 自己的，不能被上一个动作的善后当成「目标应用抢了前台」切回去。线程在下一次醒来时看到开关就退出；
    /// 已经记下、等着回报给模型的被抢结果不动。
    pub(crate) fn stop_all(&self) {
        for (_, watch) in lock(&self.duty).watches.drain() {
            watch.stop.store(true, Ordering::SeqCst);
        }
    }

    /// `conversation` 对 `bundle_id` 的一个写动作开始执行，返回的标记丢弃时算执行完。
    ///
    /// 动作执行期间别的对话的善后照常在看前台，这个动作带起来的应用它们会先看到：照旧马上还，
    /// 只是算在正在动手的对话头上（见 `record`）。
    pub(crate) fn begin(
        self: &Arc<Self>,
        conversation: &Conversation,
        bundle_id: &str,
    ) -> ActingMark {
        lock(&self.duty).acting = Some(Acting {
            conversation: conversation.clone(),
            bundle_id: bundle_id.to_string(),
            stolen: None,
        });
        ActingMark(Arc::clone(self))
    }

    /// 小程序启动了一个应用：启动监视结束之前，别的对话的善后不当它是第三个应用。要在发起启动之前调。
    pub(crate) fn note_launch(&self, launch: &Arc<Launch>) {
        let now = Instant::now();
        let mut duty = lock(&self.duty);
        duty.launches.retain(|known| known.watching(now));
        duty.launches.push(Arc::clone(launch));
    }

    /// 正在执行的动作执行期间记下的被抢结果，从此等着回报。动作做完、取走之前的回报之后调：它说的是这个动作，
    /// 要留给下一次 `app.state` 或动作。
    pub(crate) fn settle_acting(&self) {
        let settled = lock(&self.duty).acting.as_mut().and_then(|acting| {
            let stolen = acting.stolen.take()?;
            Some((key(&acting.conversation, &acting.bundle_id), stolen))
        });
        if let Some((key, stolen)) = settled {
            lock(&self.reports).insert(key, stolen);
        }
    }

    /// 记下 `conversation` 盯 `bundle_id` 的那一路看到的被抢结果。
    ///
    /// 这时正有别的对话在执行写动作的，算在它头上：第三个应用跳上来归最近动手的对话，它动的就是同一个应用的
    /// 归后动手的对话，动作还没返回也一样。跳上来的就是它操作的应用的，对它来说不是别的应用。
    fn record(
        &self,
        conversation: &Conversation,
        bundle_id: &str,
        front: &FrontApp,
        stolen: FocusStolen,
    ) {
        let mut duty = lock(&self.duty);
        if let Some(acting) = &mut duty.acting
            && acting.conversation != *conversation
            && (stolen.other_app || acting.bundle_id.eq_ignore_ascii_case(bundle_id))
        {
            let other_app = !front.is_app(&acting.bundle_id);
            acting.stolen = Some(FocusStolen {
                other_app,
                ..stolen
            });
            return;
        }
        drop(duty);
        lock(&self.reports).insert(key(conversation, bundle_id), stolen);
    }

    /// `front` 此刻在前台：是第三个应用的话归不归 `conversation` 盯 `bundle_id` 的那一路管。
    fn part(
        &self,
        conversation: &Conversation,
        bundle_id: &str,
        stop: &Arc<AtomicBool>,
        front: Option<&FrontApp>,
        now: Instant,
    ) -> Part {
        let duty = lock(&self.duty);
        if !duty.is_current(bundle_id, stop) {
            return Part::Replaced;
        }
        let ours = duty.latest.as_ref() == Some(conversation)
            && !front.is_some_and(|front| duty.watched_by_other(conversation, front, now));
        if ours { Part::Ours } else { Part::NotOurs }
    }

    /// 一路善后结束了：拿掉自己这一条。已经被别的动作替掉的不动。
    fn finish(&self, bundle_id: &str, stop: &Arc<AtomicBool>) {
        let mut duty = lock(&self.duty);
        if duty.is_current(bundle_id, stop) {
            duty.watches.remove(&bundle_id.to_lowercase());
        }
    }

    /// 一路善后延长了。
    fn extend(&self, bundle_id: &str, stop: &Arc<AtomicBool>, until: Instant) {
        let mut duty = lock(&self.duty);
        if duty.is_current(bundle_id, stop)
            && let Some(watch) = duty.watches.get_mut(&bundle_id.to_lowercase())
        {
            watch.until = watch.until.max(until);
        }
    }

    /// 开始盯这次动作之后的前台，替掉这个应用之前的盯守（不论是哪个对话的），这个对话从此是最近动手的。
    /// `user_front` 是动作开始前用户的前台：目标在动作还没返回时就跳上来，也知道该还给谁。
    ///
    /// 只替同一个应用的：两次盯守同时还同一个目标，会对同一次跳上来各还一次、各占一次次数。
    /// `grabbing` 置位期间（正在短抢前台，可能是别的应用）不看前台：那时目标在前台是自己抢的，
    /// 别的应用的盯守看到也不能把它记成「最近在用的应用」。
    pub(crate) fn watch<S: System>(
        self: &Arc<Self>,
        system: &Arc<S>,
        acted: Acted<'_>,
        limits: &Limits,
        shutdown: &Arc<AtomicBool>,
        grabbing: &Arc<AtomicBool>,
    ) {
        let stop = Arc::new(AtomicBool::new(false));
        let until = Instant::now() + limits.focus_watch_after_action;
        {
            let mut duty = lock(&self.duty);
            duty.latest = Some(acted.conversation.clone());
            let watch = Watch {
                conversation: acted.conversation.clone(),
                stop: Arc::clone(&stop),
                until,
            };
            if let Some(previous) = duty.watches.insert(acted.bundle_id.to_lowercase(), watch) {
                previous.stop.store(true, Ordering::SeqCst);
            }
        }
        let policy = FocusGuardPolicy {
            max_restores: limits.focus_max_restores,
        };
        let mut guard = FocusGuard::new(acted.bundle_id, policy, until);
        if let Some(front) = acted.user_front {
            guard.remember_front(front);
        }
        let mut patrol = Patrol {
            aftercare: Arc::clone(self),
            system: Arc::clone(system),
            conversation: acted.conversation.clone(),
            bundle_id: acted.bundle_id.to_string(),
            stop: Arc::clone(&stop),
            guard,
            launches: LaunchExtension::new(
                acted.running_before.clone(),
                Instant::now() + limits.focus_watch_after_launch,
            ),
            grabbing: Arc::clone(grabbing),
            first_look_since: Some(acted.started),
        };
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
        patrol.check_launches();
        if patrol.look() {
            self.finish(acted.bundle_id, &stop);
            return;
        }
        let poll = limits.focus_poll;
        let shutdown = Arc::clone(shutdown);
        let body = move || {
            loop {
                thread::sleep(poll);
                if patrol.stop.load(Ordering::SeqCst) || shutdown.load(Ordering::SeqCst) {
                    break;
                }
                patrol.check_launches();
                if !patrol.grabbing.load(Ordering::SeqCst) && patrol.look() {
                    break;
                }
            }
            patrol.aftercare.finish(&patrol.bundle_id, &patrol.stop);
        };
        // 起不来不影响这次动作：只是目标跳上来时没人还。那就不能再算它在盯。
        if let Err(e) = thread::Builder::new()
            .name("aftercare-foreground".to_string())
            .spawn(body)
        {
            log::warn!("cannot start the aftercare watch: {e}");
            self.finish(acted.bundle_id, &stop);
        }
    }
}

impl Duty {
    /// 这个应用现在这一路盯守是不是 `stop` 的那一路。
    fn is_current(&self, bundle_id: &str, stop: &Arc<AtomicBool>) -> bool {
        self.watches
            .get(&bundle_id.to_lowercase())
            .is_some_and(|watch| Arc::ptr_eq(&watch.stop, stop))
    }

    /// `front` 是不是别的对话的善后或启动监视此刻正盯着的应用。
    fn watched_by_other(
        &self,
        conversation: &Conversation,
        front: &FrontApp,
        now: Instant,
    ) -> bool {
        self.watches.iter().any(|(bundle_id, watch)| {
            watch.conversation != *conversation && now < watch.until && front.is_app(bundle_id)
        }) || self.launches.iter().any(|launch| {
            launch.conversation() != conversation && launch.watching(now) && launch.is_target(front)
        })
    }
}

/// 一路善后：盯着一个写动作操作的应用，直到不用再管。
struct Patrol<S: System> {
    aftercare: Arc<Aftercare>,
    system: Arc<S>,
    conversation: Conversation,
    bundle_id: String,
    stop: Arc<AtomicBool>,
    guard: FocusGuard,
    launches: LaunchExtension,
    grabbing: Arc<AtomicBool>,
    /// 还没看过第一眼时是真正开始投递的时刻（`Acted::started`），看完就清掉。动作执行期间不看前台，用户在动作中途
    /// 点程序坞、Cmd-Tab 切走的，到第一眼时可能已超过 1 秒：第一眼从开始投递起认信号，免得把用户自己切的当成目标
    /// 跳上来又还回去；第二眼起照旧只认最近 1 秒（`user_switched`）。
    first_look_since: Option<Instant>,
}

impl<S: System> Patrol<S> {
    /// 有新应用启动就把善后延长一次。
    fn check_launches(&mut self) {
        if let Some(until) = self.launches.check(self.system.as_ref(), &mut self.guard) {
            self.aftercare.extend(&self.bundle_id, &self.stop, until);
        }
    }

    /// 看一眼前台，该还就还。返回 `true` 表示不用再盯了。
    fn look(&mut self) -> bool {
        let system = self.system.as_ref();
        let running = system.running_app(&self.bundle_id).is_some();
        let front = system.frontmost_app();
        let now = Instant::now();
        // 按此刻在前台的那个应用判断是不是用户自己切的：目标在前台时就是目标（与原来一样），
        // 第三个应用在前台时看用户是不是点了它的窗口、程序坞或按过 Cmd-Tab。
        let since = self.first_look_since.take();
        let switched = front.as_ref().is_some_and(|front| {
            let signals = system.switch_signals();
            match since {
                Some(since) => user_switched_since(&signals, front.pid, since, now),
                None => user_switched(&signals, front.pid, now),
            }
        });
        let part = self.aftercare.part(
            &self.conversation,
            &self.bundle_id,
            &self.stop,
            front.as_ref(),
            now,
        );
        // 看前台的这一会儿里被别的动作替掉了：前台归替它的那一路管，两路都还就还了两次。
        if part == Part::Replaced {
            return true;
        }
        let verdict = self.guard.observe_among(
            FocusObservation {
                now,
                front: front.as_ref(),
                target_running: running,
            },
            switched,
            part == Part::NotOurs,
        );
        // 先记结果再还：还前台之后马上来的请求要能拿到这次回报。
        if let (Some(stolen), Some(front)) = (verdict.stolen, &front) {
            log::info!(
                "foreground taken by {} after an action (other app: {}); restore_to={:?}",
                loggable_bundle(&stolen.by),
                stolen.other_app,
                verdict.restore_to
            );
            self.aftercare
                .record(&self.conversation, &self.bundle_id, front, stolen);
        }
        // 看前台与这里之间刚开始短抢前台的话，目标在前台是自己抢的：不还，免得把抢到一半的前台夺回去。
        if let Some(pid) = verdict.restore_to
            && !self.grabbing.load(Ordering::SeqCst)
            && let Err(error) = system.activate_app(pid)
        {
            log::warn!("cannot give the foreground back to pid {pid}: {error:?}");
        }
        if let Some(end) = verdict.ended {
            log::info!(
                "stopped the aftercare of {}: {end:?}",
                loggable_bundle(&self.bundle_id)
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

    /// 出现了新的进程就延长 `guard`，返回延长到什么时候；只延长一次。
    fn check<S: System>(&mut self, system: &S, guard: &mut FocusGuard) -> Option<Instant> {
        if self.done {
            return None;
        }
        let launched = system
            .running_apps()
            .iter()
            .find(|app| !self.before.contains(&app.pid))
            .map(|app| app.bundle_id.clone());
        let bundle_id = launched?;
        log::info!(
            "{} launched after an action; keep watching the foreground",
            loggable_bundle(&bundle_id)
        );
        guard.extend_to(self.until);
        self.done = true;
        Some(self.until)
    }
}

/// 等着回报的被抢结果按它记：哪个对话、操作的哪个应用。
fn key(conversation: &Conversation, bundle_id: &str) -> (Conversation, String) {
    (conversation.clone(), bundle_id.to_lowercase())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}
