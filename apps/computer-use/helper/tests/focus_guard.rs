//! 盯前台的判断逻辑：用捏造的时刻驱动，不睡觉、不碰系统。

use cu_helper::focus_guard::{
    FocusGuard, FocusGuardPolicy, FocusObservation, FocusVerdict, FrontApp, GuardEnd,
};
use std::time::{Duration, Instant};

const TARGET: &str = "com.example.target";
const TARGET_PID: i32 = 100;
const EDITOR_PID: i32 = 200;
const BROWSER_PID: i32 = 300;

fn target() -> FrontApp {
    FrontApp {
        pid: TARGET_PID,
        bundle_id: Some(TARGET.to_string()),
    }
}

fn editor() -> FrontApp {
    FrontApp {
        pid: EDITOR_PID,
        bundle_id: Some("com.apple.TextEdit".to_string()),
    }
}

fn browser() -> FrontApp {
    FrontApp {
        pid: BROWSER_PID,
        bundle_id: Some("com.apple.Safari".to_string()),
    }
}

const POLICY: FocusGuardPolicy = FocusGuardPolicy { max_restores: 5 };

/// 一次盯守。时刻都写成「开始之后多少毫秒」，用捏造的时钟。
struct Scene {
    start: Instant,
    guard: FocusGuard,
    target_running: bool,
}

impl Scene {
    fn new() -> Scene {
        Scene::with(POLICY)
    }

    fn with(policy: FocusGuardPolicy) -> Scene {
        let start = Instant::now();
        Scene {
            start,
            guard: FocusGuard::new(TARGET, policy, start + Duration::from_secs(60)),
            target_running: true,
        }
    }

    fn time(&self, millis: u64) -> Instant {
        self.start + Duration::from_millis(millis)
    }

    fn at(&mut self, millis: u64, front: &FrontApp) -> FocusVerdict {
        self.observe(millis, Some(front))
    }

    fn observe(&mut self, millis: u64, front: Option<&FrontApp>) -> FocusVerdict {
        let now = self.time(millis);
        self.guard.observe(FocusObservation {
            now,
            front,
            target_running: self.target_running,
        })
    }
}

fn restored_to(pid: i32) -> FocusVerdict {
    FocusVerdict {
        restore_to: Some(pid),
        stolen: Some(cu_protocol::FocusStolen {
            by: TARGET.to_string(),
            restored: true,
            other_app: false,
        }),
        ended: None,
    }
}

#[test]
fn 目标没到前台时什么都不做() {
    let mut scene = Scene::new();
    for (i, front) in [editor(), browser(), editor()].iter().enumerate() {
        assert_eq!(
            scene.at(i as u64 * 100, front),
            FocusVerdict::default(),
            "{front:?}"
        );
    }
}

#[test]
fn 目标跳上来_还给最近的非目标应用_并回报被抢() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    assert_eq!(scene.at(100, &target()), restored_to(EDITOR_PID));
}

#[test]
fn 等待中前台换到第三个应用_目标再跳_还给第三个() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    scene.at(100, &browser());
    assert_eq!(scene.at(200, &target()), restored_to(BROWSER_PID));
    // 还回去之后又切回第一个，再跳就还给第一个。
    scene.at(300, &editor());
    assert_eq!(scene.at(400, &target()), restored_to(EDITOR_PID));
}

#[test]
fn 反复跳_还满_5_次后不再还_回报没还回去_并结束() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    let mut clock = 100;
    for _ in 0..5 {
        assert_eq!(scene.at(clock, &target()), restored_to(EDITOR_PID));
        assert_eq!(scene.at(clock + 100, &editor()), FocusVerdict::default());
        clock += 200;
    }
    let verdict = scene.at(clock, &target());
    assert_eq!(verdict.restore_to, None, "第 6 次不还");
    assert!(!verdict.stolen.expect("要回报").restored);
    assert_eq!(verdict.ended, Some(GuardEnd::GaveUp));
}

