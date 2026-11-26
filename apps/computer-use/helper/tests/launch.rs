//! 验收场景：目标应用没运行时不干等（最多等一小段，之后报 `app_launching`），后台一直盯前台。
//!
//! 全部用假系统，时限都换成很短的值，不真等 90 秒。判断逻辑本身的细节在 `focus_guard.rs`，
//! 这里验的是请求与后台监视接起来之后的结果。真实系统的前台与窗口留给实机验收。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::{AxError, SystemError};
use cu_protocol::{AppStateResult, FocusStolen, PeerCheck, PermissionKind};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LAUNCHED: &str = "com.example.coldstart";
const LAUNCHED_NAME: &str = "冷启动的应用";
const LAUNCHED_PID: i32 = 7100;
const LAUNCHED_WINDOW: u32 = 71;
const TEXTEDIT_PID: i32 = 501;
const THIRD: &str = "com.example.third";
const THIRD_PID: i32 = 502;
/// 不该等的请求，回复时间的上限。
const QUICK: Duration = Duration::from_millis(80);

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

/// 短时限。监视的总时长和窗口后的时长默认放长，要测它们的用例自己改。
fn limits() -> Limits {
    Limits {
        launch_wait: ms(100),
        launch_watch: Duration::from_secs(30),
        focus_poll: ms(10),
        focus_watch_after_window: Duration::from_secs(30),
        ..test_limits()
    }
}

fn launchable(window_delay: Option<Duration>) -> FakeApp {
    launchable_app(
        LAUNCHED,
        LAUNCHED_NAME,
        LAUNCHED_PID,
        vec![window(LAUNCHED_WINDOW, true, document_tree())],
        window_delay,
    )
}

fn service_with(system: FakeSystem, limits: Limits) -> Service<FakeSystem> {
    Service::new(system, limits, PeerCheck::SameUser)
}

fn state_params() -> Option<Value> {
    Some(json!({ "bundle_id": LAUNCHED }))
}

fn ask(service: &Service<FakeSystem>) -> Value {
    call(service, "app.state", state_params())
}

fn state(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&ask(service))
}

/// 一直问到窗口出来。没窗口时每次都立刻报 `app_launching`。
fn state_when_ready(service: &Service<FakeSystem>) -> AppStateResult {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let reply = ask(service);
        if reply.get("error").is_none() {
            return result_of(&reply);
        }
        assert_eq!(business_code(&reply), "app_launching", "{reply}");
        assert!(Instant::now() < deadline, "窗口一直没等到");
        std::thread::sleep(ms(10));
    }
}

// ---------- 启动等待 ----------

#[test]
fn 窗口在等待内出现_正常返回_有耗时_再查不再算刚启动() {
    // 换一组时长也要成立：耗时是量出来的。
    let cases = [(0, 0), (30, 40), (100, 0)];
    for (process_delay, window_delay) in cases {
        let (process_delay, window_delay) = (ms(process_delay), ms(window_delay));
        let mut system = FakeSystem::new().with_app(launchable(Some(window_delay)));
        system.launch_delay = process_delay;
        let service = service_with(
            system,
            Limits {
                launch_wait: Duration::from_secs(2),
                ..limits()
            },
        );

        let started = Instant::now();
        let reply = ask(&service);
        let elapsed = started.elapsed();

        let result: AppStateResult = result_of(&reply);
        assert!(result.launched, "这次启动的");
        assert_eq!(result.app.pid, LAUNCHED_PID);
        assert_eq!(result.app.name, LAUNCHED_NAME, "名称按系统登记的为准");
        assert_eq!(result.window_id, LAUNCHED_WINDOW);
        assert_eq!(result.total_elements, 6, "窗口出来就照常读");
        assert!(
            elapsed < Duration::from_secs(1),
            "窗口一出现就返回：{elapsed:?}"
        );

        let launched_ms = result.launched_ms.expect("要写明耗时");
        assert_eq!(reply["result"]["launched_ms"], launched_ms, "{reply}");
        let launched = ms(launched_ms);
        assert!(
            launched >= process_delay + window_delay && launched <= elapsed,
            "耗时 {launched:?}，进程 {process_delay:?}，窗口 {window_delay:?}，全程 {elapsed:?}"
        );

        let again = ask(&service);
        let result: AppStateResult = result_of(&again);
        assert!(!result.launched, "只给一次");
        assert!(again["result"].get("launched_ms").is_none(), "{again}");
    }
}

