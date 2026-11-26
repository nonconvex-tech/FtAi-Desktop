//! 冷启动的应用跳到前台，要几百毫秒才还回去，用户看得见一闪。
//!
//! 实机（11-16，Cherry Studio，`open -g` 启动）：目标 16:15:26.649 跳上来，小程序 26.883 才发出
//! 还前台的请求，请求发出后前台当场就回来了。慢在「发现」：后台监视每 `focus_poll`（0.1 秒）才看
//! 一次，看的又是 NSWorkspace 的缓存，要等主线程的 run loop 收到通知才更新。
//!
//! 改法：冷启动监视期间每 `launch_front_check` 同步问一次系统前台（`frontmost_app_now`），
//! 前台一变就当场观察、该还就还；前台没变时仍按 `focus_poll` 观察。守卫的判断不变：还前台要
//! 几毫秒到几十毫秒才生效，这期间不能每次快速检查都再还一次，把 5 次的上限用光。
//!
//! 这里用假系统：轮询周期拉长到几秒，「几毫秒内就还」只能来自快速检查。NSWorkspace 的滞后用
//! `with_stale_workspace_front` 模拟（那一路一直停在旧前台）。真实系统的时序留给实机验收。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, FocusStolen, PeerCheck};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LAUNCHED: &str = "com.example.coldstart";
const LAUNCHED_PID: i32 = 7100;
const LAUNCHED_WINDOW: u32 = 71;
const THIRD: &str = "com.example.third";
const THIRD_PID: i32 = 502;
/// 「当场还」的上限：远小于下面 1～5 秒的轮询周期，只有快速检查才做得到。留足余量，免得 CI
/// 机器负载高时偶发失败（快速检查本身每 1 毫秒一次）。
const PROMPT: Duration = Duration::from_millis(200);

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

/// 轮询周期拉长到 5 秒：用例里的「几毫秒内就还」都不可能来自周期观察。
fn limits() -> Limits {
    Limits {
        launch_wait: ms(100),
        launch_watch: Duration::from_secs(30),
        focus_poll: Duration::from_secs(5),
        launch_front_check: ms(1),
        focus_watch_after_window: Duration::from_secs(30),
        ..test_limits()
    }
}

struct Stage {
    service: Service<FakeSystem>,
    frontmost: Arc<Mutex<Option<String>>>,
    activated: Arc<Mutex<Vec<i32>>>,
}

impl Stage {
    /// 文本编辑在前台，冷启动的应用窗口立刻出现；`system` 可以先带上别的设定。
    fn launched(system: FakeSystem, limits: Limits) -> Stage {
        let system = system
            .with_app(textedit())
            .with_app(app(THIRD, "第三个应用", THIRD_PID, vec![]))
            .with_app(launchable_app(
                LAUNCHED,
                "冷启动的应用",
                LAUNCHED_PID,
                vec![window(LAUNCHED_WINDOW, true, document_tree())],
                Some(ms(0)),
            ))
            .with_frontmost(TEXTEDIT);
        let stage = Stage {
            frontmost: system.frontmost.clone(),
            activated: system.activated_pids.clone(),
            service: Service::new(system, limits, PeerCheck::SameUser),
        };
        let first = stage.state();
        assert!(first.launched, "要是小程序启动的");
        // 让后台监视先看过一眼文本编辑在前台。
        std::thread::sleep(ms(30));
        stage
    }

    fn ask(&self) -> Value {
        call(
            &self.service,
            "app.state",
            Some(json!({ "bundle_id": LAUNCHED })),
        )
    }

    fn state(&self) -> AppStateResult {
        result_of(&self.ask())
    }

    fn set_front(&self, bundle_id: &str) {
        *self.frontmost.lock().unwrap() = Some(bundle_id.to_string());
    }

    fn front(&self) -> Option<String> {
        self.frontmost.lock().unwrap().clone()
    }

    fn activated(&self) -> Vec<i32> {
        self.activated.lock().unwrap().clone()
    }

    /// 目标跳上来，返回从跳上来到第一次发出还前台请求的耗时；`within` 内没发出返回 `None`。
    fn jump_and_time_restore(&self, within: Duration) -> Option<Duration> {
        let before = self.activated().len();
        self.set_front(LAUNCHED);
        let jumped = Instant::now();
        wait_for(within, || self.activated().len() > before).then(|| jumped.elapsed())
    }
}

fn stolen(restored: bool) -> Option<FocusStolen> {
    Some(FocusStolen {
        by: LAUNCHED.to_string(),
        restored,
        other_app: false,
    })
}

#[test]
fn 目标跳上来_不等轮询周期_几毫秒内就还() {
    let stage = Stage::launched(FakeSystem::new(), limits());

    let took = stage.jump_and_time_restore(ms(500));
    assert!(
        took.is_some_and(|took| took < PROMPT),
        "要当场还，不能等 5 秒的轮询周期：{took:?}"
    );
    assert_eq!(stage.activated(), [TEXTEDIT_PID], "还给之前的应用");
    assert!(wait_for(ms(500), || stage.front().as_deref() == Some(TEXTEDIT)));
    assert_eq!(stage.state().focus_stolen, stolen(true));
}

