//! 占用：一个窗口同一时刻只给一个会话，不同窗口（含同一应用的不同窗口）可以同时用；
//! 托盘「停止」既释放这个会话的占用，也让进行中的调用被取消。托盘按会话列出在用的应用。

use ftai_plugin_computer_use::occupancy::{
    Busy, CallRefusal, InUse, Occupancy, OwnerTurn, UsedApp,
};

const APP: &str = "com.apple.TextEdit";
const NAME: &str = "文本编辑";
/// 文本编辑的两个窗口。
const W1: u32 = 101;
const W2: u32 = 102;

const NOTES: &str = "com.apple.Notes";
const NOTES_NAME: &str = "备忘录";
/// 备忘录的一个窗口。
const N1: u32 = 201;

fn busy(session_id: &str, bundle_id: &str, app_name: &str, window_id: u32) -> Busy {
    Busy {
        session_id: session_id.to_string(),
        bundle_id: bundle_id.to_string(),
        app_name: app_name.to_string(),
        window_id,
    }
}

fn used(bundle_id: &str, app_name: &str) -> UsedApp {
    UsedApp {
        bundle_id: bundle_id.to_string(),
        app_name: app_name.to_string(),
    }
}

/// 托盘里的会话顺序。
fn sessions(occupancy: &Occupancy) -> Vec<String> {
    occupancy
        .in_use()
        .into_iter()
        .map(|entry| entry.session_id)
        .collect()
}

/// 托盘里这个会话下的应用（包名），按托盘里的顺序；会话不在托盘里为 `None`。
fn apps_of(occupancy: &Occupancy, session_id: &str) -> Option<Vec<String>> {
    occupancy
        .in_use()
        .into_iter()
        .find(|entry| entry.session_id == session_id)
        .map(|entry| entry.apps.into_iter().map(|app| app.bundle_id).collect())
}

fn sorted(mut windows: Vec<u32>) -> Vec<u32> {
    windows.sort_unstable();
    windows
}

// ---------- 按窗口占用 ----------

#[test]
fn 不同窗口可以同时用_同一窗口别的会话报忙并写明占用方() {
    let occupancy = Occupancy::new();
    let _s1 = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    assert!(occupancy.acquire("s2", 1, W2, APP, NAME).is_ok());
    assert!(occupancy.acquire("s3", 1, N1, NOTES, NOTES_NAME).is_ok());
    assert_eq!(
        occupancy.acquire("s2", 1, W1, APP, NAME).err(),
        Some(busy("s1", APP, NAME, W1))
    );
}

#[test]
fn 占用方轮末_停止或归档之后_别的会话能取到那个窗口() {
    for release in [
        (|o: &Occupancy| o.release_turn("s1", 1)) as fn(&Occupancy),
        |o| o.stop("s1", 1),
        |o| o.release_session("s1"),
    ] {
        let occupancy = Occupancy::new();
        let _lease = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
        release(&occupancy);
        assert!(occupancy.acquire("s2", 1, W1, APP, NAME).is_ok());
    }
}

#[test]
fn 同一会话反复取同一个窗口_一轮里取多个窗口_都不报忙_这一轮结束全部放掉() {
    let occupancy = Occupancy::new();
    let _a = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _b = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _c = occupancy.acquire("s1", 1, W2, APP, NAME).unwrap();
    let _d = occupancy.acquire("s1", 1, N1, NOTES, NOTES_NAME).unwrap();
    assert_eq!(
        occupancy.acquire("s2", 1, N1, NOTES, NOTES_NAME).err(),
        Some(busy("s1", NOTES, NOTES_NAME, N1))
    );

    occupancy.release_turn("s1", 1);
    for (window, bundle, name) in [(W1, APP, NAME), (W2, APP, NAME), (N1, NOTES, NOTES_NAME)] {
        assert!(
            occupancy.acquire("s2", 1, window, bundle, name).is_ok(),
            "窗口 {window} 已放掉"
        );
    }
}

#[test]
fn 别的会话与更早的轮次结束不影响占用_后面的轮次结束释放() {
    let occupancy = Occupancy::new();
    let _lease = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    occupancy.release_turn("s2", 1);
    // 迟到的旧 turn/end 不能放掉新一轮的占用。
    occupancy.release_turn("s1", 0);
    assert_eq!(occupancy.owner_turn("s1"), Some(1));
    // 同一会话的轮次严格递增：后一轮结束说明占用的那一轮早已结束（它可能因落盘出错没记下 turn/end）。
    occupancy.release_turn("s1", 2);
    assert_eq!(occupancy.owner_turn("s1"), None);
}