#[test]
fn 一直还不回去_也最多还_5_次() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    for tick in 1..=5 {
        assert_eq!(scene.at(tick * 100, &target()), restored_to(EDITOR_PID));
    }
    let verdict = scene.at(600, &target());
    assert_eq!(verdict.restore_to, None);
    assert!(!verdict.stolen.expect("要回报").restored);
    assert_eq!(verdict.ended, Some(GuardEnd::GaveUp));
}

#[test]
fn 还的次数来自配置() {
    let mut scene = Scene::with(FocusGuardPolicy { max_restores: 2 });
    scene.at(0, &editor());
    assert_eq!(scene.at(1_000, &target()), restored_to(EDITOR_PID));
    scene.at(1_100, &editor());
    assert_eq!(scene.at(1_200, &target()), restored_to(EDITOR_PID));
    scene.at(1_300, &editor());
    assert_eq!(scene.at(1_400, &target()).ended, Some(GuardEnd::GaveUp));
}

#[test]
fn 不知道该还给谁时_回报没还回去_不结束_同一次只报一次() {
    let mut scene = Scene::new();
    let first = scene.at(0, &target());
    assert_eq!(first.restore_to, None);
    assert!(!first.stolen.expect("要回报").restored);
    assert_eq!(first.ended, None, "之后切走了还能接着盯");

    assert_eq!(scene.at(100, &target()), FocusVerdict::default());

    scene.at(200, &editor());
    assert_eq!(scene.at(300, &target()), restored_to(EDITOR_PID));
}

#[test]
fn 读不到前台时不动_仍记得之前的应用() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    assert_eq!(scene.observe(100, None), FocusVerdict::default());
    assert_eq!(scene.at(200, &target()), restored_to(EDITOR_PID));
}

#[test]
fn 到时限就结束_时限之后再跳不管() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    let verdict = scene.at(60_000, &target());
    assert_eq!(
        verdict,
        FocusVerdict {
            ended: Some(GuardEnd::TimeUp),
            ..FocusVerdict::default()
        }
    );
}

#[test]
fn 结束时刻只能提前_不能延长() {
    let mut scene = Scene::new();
    scene.at(0, &editor());

    let later = scene.time(120_000);
    scene.guard.stop_at(later);
    assert_eq!(scene.at(59_000, &editor()), FocusVerdict::default());

    let earlier = scene.time(59_500);
    scene.guard.stop_at(earlier);
    assert_eq!(scene.at(59_500, &editor()).ended, Some(GuardEnd::TimeUp));
}

#[test]
fn 目标退出就结束_还没起来不算退出() {
    let mut scene = Scene::new();
    scene.target_running = false;
    assert_eq!(scene.at(0, &editor()), FocusVerdict::default(), "还没起来");
    scene.target_running = true;
    assert_eq!(scene.at(100, &editor()), FocusVerdict::default());
    scene.target_running = false;
    assert_eq!(scene.at(200, &editor()).ended, Some(GuardEnd::TargetExited));
}

#[test]
fn 结束之后不再有动作() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    scene.at(60_000, &editor());
    let verdict = scene.at(60_100, &target());
    assert_eq!(verdict.restore_to, None);
    assert_eq!(verdict.stolen, None);
    assert_eq!(verdict.ended, Some(GuardEnd::TimeUp), "结束的原因不变");
}

#[test]
fn 包名大小写不同也认_回报用系统登记的包名() {
    let mut scene = Scene::new();
    scene.at(0, &editor());
    let registered = FrontApp {
        pid: TARGET_PID,
        bundle_id: Some("COM.Example.Target".to_string()),
    };
    let verdict = scene.at(100, &registered);
    assert_eq!(verdict.restore_to, Some(EDITOR_PID));
    assert_eq!(verdict.stolen.expect("要回报").by, "COM.Example.Target");
}

#[test]
fn 没有包名的应用算非目标_可以还给它() {
    let mut scene = Scene::new();
    let unbundled = FrontApp {
        pid: 400,
        bundle_id: None,
    };
    assert_eq!(scene.at(0, &unbundled), FocusVerdict::default());
    assert_eq!(scene.at(100, &target()), restored_to(400));
}