#[test]
fn 工作区缓存的前台还没更新_也按同步查到的前台当场还() {
    // 实机上 NSWorkspace 的前台要几十毫秒才跟上：监视不能只看它，否则要等它更新才发现被抢。
    let stage = Stage::launched(
        FakeSystem::new().with_stale_workspace_front(TEXTEDIT),
        limits(),
    );

    let took = stage.jump_and_time_restore(ms(500));
    assert!(
        took.is_some_and(|took| took < PROMPT),
        "NSWorkspace 还停在文本编辑上，也要按同步查询的结果还：{took:?}"
    );
    assert_eq!(stage.activated(), [TEXTEDIT_PID]);
}

#[test]
fn 还了之后前台迟迟没变_一个轮询周期内只还一次() {
    // 实机里还前台的请求要 2～20 毫秒才生效。生效前快速检查每次都看到目标还在前台，
    // 不能每次都再还一次：那样几毫秒就把 5 次用光，最后还误报「没还回去」。
    let stage = Stage::launched(FakeSystem::new().activating_after_reads(40), limits());

    let took = stage.jump_and_time_restore(ms(500));
    assert!(took.is_some_and(|took| took < PROMPT), "要当场还：{took:?}");
    assert!(
        wait_for(ms(1000), || stage.front().as_deref() == Some(TEXTEDIT)),
        "请求生效后前台回到文本编辑"
    );
    assert_eq!(stage.activated(), [TEXTEDIT_PID], "生效前不重复还");
    assert_eq!(stage.state().focus_stolen, stolen(true));
}

#[test]
fn 系统不让还时_快速检查也不连着还_一个轮询周期内只还一次() {
    let stage = Stage::launched(
        FakeSystem::new().rejecting_activation(),
        Limits {
            focus_poll: Duration::from_secs(1),
            ..limits()
        },
    );

    let took = stage.jump_and_time_restore(ms(500));
    assert!(took.is_some_and(|took| took < PROMPT), "要当场还：{took:?}");
    std::thread::sleep(ms(300));
    assert_eq!(
        stage.activated().len(),
        1,
        "还不回去时按轮询周期再还，不是每次快速检查都还"
    );
}

#[test]
fn 两次轮询之间前台切到第三个应用_目标再跳_当场还给第三个应用() {
    // 周期观察会漏掉两次之间的切换，把前台还给更早的应用；快速检查看得到每一次切换。
    let stage = Stage::launched(FakeSystem::new(), limits());

    stage.set_front(THIRD);
    std::thread::sleep(ms(20));
    let took = stage.jump_and_time_restore(ms(500));
    assert!(took.is_some_and(|took| took < PROMPT), "要当场还：{took:?}");
    assert_eq!(stage.activated(), [THIRD_PID], "还给刚才在前台的第三个应用");
}

#[test]
fn 同步查询一时认不出目标的包名_也按目标处理_不把前台还给目标自己() {
    // 实机：冷启动的进程会在 LaunchServices 登记好之前就成为前台，这时只查得到进程号。不能把它当成
    // 「别的应用」记成该还给的对象：包名一查到，守卫就会把前台「还」给目标自己，一直还到次数用完
    // （11-16 实机复现过两次）。进程号与这次启动的目标相同，就按目标处理。
    let system = FakeSystem::new();
    let nameless = system.nameless_front.clone();
    let stage = Stage::launched(system, limits());

    *nameless.lock().unwrap() = Some(LAUNCHED.to_string());
    let took = stage.jump_and_time_restore(ms(300));
    // 包名查到了。
    *nameless.lock().unwrap() = None;
    std::thread::sleep(ms(100));

    assert_eq!(
        stage.activated(),
        [TEXTEDIT_PID],
        "还给文本编辑，不还给目标自己"
    );
    assert!(
        took.is_some_and(|took| took < PROMPT),
        "认不出包名时也按进程号认出是目标，当场还：{took:?}"
    );
}

#[test]
fn 列运行中的应用很慢时_目标跳上来也不等它_当场还() {
    // 实机上目标跳上来的那一刻，遍历 NSWorkspace 的应用列表要 46～76 毫秒（平时 2～9 毫秒）。
    // 目标就在前台，显然在运行，不必先查它在不在运行。
    let stage = Stage::launched(FakeSystem::new().with_slow_running_apps(ms(150)), limits());

    let took = stage.jump_and_time_restore(ms(1000));
    assert!(
        took.is_some_and(|took| took < PROMPT),
        "不等列运行中的应用：{took:?}"
    );
    assert_eq!(stage.activated(), [TEXTEDIT_PID]);
}

#[test]
fn 快速检查的默认间隔是_1_毫秒() {
    // 依据见 `Limits::launch_front_check`：11-16 的原型对照里 1 毫秒比 5 毫秒露出得少，
    // 每次同步查询约 3 微秒，1 毫秒一次只占单核 0.3%。
    assert_eq!(Limits::default().launch_front_check, ms(1));
}