#[test]
fn 会话归档只放这个会话的_别的会话的锁还在() {
    let occupancy = Occupancy::new();
    let _s1 = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _s2 = occupancy.acquire("s2", 1, W2, APP, NAME).unwrap();
    occupancy.release_session("s1");
    assert!(occupancy.acquire("s3", 1, W1, APP, NAME).is_ok());
    assert_eq!(
        occupancy.acquire("s3", 1, W2, APP, NAME).err(),
        Some(busy("s2", APP, NAME, W2))
    );
}

#[test]
fn 关窗口只放自己占着的那一个窗口_同一应用没有窗口了才从托盘消失() {
    let occupancy = Occupancy::new();
    let _a = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _b = occupancy.acquire("s1", 1, W2, APP, NAME).unwrap();

    // 窗口归别的会话：不替它放。
    occupancy.release_window("s2", W1);
    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, NAME).err(),
        Some(busy("s1", APP, NAME, W1))
    );

    occupancy.release_window("s1", W1);
    assert!(occupancy.acquire("s3", 1, W1, APP, NAME).is_ok());
    assert_eq!(apps_of(&occupancy, "s1"), Some(vec![APP.to_string()]));

    occupancy.release_window("s1", W2);
    assert_eq!(apps_of(&occupancy, "s1"), None);
}

#[test]
fn 同一窗口换了包名_托盘里只有新的应用() {
    let occupancy = Occupancy::new();
    let _a = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _b = occupancy.acquire("s1", 1, W1, NOTES, NOTES_NAME).unwrap();
    assert_eq!(apps_of(&occupancy, "s1"), Some(vec![NOTES.to_string()]));
}

// ---------- 交给小程序的 others ----------

#[test]
fn others_只列同一应用里别的会话占着的窗口() {
    let occupancy = Occupancy::new();
    let _a = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    assert!(occupancy.others("s1", APP).is_empty(), "只有自己占的：空");

    let _b = occupancy.acquire("s2", 1, W2, APP, NAME).unwrap();
    let _c = occupancy.acquire("s2", 1, N1, NOTES, NOTES_NAME).unwrap();
    assert_eq!(occupancy.others("s1", APP), [W2]);
    assert_eq!(
        occupancy.others("s1", &NOTES.to_uppercase()),
        [N1],
        "包名不分大小写"
    );
    assert_eq!(sorted(occupancy.others("s3", APP)), [W1, W2]);
    assert!(occupancy.others("s1", "com.example.unused").is_empty());
}

// ---------- 占用方那一轮其实已经结束（`turn/end` 的通知还在排队） ----------

#[test]
fn 取锁时占用方那一轮已经结束_放掉再取_没结束照常报忙() {
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let refused = occupancy.acquire_reclaiming("s2", 1, W1, APP, NAME, |_, _| OwnerTurn::Running);
    assert_eq!(refused.err(), Some(busy("s1", APP, NAME, W1)));

    let lease = occupancy.acquire_reclaiming("s2", 1, W1, APP, NAME, |owner, turn| {
        if (owner, turn) == ("s1", 1) {
            OwnerTurn::Ended
        } else {
            OwnerTurn::Running
        }
    });
    assert!(lease.is_ok());
    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, NAME).err(),
        Some(busy("s2", APP, NAME, W1))
    );
}

#[test]
fn 取锁核对期间占用方换入新一轮_按核对的那一轮放_不放掉新一轮() {
    // 核对「s1 第 1 轮已结束」与释放之间，s1 可能已经开始第 2 轮、重新取得这个窗口。
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let refused = occupancy.acquire_reclaiming("s2", 1, W1, APP, NAME, |_, _| {
        let _new = occupancy.acquire("s1", 2, W1, APP, NAME).unwrap();
        OwnerTurn::Ended
    });
    assert_eq!(refused.err(), Some(busy("s1", APP, NAME, W1)));
    assert_eq!(occupancy.owner_turn("s1"), Some(2));
}