#[test]
fn 窗口比等待晚_先报启动中_没窗口时再查立刻报_出来后耗时算到首次看到() {
    let system = FakeSystem::new().with_app(launchable(Some(ms(400))));
    let launch_calls = system.launch_calls.clone();
    let service = service_with(system, limits());

    let started = Instant::now();
    let reply = ask(&service);
    let elapsed = started.elapsed();
    assert_eq!(business_code(&reply), "app_launching");
    assert!(
        elapsed >= ms(90) && elapsed < ms(300),
        "只等一小段：{elapsed:?}"
    );

    let asked = Instant::now();
    assert_eq!(business_code(&ask(&service)), "app_launching");
    assert!(asked.elapsed() < QUICK, "再查不再等：{:?}", asked.elapsed());
    assert_eq!(*launch_calls.lock().unwrap(), 1, "不再发起启动");

    // 窗口 400 毫秒时出现，800 毫秒才来问：耗时是看到窗口的时刻，不是来问的时刻。
    std::thread::sleep(ms(800).saturating_sub(started.elapsed()));
    let result = state(&service);
    assert!(result.launched);
    let launched = ms(result.launched_ms.expect("要写明耗时"));
    assert!(
        launched >= ms(400) && launched < ms(650),
        "从发起启动算到窗口首次出现：{launched:?}"
    );

    assert!(!state(&service).launched, "只给一次");
}

#[test]
fn 一直没窗口_监视时限内都报启动中_之后报_window_unavailable_请求都不卡() {
    let watch = ms(500);
    let system = FakeSystem::new().with_app(launchable(None));
    let launch_calls = system.launch_calls.clone();
    let service = service_with(
        system,
        Limits {
            launch_wait: ms(50),
            launch_watch: watch,
            ..limits()
        },
    );

    let started = Instant::now();
    assert_eq!(business_code(&ask(&service)), "app_launching");
    while started.elapsed() < ms(400) {
        let asked = Instant::now();
        assert_eq!(business_code(&ask(&service)), "app_launching");
        assert!(asked.elapsed() < QUICK, "{:?}", asked.elapsed());
        std::thread::sleep(ms(30));
    }

    std::thread::sleep((watch + ms(50)).saturating_sub(started.elapsed()));
    for _ in 0..2 {
        let asked = Instant::now();
        assert_eq!(business_code(&ask(&service)), "window_unavailable");
        assert!(asked.elapsed() < QUICK, "{:?}", asked.elapsed());
    }
    assert_eq!(*launch_calls.lock().unwrap(), 1, "应用在运行，不再启动");
}

#[test]
fn 启动等待中别的请求最多排到等待结束_报启动中之后不再排队() {
    let service = Arc::new(service_with(
        FakeSystem::new().with_app(launchable(None)),
        Limits {
            launch_wait: ms(300),
            ..limits()
        },
    ));

    let waiting = Arc::clone(&service);
    let started = Instant::now();
    let first = std::thread::spawn(move || ask(&waiting));
    std::thread::sleep(ms(100));

    let hello = call(&service, "hello", None);
    let queued = started.elapsed();
    assert_eq!(hello["result"]["protocol_version"], 1);
    assert!(
        queued >= ms(250) && queued < ms(600),
        "串行：要排到等待结束，但不会更久：{queued:?}"
    );
    assert_eq!(
        business_code(&first.join().expect("请求线程")),
        "app_launching"
    );

    // 报完启动中，后台还在盯，但不占串行锁。
    for _ in 0..3 {
        let asked = Instant::now();
        call(&service, "hello", None);
        assert!(asked.elapsed() < QUICK, "{:?}", asked.elapsed());
    }
}

