//! 占用：同一时刻只让一个会话操作电脑；横幅「停止」既释放占用，
//! 也让进行中的调用被取消。

use std::time::Duration;

use ftai_plugin_computer_use::occupancy::{CallRefusal, Occupancy};
use serde_json::json;

const APP: &str = "com.apple.TextEdit";
const NAME: &str = "文本编辑";

#[test]
fn 场景8_另一个会话正在占用时本次调用报忙() {
    let occupancy = Occupancy::new();
    let _lease = occupancy
        .acquire("s1", 1, APP, NAME)
        .expect("第一个会话能占用");
    match occupancy.acquire("s2", 1, APP, NAME) {
        Err(busy) => {
            assert_eq!(busy.session_id, "s1");
            assert_eq!(busy.bundle_id, APP);
            assert_eq!(busy.app_name, NAME);
        }
        Ok(_) => panic!("另一个会话正在用，不能放行"),
    }
}

#[test]
fn 占用的横幅显示谁在用哪个应用() {
    let occupancy = Occupancy::new();
    assert!(occupancy.busy().is_none());
    let _lease = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    assert_eq!(
        serde_json::to_value(occupancy.busy().unwrap()).unwrap(),
        json!({ "sessionId": "s1", "bundleId": APP, "appName": NAME })
    );
}

#[test]
fn 同一个会话再取占用是幂等的() {
    let occupancy = Occupancy::new();
    let _first = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    // 同一会话的不同调用：自己占着自己，不算冲突。
    let _second = occupancy.acquire("s1", 1, APP, NAME).unwrap();
}

#[test]
fn 自己的轮次结束会释放占用() {
    let occupancy = Occupancy::new();
    let _lease = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    occupancy.release_turn("s1", 1);
    assert!(occupancy.busy().is_none());
    assert!(occupancy.acquire("s2", 1, APP, NAME).is_ok());
}

#[test]
fn 别的会话与更早的轮次结束不影响占用_后面的轮次结束释放() {
    let occupancy = Occupancy::new();
    let _lease = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    occupancy.release_turn("s2", 1);
    assert_eq!(occupancy.busy().unwrap().session_id, "s1");
    // 占用会话**更早**的轮次结束不释放：迟到的旧 turn/end 不能放掉新一轮的占用。
    occupancy.release_turn("s1", 0);
    assert_eq!(occupancy.busy().unwrap().session_id, "s1");
    // 占用会话**后面**的轮次结束则释放：同一会话的轮次严格递增，后一轮结束说明占用的那一轮早已结束
    // （它可能因落盘出错没记下 turn/end，MR !78 评审）。
    occupancy.release_turn("s1", 2);
    assert!(occupancy.busy().is_none());
}

#[test]
fn 会话归档时直接释放() {
    let occupancy = Occupancy::new();
    let _lease = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    occupancy.release_session("s1");
    assert!(occupancy.busy().is_none());
    assert!(occupancy.acquire("s2", 1, APP, NAME).is_ok());
}

#[tokio::test]
async fn 场景9_停止会释放占用并取消进行中的调用() {
    let occupancy = Occupancy::new();
    let lease = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    assert_eq!(lease.check(), Ok(()), "还没停，可以继续");

    let cancelled = lease.cancelled();
    occupancy.stop("s1", 1);
    tokio::time::timeout(Duration::from_secs(1), cancelled)
        .await
        .expect("点停止之后，进行中的调用要立刻被取消");

    assert_eq!(
        lease.check(),
        Err(CallRefusal::Stopped),
        "本轮剩余调用一律取消"
    );
    assert!(occupancy.busy().is_none(), "停止同时释放占用");
    assert!(occupancy.acquire("s2", 1, APP, NAME).is_ok());
}

#[tokio::test]
async fn 停止别的轮次不取消本轮的调用() {
    let occupancy = Occupancy::new();
    let lease = occupancy.acquire("s1", 2, APP, NAME).unwrap();
    occupancy.stop("s1", 1);
    assert_eq!(lease.check(), Ok(()));
}

#[tokio::test]
async fn 停止之后新的调用重新要授权与占用() {
    let occupancy = Occupancy::new();
    let lease = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    occupancy.stop("s1", 1);
    assert_eq!(lease.check(), Err(CallRefusal::Stopped));
    // 停止不封死会话：下一轮重新取占用照常可以。
    assert!(occupancy.acquire("s1", 2, APP, NAME).is_ok());
}

// ---------- 报忙前核对占用方是否已结束（MR !80 评审） ----------

#[test]
fn 占用方那一轮已经结束_放掉再取() {
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    let mut asked = None;
    let lease = occupancy.acquire_reclaiming("s2", 1, APP, NAME, |owner, owner_turn| {
        asked = Some((owner.to_string(), owner_turn));
        true
    });
    assert!(lease.is_ok(), "s1 那一轮已经结束，s2 能取得占用");
    assert_eq!(
        asked,
        Some(("s1".to_string(), 1)),
        "问的是占用方和它占用的那一轮"
    );
    assert_eq!(occupancy.busy().unwrap().session_id, "s2");
}

#[test]
fn 占用方那一轮还没结束_照常报忙() {
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    let refused = occupancy.acquire_reclaiming("s2", 1, APP, NAME, |_, _| false);
    assert_eq!(
        refused.err().map(|busy| busy.session_id),
        Some("s1".to_string())
    );
    assert_eq!(occupancy.owner_turn("s1"), Some(1));
}

#[test]
fn 核对期间占用方换入新一轮_按核对的那一轮放_不放掉新一轮() {
    // 宿主是多线程运行时：核对「s1 第 1 轮已结束」与释放之间，s1 可能已经开始第 2 轮、重新取得占用。
    // 释放只能按核对过的第 1 轮放，再读一次轮次会读到 2，把正在运行的第 2 轮放掉。
    let occupancy = Occupancy::new();
    let _old = occupancy.acquire("s1", 1, APP, NAME).unwrap();
    let refused = occupancy.acquire_reclaiming("s2", 1, APP, NAME, |owner, owner_turn| {
        assert_eq!((owner, owner_turn), ("s1", 1));
        let _new = occupancy
            .acquire("s1", 2, APP, NAME)
            .expect("s1 自己再取是幂等的");
        true
    });
    assert_eq!(
        refused.err().map(|busy| busy.session_id),
        Some("s1".to_string()),
        "s1 的第 2 轮还在跑，s2 不能取得占用"
    );
    assert_eq!(occupancy.owner_turn("s1"), Some(2), "第 2 轮的占用还在");
}