#[test]
fn reclaim_占用方那一轮已经结束_放掉并返回真_没结束或没人占返回假() {
    let occupancy = Occupancy::new();
    assert!(!occupancy.reclaim(W1, |_, _| OwnerTurn::Ended), "没人占");

    let _s1 = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();
    let _s3 = occupancy.acquire("s3", 5, W2, APP, NAME).unwrap();
    assert!(!occupancy.reclaim(W1, |_, _| OwnerTurn::Running));
    assert_eq!(occupancy.others("s2", APP).len(), 2);

    assert!(occupancy.reclaim(W1, |owner, turn| {
        if (owner, turn) == ("s1", 3) {
            OwnerTurn::Ended
        } else {
            OwnerTurn::Running
        }
    }));
    assert_eq!(occupancy.others("s2", APP), [W2], "只放已结束的那个占用方");
    assert_eq!(apps_of(&occupancy, "s1"), None);
}

#[test]
fn reclaim_核对期间占用方换入新一轮_不放掉新一轮() {
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    occupancy.reclaim(W1, |_, _| {
        let _new = occupancy.acquire("s1", 2, W1, APP, NAME).unwrap();
        OwnerTurn::Ended
    });
    assert_eq!(occupancy.others("s2", APP), [W1]);
    assert_eq!(occupancy.owner_turn("s1"), Some(2));
}

// ---------- begin（读状态不填窗口号，窗口还不知道） ----------

#[test]
fn begin_之后托盘马上有这个会话与应用_找得到这一轮_但不占窗口() {
    let occupancy = Occupancy::new();
    let _lease = occupancy.begin("s1", 3, APP, NAME);
    assert_eq!(
        occupancy.in_use(),
        [InUse {
            session_id: "s1".to_string(),
            apps: vec![used(APP, NAME)],
        }]
    );
    assert_eq!(
        occupancy.owner_turn("s1"),
        Some(3),
        "托盘的停止找得到这一轮"
    );
    assert!(occupancy.others("s2", APP).is_empty());
    assert!(occupancy.acquire("s2", 1, W1, APP, NAME).is_ok());
}

#[test]
fn cancel_begin_一次撤一次_只撤这个应用_还占着窗口时应用照旧在() {
    let occupancy = Occupancy::new();
    let _a = occupancy.begin("s1", 1, APP, NAME);
    let _b = occupancy.begin("s1", 1, APP, NAME);
    let _c = occupancy.begin("s1", 1, NOTES, NOTES_NAME);
    occupancy.cancel_begin("s1", 1, APP);
    assert_eq!(
        apps_of(&occupancy, "s1"),
        Some(vec![NOTES.to_string(), APP.to_string()])
    );
    occupancy.cancel_begin("s1", 1, APP);
    assert_eq!(apps_of(&occupancy, "s1"), Some(vec![NOTES.to_string()]));

    let _d = occupancy.begin("s1", 1, APP, NAME);
    let _window = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    occupancy.cancel_begin("s1", 1, APP);
    assert_eq!(
        apps_of(&occupancy, "s1"),
        Some(vec![APP.to_string(), NOTES.to_string()])
    );
}

#[test]
fn begin_记的应用随轮末_停止或归档消失() {
    for release in [
        (|o: &Occupancy| o.release_turn("s1", 1)) as fn(&Occupancy),
        |o| o.stop("s1", 1),
        |o| o.release_session("s1"),
    ] {
        let occupancy = Occupancy::new();
        let _lease = occupancy.begin("s1", 1, APP, NAME);
        release(&occupancy);
        assert!(occupancy.in_use().is_empty());
    }
}

// ---------- 托盘的顺序 ----------

#[test]
fn 托盘里会话与应用都按最近使用排_同一应用的几个窗口与_begin_只算一个() {
    let occupancy = Occupancy::new();
    let _a = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    let _b = occupancy.acquire("s2", 1, N1, NOTES, NOTES_NAME).unwrap();
    assert_eq!(sessions(&occupancy), ["s2", "s1"]);

    let _c = occupancy.begin("s1", 1, NOTES, NOTES_NAME);
    let _d = occupancy.acquire("s1", 1, W2, APP, NAME).unwrap();
    assert_eq!(sessions(&occupancy), ["s1", "s2"]);
    assert_eq!(
        occupancy.in_use()[0],
        InUse {
            session_id: "s1".to_string(),
            apps: vec![used(APP, NAME), used(NOTES, NOTES_NAME)],
        }
    );
}