#[test]
fn 进程还没起来时再查也立刻报启动中_过了时限才重新启动() {
    let mut system = FakeSystem::new().with_app(launchable(Some(ms(0))));
    system.launch_delay = Duration::from_secs(30);
    let launch_calls = system.launch_calls.clone();
    let service = service_with(
        system,
        Limits {
            launch_wait: ms(30),
            launch_watch: ms(300),
            ..limits()
        },
    );

    assert_eq!(business_code(&ask(&service)), "app_launching");
    let asked = Instant::now();
    assert_eq!(business_code(&ask(&service)), "app_launching");
    assert!(asked.elapsed() < QUICK, "{:?}", asked.elapsed());
    assert_eq!(*launch_calls.lock().unwrap(), 1);

    std::thread::sleep(ms(350));
    assert_eq!(business_code(&ask(&service)), "app_launching");
    assert_eq!(
        *launch_calls.lock().unwrap(),
        2,
        "应用还是没在运行，再启动一次"
    );
}

#[test]
fn 目标退出后再查_重新启动() {
    let mut launchable = launchable(Some(ms(0)));
    launchable.launch.as_mut().unwrap().exit_after = Some(ms(100));
    let system = FakeSystem::new().with_app(launchable);
    let launch_calls = system.launch_calls.clone();
    let service = service_with(system, limits());

    assert!(state(&service).launched);
    std::thread::sleep(ms(150));

    // 进程已经不在：是又一次启动，不是「还在启动」。
    assert_eq!(*launch_calls.lock().unwrap(), 1);
    assert!(state_when_ready(&service).launched, "新的一次启动");
    assert_eq!(*launch_calls.lock().unwrap(), 2);
}

#[test]
fn 不是小程序启动的应用_没窗口维持_window_unavailable_不发起启动也不等() {
    let system = FakeSystem::new().with_app(app("com.example.nowindow", "没有窗口", 600, vec![]));
    let launch_calls = system.launch_calls.clone();
    let service = service_with(
        system,
        Limits {
            launch_wait: Duration::from_secs(30),
            ..limits()
        },
    );

    let asked = Instant::now();
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": "com.example.nowindow" })),
    );
    assert_eq!(business_code(&reply), "window_unavailable");
    assert!(asked.elapsed() < QUICK, "{:?}", asked.elapsed());
    assert_eq!(*launch_calls.lock().unwrap(), 0);
}

#[test]
fn 应用本来就在运行时不算刚启动() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT })),
    );
    let result: AppStateResult = result_of(&reply);
    assert!(!result.launched);
    assert!(reply["result"].get("launched_ms").is_none(), "{reply}");
}

#[test]
fn 启动后窗口号对不上报_window_unavailable_耗时留给下一次成功的请求() {
    let service = service_with(
        FakeSystem::new().with_app(launchable(Some(ms(0)))),
        Limits {
            launch_wait: Duration::from_secs(5),
            ..limits()
        },
    );

    let asked = Instant::now();
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": LAUNCHED, "window_id": LAUNCHED_WINDOW + 1 })),
    );
    assert_eq!(business_code(&reply), "window_unavailable");
    assert!(
        asked.elapsed() < Duration::from_secs(1),
        "窗口已有，不该等满"
    );

    assert!(state(&service).launched, "这才是窗口出现后第一次成功回报");
}

#[test]
fn 启动很快失败照原样报_不当成启动中() {
    // 假系统不模拟这个应用的启动：`launch_app` 马上回失败。
    let service = service_with(
        FakeSystem::new().with_app(installed_app(LAUNCHED, LAUNCHED_NAME)),
        Limits {
            launch_wait: Duration::from_secs(30),
            ..limits()
        },
    );

    let asked = Instant::now();
    assert_eq!(rpc_code(&ask(&service)), -32603);
    assert!(asked.elapsed() < QUICK, "已经失败了，不该等");
}

#[test]
fn 没有这个应用报_app_not_found() {
    let service = service_with(FakeSystem::new(), limits());
    assert_eq!(business_code(&ask(&service)), "app_not_found");
}

// ---------- 启动期间读不出窗口 ----------

fn launchable_with_read_error(window_delay: Option<Duration>, error: SystemError) -> FakeApp {
    let mut app = launchable(window_delay);
    app.launch.as_mut().unwrap().window_read_error = Some(error);
    app
}

#[test]
fn 启动时读不出窗口不算失败_报启动中_窗口出来后正常() {
    // 应用还在启动时 AX 可能答不上来，这不代表窗口不会来。
    let errors = [
        SystemError::Ax(AxError::Timeout),
        SystemError::Ax(AxError::Invalid),
        SystemError::Other("进程还没准备好".to_string()),
    ];
    for error in errors {
        // 窗口比 100 毫秒的启动等待晚 300 毫秒：只晚 100 毫秒时，CI 上等待一睡过头，第一次就看到了窗口
        let system =
            FakeSystem::new().with_app(launchable_with_read_error(Some(ms(400)), error.clone()));
        let service = service_with(system, limits());

        assert_eq!(business_code(&ask(&service)), "app_launching", "{error:?}");
        let result = state_when_ready(&service);
        assert!(result.launched, "{error:?}");
        assert!(result.launched_ms.expect("要写明耗时") >= 400, "{error:?}");
    }
}

#[test]
fn 启动时发现缺权限照实报() {
    let system = FakeSystem::new().with_app(launchable_with_read_error(
        None,
        SystemError::PermissionMissing(PermissionKind::Accessibility),
    ));
    let service = service_with(system, limits());

    let reply = ask(&service);
    assert_eq!(business_code(&reply), "permission_missing");
    assert_eq!(reply["error"]["data"]["permission"], "accessibility");
}

// ---------- 启动等待与请求时限互不占用 ----------

#[test]
fn 启动等待比请求时限长也不算超时() {
    let system = FakeSystem::new().with_app(launchable(Some(ms(300))));
    let service = service_with(
        system,
        Limits {
            request_timeout: ms(200),
            launch_wait: Duration::from_secs(2),
            ..limits()
        },
    );

    let result = state(&service);
    assert!(result.launched);
    assert_eq!(result.total_elements, 6);
}

#[test]
fn 启动等待结束后_读窗口与截图重新拿到完整的请求时限() {
    // `test_limits` 的请求时限就是默认的 10 秒。
    let request_timeout = test_limits().request_timeout;
    let window_delay = ms(300);
    let system = FakeSystem::new().with_app(launchable(Some(window_delay)));
    let root_deadline = system.last_window_root_deadline.clone();
    let capture_deadline = system.last_capture_deadline.clone();
    let service = service_with(
        system,
        Limits {
            launch_wait: Duration::from_secs(2),
            ..limits()
        },
    );

    let started = Instant::now();
    let result: AppStateResult = result_of(&call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": LAUNCHED, "screenshot": {} })),
    ));
    let finished = Instant::now();
    assert!(result.screenshot.is_some());

    for (step, deadline) in [("读窗口", root_deadline), ("截图", capture_deadline)] {
        let deadline = deadline.lock().unwrap().expect("要调到这一步");
        assert!(
            deadline >= started + window_delay + request_timeout,
            "{step}的截止时刻要从等待结束算起，少了 {:?}",
            (started + window_delay + request_timeout).saturating_duration_since(deadline)
        );
        assert!(
            deadline <= finished + request_timeout,
            "{step}的截止时刻不能超过一个请求时限"
        );
    }
}