#[test]
fn 学到应用名之后_各会话的托盘与报忙里都换成名字_先后不变() {
    let occupancy = Occupancy::new();
    let _a = occupancy.acquire("s1", 1, W1, APP, APP).unwrap();
    let _b = occupancy.acquire("s1", 1, N1, NOTES, NOTES).unwrap();
    let _c = occupancy.acquire("s2", 1, W2, APP, APP).unwrap();
    occupancy.rename_app(&APP.to_uppercase(), NAME);
    assert_eq!(
        occupancy.in_use(),
        [
            InUse {
                session_id: "s2".to_string(),
                apps: vec![used(APP, NAME)],
            },
            InUse {
                session_id: "s1".to_string(),
                apps: vec![used(NOTES, NOTES), used(APP, NAME)],
            },
        ]
    );
    assert_eq!(
        occupancy.acquire("s3", 1, W1, APP, APP).err(),
        Some(busy("s1", APP, NAME, W1))
    );
}

// ---------- 停止 ----------

#[tokio::test]
async fn 停止会释放占用并取消进行中的调用() {
    let occupancy = Occupancy::new();
    let lease = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    assert_eq!(lease.check(), Ok(()));

    let mut cancelled = lease.cancelled();
    assert!(futures::poll!(&mut cancelled).is_pending());
    occupancy.stop("s1", 1);
    assert!(futures::poll!(&mut cancelled).is_ready());

    assert_eq!(lease.check(), Err(CallRefusal::Stopped));
    assert_eq!(apps_of(&occupancy, "s1"), None);
    assert!(occupancy.acquire("s2", 1, W1, APP, NAME).is_ok());
}

#[test]
fn 停止放掉这一轮与更早轮次的占用_不动更晚轮次() {
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 2, W1, APP, NAME).unwrap();
    let _begun = occupancy.begin("s1", 2, NOTES, NOTES_NAME);
    let now = occupancy.acquire("s1", 3, W2, APP, NAME).unwrap();
    occupancy.stop("s1", 3);
    assert_eq!(apps_of(&occupancy, "s1"), None);
    assert_eq!(now.check(), Err(CallRefusal::Stopped));

    let later = occupancy.acquire("s1", 5, W1, APP, NAME).unwrap();
    occupancy.stop("s1", 4);
    assert_eq!(later.check(), Ok(()));
    assert_eq!(apps_of(&occupancy, "s1"), Some(vec![APP.to_string()]));
}

#[test]
fn 停止之后同一轮的调用拿到停止的租约_什么都不记_下一轮照常() {
    let occupancy = Occupancy::new();
    let _lease = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();
    occupancy.stop("s1", 3);

    let late = [
        occupancy.acquire("s1", 3, W1, APP, NAME).unwrap(),
        occupancy.acquire("s1", 3, W2, APP, NAME).unwrap(),
        occupancy
            .acquire_reclaiming("s1", 3, W1, APP, NAME, |_, _| OwnerTurn::Running)
            .unwrap(),
        occupancy.begin("s1", 3, NOTES, NOTES_NAME),
    ];
    for lease in &late {
        assert_eq!(lease.check(), Err(CallRefusal::Stopped));
    }
    assert_eq!(apps_of(&occupancy, "s1"), None);
    assert_eq!(occupancy.owner_turn("s1"), None);

    let next = occupancy.acquire("s1", 4, W1, APP, NAME).unwrap();
    assert_eq!(next.check(), Ok(()));
    assert_eq!(
        occupancy.acquire("s2", 1, W1, APP, NAME).err(),
        Some(busy("s1", APP, NAME, W1))
    );
}

#[test]
fn 归档之后记着的那一轮再来的调用不记_下一轮照常_什么都没记着时不挡() {
    for hold in [
        (|o: &Occupancy| drop(o.acquire("s1", 3, W1, APP, NAME))) as fn(&Occupancy),
        |o| drop(o.begin("s1", 3, APP, NAME)),
    ] {
        let occupancy = Occupancy::new();
        hold(&occupancy);
        occupancy.release_session("s1");
        let late = occupancy.acquire("s1", 3, W1, APP, NAME).unwrap();
        assert_eq!(late.check(), Err(CallRefusal::Stopped));
        assert_eq!(apps_of(&occupancy, "s1"), None);
        let next = occupancy.acquire("s1", 4, W1, APP, NAME).unwrap();
        assert_eq!(next.check(), Ok(()));
    }

    let occupancy = Occupancy::new();
    occupancy.release_session("s1");
    let first = occupancy.acquire("s1", 1, W1, APP, NAME).unwrap();
    assert_eq!(first.check(), Ok(()));
}