#[test]
fn 启动之后的步骤超时报_timeout() {
    // 等窗口 300 毫秒，之后读窗口卡住；请求时限 300 毫秒从等待结束算起。
    let stuck = FakeWindow {
        root_delay: Duration::from_secs(5),
        ..window(LAUNCHED_WINDOW, true, document_tree())
    };
    let system = FakeSystem::new().with_app(launchable_app(
        LAUNCHED,
        LAUNCHED_NAME,
        LAUNCHED_PID,
        vec![stuck],
        Some(ms(300)),
    ));
    let service = service_with(
        system,
        Limits {
            request_timeout: ms(300),
            launch_wait: Duration::from_secs(30),
            ..limits()
        },
    );

    let started = Instant::now();
    let reply = ask(&service);
    let elapsed = started.elapsed();

    assert_eq!(business_code(&reply), "timeout");
    assert!(
        elapsed >= ms(550) && elapsed < Duration::from_secs(2),
        "等窗口 300 毫秒 + 重新取的 300 毫秒：{elapsed:?}"
    );
}

#[test]
fn 耗时只算到窗口首次出现_不含之后读窗口的时间() {
    let slow_read = FakeWindow {
        root_delay: ms(400),
        ..window(LAUNCHED_WINDOW, true, document_tree())
    };
    let system = FakeSystem::new().with_app(launchable_app(
        LAUNCHED,
        LAUNCHED_NAME,
        LAUNCHED_PID,
        vec![slow_read],
        Some(ms(0)),
    ));
    let service = service_with(
        system,
        Limits {
            launch_wait: Duration::from_secs(5),
            ..limits()
        },
    );

    let started = Instant::now();
    let launched = ms(state(&service).launched_ms.expect("要写明耗时"));
    assert!(started.elapsed() >= ms(400));
    assert!(
        launched < ms(400),
        "读窗口的 400 毫秒不算启动：{launched:?}"
    );
}

// ---------- 后台盯前台 ----------

/// 用户在文本编辑里，目标还没运行。
struct Stage {
    service: Service<FakeSystem>,
    frontmost: Arc<Mutex<Option<String>>>,
    activated: Arc<Mutex<Vec<i32>>>,
    idle: Arc<Mutex<f64>>,
    front_reads: Arc<Mutex<usize>>,
}

impl Stage {
    fn new(window_delay: Option<Duration>, limits: Limits) -> Stage {
        Stage::with(FakeSystem::new(), window_delay, limits)
    }

    fn with(system: FakeSystem, window_delay: Option<Duration>, limits: Limits) -> Stage {
        let system = system
            .with_app(textedit())
            .with_app(app(THIRD, "第三个应用", THIRD_PID, vec![]))
            .with_app(launchable(window_delay))
            .with_frontmost(TEXTEDIT);
        Stage {
            frontmost: system.frontmost.clone(),
            activated: system.activated_pids.clone(),
            idle: system.idle.clone(),
            front_reads: system.front_reads.clone(),
            service: service_with(system, limits),
        }
    }

    fn set_front(&self, bundle_id: &str) {
        *self.frontmost.lock().unwrap() = Some(bundle_id.to_string());
    }

    /// 目标跳到前台。
    fn jump(&self) {
        self.set_front(LAUNCHED);
    }

    fn front(&self) -> Option<String> {
        self.frontmost.lock().unwrap().clone()
    }

    fn activated(&self) -> Vec<i32> {
        self.activated.lock().unwrap().clone()
    }

    fn wait_activated(&self, count: usize) -> bool {
        wait_for(ms(500), || self.activated.lock().unwrap().len() >= count)
    }

    fn wait_front(&self, bundle_id: &str) -> bool {
        wait_for(ms(500), || self.front().as_deref() == Some(bundle_id))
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
fn 目标一启动就跳_约_0_1_秒内还回去_下次_state_回报一次() {
    // 用默认的 100 毫秒轮询。没有用户操作：缺输入监控时也是这样，按没有用户操作处理。
    let stage = Stage::new(
        Some(ms(400)),
        Limits {
            focus_poll: ms(100),
            ..limits()
        },
    );
    assert_eq!(business_code(&ask(&stage.service)), "app_launching");

    stage.jump();
    let jumped = Instant::now();
    assert!(stage.wait_activated(1), "要还回去");
    assert!(
        jumped.elapsed() < ms(300),
        "下一次轮询就还：{:?}",
        jumped.elapsed()
    );
    assert_eq!(stage.activated(), [TEXTEDIT_PID], "还给之前的应用");
    assert!(stage.wait_front(TEXTEDIT));

    let result = state_when_ready(&stage.service);
    assert_eq!(result.focus_stolen, stolen(true));
    assert_eq!(state(&stage.service).focus_stolen, None, "只回报一次");
}

#[test]
fn 窗口出现时跳_还回去并回报() {
    let stage = Stage::new(
        Some(ms(100)),
        Limits {
            launch_wait: ms(30),
            ..limits()
        },
    );
    assert_eq!(business_code(&ask(&stage.service)), "app_launching");

    std::thread::sleep(ms(70));
    stage.jump();
    assert!(stage.wait_activated(1));
    assert_eq!(stage.activated(), [TEXTEDIT_PID]);

    assert_eq!(state_when_ready(&stage.service).focus_stolen, stolen(true));
}

#[test]
fn 窗口出现后时限内跳_还回去_下次_state_回报() {
    let stage = Stage::new(
        Some(ms(0)),
        Limits {
            focus_watch_after_window: ms(500),
            ..limits()
        },
    );
    let first = state(&stage.service);
    assert!(first.launched);
    assert_eq!(first.focus_stolen, None);

    std::thread::sleep(ms(100));
    stage.jump();
    assert!(stage.wait_activated(1));
    assert_eq!(stage.activated(), [TEXTEDIT_PID]);

    assert_eq!(state(&stage.service).focus_stolen, stolen(true));
    assert_eq!(state(&stage.service).focus_stolen, None);
}

#[test]
fn 窗口出现超过时限才跳_不管() {
    let stage = Stage::new(
        Some(ms(0)),
        Limits {
            focus_watch_after_window: ms(100),
            ..limits()
        },
    );
    assert!(state(&stage.service).launched);

    std::thread::sleep(ms(300));
    stage.jump();
    std::thread::sleep(ms(100));

    assert_eq!(stage.activated(), [0i32; 0], "时限过了就不管");
    assert_eq!(stage.front().as_deref(), Some(LAUNCHED));
    assert_eq!(state(&stage.service).focus_stolen, None);
}

#[test]
fn 等待中前台切到第三个应用_目标再跳_还给第三个应用() {
    let stage = Stage::new(Some(ms(300)), limits());
    assert_eq!(business_code(&ask(&stage.service)), "app_launching");

    stage.set_front(THIRD);
    std::thread::sleep(ms(50));
    stage.jump();

    assert!(stage.wait_activated(1));
    assert_eq!(stage.activated(), [THIRD_PID]);
    assert!(stage.wait_front(THIRD));
}

#[test]
fn 用户刚操作过_目标跳上来也照样还() {
    // 输入监视连移动鼠标、滚动都算操作，用户在用电脑时几乎总是「刚操作过」，不能拿它当不还的理由。
    let stage = Stage::new(Some(ms(0)), limits());
    assert!(state(&stage.service).launched);

    *stage.idle.lock().unwrap() = 0.1;
    stage.jump();
    assert!(stage.wait_activated(1), "用户刚操作过也要还");
    assert_eq!(stage.activated(), [TEXTEDIT_PID]);
    assert!(stage.wait_front(TEXTEDIT));
    assert_eq!(state(&stage.service).focus_stolen, stolen(true));
}

#[test]
fn 用户自己切到目标_也被切回_计入_5_次() {
    // 分不清是用户切的还是目标自己跳的：启动期间一律当成被抢。这是用户接受的代价。
    let stage = Stage::new(Some(ms(0)), limits());
    assert!(state(&stage.service).launched);

    // 用户一直在操作（`idle` 为 0），自己把目标切到前台，切了 6 次。
    *stage.idle.lock().unwrap() = 0.0;
    for round in 1..=5 {
        stage.set_front(LAUNCHED);
        assert!(stage.wait_activated(round), "第 {round} 次也被切回");
        assert!(stage.wait_front(TEXTEDIT));
    }
    stage.set_front(LAUNCHED);
    std::thread::sleep(ms(100));
    assert_eq!(
        stage.activated().len(),
        5,
        "用户切的同样计数，5 次之后不再切回"
    );
    assert_eq!(stage.front().as_deref(), Some(LAUNCHED));
    assert_eq!(state(&stage.service).focus_stolen, stolen(false));
}

#[test]
fn 目标反复跳_还_5_次后不再还_回报没还回去() {
    let stage = Stage::new(Some(ms(0)), limits());
    assert!(state(&stage.service).launched);

    for round in 1..=5 {
        stage.jump();
        assert!(stage.wait_activated(round), "第 {round} 次要还");
        assert!(stage.wait_front(TEXTEDIT), "第 {round} 次要还回去");
    }
    stage.jump();
    std::thread::sleep(ms(100));
    assert_eq!(stage.activated().len(), 5, "第 6 次不还");
    assert_eq!(stage.front().as_deref(), Some(LAUNCHED));

    assert_eq!(state(&stage.service).focus_stolen, stolen(false));
    assert_eq!(state(&stage.service).focus_stolen, None);
}

#[test]
fn 系统不让还时_还_5_次后放弃_回报没还回去() {
    let stage = Stage::with(
        FakeSystem::new().rejecting_activation(),
        Some(ms(0)),
        limits(),
    );
    assert!(state(&stage.service).launched);

    stage.jump();
    assert!(stage.wait_activated(5));
    std::thread::sleep(ms(100));
    assert_eq!(stage.activated().len(), 5);

    assert_eq!(state(&stage.service).focus_stolen, stolen(false));
}

fn reads_stopped(stage: &Stage) -> bool {
    let before = *stage.front_reads.lock().unwrap();
    std::thread::sleep(ms(100));
    *stage.front_reads.lock().unwrap() == before
}

#[test]
fn 后台监视从发起启动就开始看前台() {
    let stage = Stage::new(None, limits());
    assert_eq!(business_code(&ask(&stage.service)), "app_launching");
    assert!(!reads_stopped(&stage), "还在盯");
}

#[test]
fn 目标退出后不再盯() {
    let mut launchable = launchable(Some(ms(0)));
    launchable.launch.as_mut().unwrap().exit_after = Some(ms(100));
    let system = FakeSystem::new().with_app(textedit()).with_app(launchable);
    let front_reads = system.front_reads.clone();
    let service = service_with(system, limits());

    assert!(state(&service).launched);
    std::thread::sleep(ms(200));

    let before = *front_reads.lock().unwrap();
    std::thread::sleep(ms(100));
    assert_eq!(*front_reads.lock().unwrap(), before, "目标退了不用再盯");
}

#[test]
fn 启动满时限后不再盯() {
    let stage = Stage::new(
        None,
        Limits {
            launch_wait: ms(20),
            launch_watch: ms(150),
            ..limits()
        },
    );
    assert_eq!(business_code(&ask(&stage.service)), "app_launching");

    std::thread::sleep(ms(250));
    stage.jump();
    assert!(reads_stopped(&stage));
    assert_eq!(stage.activated(), [0i32; 0]);
}

#[test]
fn 窗口出现后的时限一过就不再盯() {
    let stage = Stage::new(
        Some(ms(0)),
        Limits {
            focus_watch_after_window: ms(100),
            ..limits()
        },
    );
    assert!(state(&stage.service).launched);

    std::thread::sleep(ms(200));
    assert!(reads_stopped(&stage));
}
