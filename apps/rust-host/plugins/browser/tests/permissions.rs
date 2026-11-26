//! 站点与上传权限的判定（由 0.12 的 `permissions.test.ts` 翻译）：判定顺序、同站合并、本轮记忆、三种授权范围与坏站点。依赖都换成
//! 可控的替身，判定本身不碰宿主服务。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_plugin_browser::permissions::{
    BrowserPermissionAsk, BrowserPermissionGrant, BrowserPermissions, CANCELLED, CardAnswer,
    DECLINED, Kind, Mode, PermissionCall, PermissionDeps, PermissionResult, normalize_site_origin,
};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::oneshot;

const SITE: &str = "https://shop.example";

fn ask(overrides: Value) -> Value {
    let mut ask = json!({ "kind": "access", "origin": SITE, "url": format!("{SITE}/cart"), "browser": "builtin" });
    for (key, value) in overrides.as_object().unwrap() {
        ask[key] = value.clone();
    }
    ask
}

#[derive(Default)]
struct Fake {
    mode: Option<Mode>,
    always: HashMap<Kind, HashSet<String>>,
    session: HashMap<String, HashMap<Kind, HashSet<String>>>,
    answer: Option<CardAnswer>,
    /// 下一张卡先挂着，测试里再给答复。
    held: Option<oneshot::Receiver<CardAnswer>>,
    asked: Vec<BrowserPermissionAsk>,
    session_grants: usize,
    reviews: usize,
    next_review: VecDeque<PermissionResult>,
    always_checks: usize,
    fail_always_once: bool,
}

struct Deps(Arc<Mutex<Fake>>);

impl PermissionDeps for Deps {
    fn allows_always(&self, kind: Kind, origin: &str) -> BoxFuture<'_, anyhow::Result<bool>> {
        let mut fake = self.0.lock().unwrap();
        fake.always_checks += 1;
        let result = if std::mem::take(&mut fake.fail_always_once) {
            Err(anyhow::anyhow!("disk"))
        } else {
            Ok(fake
                .always
                .get(&kind)
                .is_some_and(|set| set.contains(origin)))
        };
        async move { result }.boxed()
    }

    fn grant_always(&self, kind: Kind, origin: &str) -> BoxFuture<'_, anyhow::Result<()>> {
        self.0
            .lock()
            .unwrap()
            .always
            .entry(kind)
            .or_default()
            .insert(origin.to_owned());
        async { Ok(()) }.boxed()
    }

    fn allows_session(&self, call: &PermissionCall, kind: Kind, origin: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .session
            .get(&call.session_id)
            .and_then(|kinds| kinds.get(&kind))
            .is_some_and(|set| set.contains(origin))
    }

    fn grant_session(&self, call: &PermissionCall, kind: Kind, origin: &str) {
        let mut fake = self.0.lock().unwrap();
        fake.session_grants += 1;
        fake.session
            .entry(call.session_id.clone())
            .or_default()
            .entry(kind)
            .or_default()
            .insert(origin.to_owned());
    }

    fn mode(&self, _call: &PermissionCall) -> Mode {
        self.0.lock().unwrap().mode.unwrap_or(Mode::Ask)
    }

    fn review(
        &self,
        _call: &PermissionCall,
        _ask: &BrowserPermissionAsk,
    ) -> BoxFuture<'_, PermissionResult> {
        let mut fake = self.0.lock().unwrap();
        fake.reviews += 1;
        let result = fake
            .next_review
            .pop_front()
            .unwrap_or(PermissionResult::Allowed);
        async move { result }.boxed()
    }

    fn ask_user(
        &self,
        _call: &PermissionCall,
        ask: &BrowserPermissionAsk,
    ) -> BoxFuture<'_, CardAnswer> {
        let mut fake = self.0.lock().unwrap();
        fake.asked.push(ask.clone());
        let held = fake.held.take();
        let answer = fake
            .answer
            .clone()
            .unwrap_or(CardAnswer::Accept(BrowserPermissionGrant::Session));
        async move {
            match held {
                Some(held) => held.await.unwrap_or(CardAnswer::Cancel),
                None => answer,
            }
        }
        .boxed()
    }
}

struct Harness {
    fake: Arc<Mutex<Fake>>,
    permissions: Arc<BrowserPermissions>,
    seq: Mutex<u32>,
}

fn harness(mode: Mode) -> Harness {
    let fake = Arc::new(Mutex::new(Fake {
        mode: Some(mode),
        ..Fake::default()
    }));
    Harness {
        permissions: BrowserPermissions::new(Arc::new(Deps(fake.clone()))),
        fake,
        seq: Mutex::new(0),
    }
}

impl Harness {
    fn request_in(
        &self,
        value: Value,
        session: &str,
        turn: u64,
    ) -> BoxFuture<'static, PermissionResult> {
        let mut seq = self.seq.lock().unwrap();
        *seq += 1;
        self.permissions.request(
            PermissionCall {
                session_id: session.into(),
                turn,
                call_id: format!("c{seq}"),
            },
            serde_json::from_value(value).unwrap(),
        )
    }

    async fn request(&self, value: Value) -> PermissionResult {
        self.request_in(value, "s1", 1).await
    }

    fn asked(&self) -> usize {
        self.fake.lock().unwrap().asked.len()
    }

    fn answer_with(&self, answer: CardAnswer) {
        self.fake.lock().unwrap().answer = Some(answer);
    }

    fn hold_card(&self) -> oneshot::Sender<CardAnswer> {
        let (sender, receiver) = oneshot::channel();
        self.fake.lock().unwrap().held = Some(receiver);
        sender
    }

    async fn wait_for_cards(&self, count: usize) {
        for _ in 0..200 {
            if self.asked() >= count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("expected {count} cards, saw {}", self.asked());
    }
}

// ── 站点规范化 ─────────────────────────────────────────────────────────────

#[test]
fn only_http_origins_themselves_count_as_sites() {
    assert_eq!(
        normalize_site_origin(&json!("https://A.example:443")).as_deref(),
        Some("https://a.example")
    );
    assert_eq!(
        normalize_site_origin(&json!("http://a.example:8080")).as_deref(),
        Some("http://a.example:8080")
    );
    for bad in [
        json!("https://a.example/path"),
        json!("https://a.example/?q=1"),
        json!("https://user@a.example"),
        json!("file:///tmp/a.html"),
        json!(42),
    ] {
        assert_eq!(normalize_site_origin(&bad), None, "{bad}");
    }
}

#[tokio::test]
async fn unrecognizable_sites_are_declined_without_asking() {
    let h = harness(Mode::Ask);
    assert_eq!(
        h.request(ask(json!({ "origin": "about:blank" }))).await,
        DECLINED
    );
    assert_eq!(h.asked(), 0);
}

// ── 判定顺序 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn full_access_allows_without_checking_lists_or_asking() {
    let h = harness(Mode::Full);
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.fake.lock().unwrap().always_checks, 0);
    assert_eq!(h.asked(), 0);
}

#[tokio::test]
async fn always_allowed_comes_first_and_session_grants_also_pass() {
    let h = harness(Mode::Ask);
    h.fake
        .lock()
        .unwrap()
        .always
        .entry(Kind::Access)
        .or_default()
        .insert(SITE.into());
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    h.fake.lock().unwrap().always.clear();
    h.fake
        .lock()
        .unwrap()
        .session
        .entry("s1".into())
        .or_default()
        .entry(Kind::Access)
        .or_default()
        .insert(SITE.into());
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.asked(), 0);
}

#[tokio::test]
async fn a_session_grant_stops_asking_in_this_conversation_only() {
    let h = harness(Mode::Ask);
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.fake.lock().unwrap().session_grants, 1);
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.asked(), 1);
    h.request_in(ask(json!({})), "s2", 1).await;
    assert_eq!(h.asked(), 2);
}

#[tokio::test]
async fn always_grants_are_written_to_the_permanent_list_and_not_the_session() {
    let h = harness(Mode::Ask);
    h.answer_with(CardAnswer::Accept(BrowserPermissionGrant::Always));
    assert_eq!(
        h.request(ask(json!({ "kind": "upload", "paths": ["/tmp/a.txt"] })))
            .await,
        PermissionResult::Allowed
    );
    assert!(h.fake.lock().unwrap().always[&Kind::Upload].contains(SITE));
    assert_eq!(h.fake.lock().unwrap().session_grants, 0);
}

#[tokio::test]
async fn both_browsers_share_the_grants() {
    let h = harness(Mode::Ask);
    h.request(ask(json!({ "browser": "builtin" }))).await;
    assert_eq!(
        h.request(ask(json!({ "browser": "chrome" }))).await,
        PermissionResult::Allowed
    );
    assert_eq!(h.asked(), 1);
}

#[tokio::test]
async fn access_and_upload_are_granted_separately() {
    let h = harness(Mode::Ask);
    h.request(ask(json!({}))).await;
    h.request(ask(json!({ "kind": "upload", "paths": ["/tmp/a.txt"] })))
        .await;
    assert_eq!(h.asked(), 2);
}

// ── 本轮记忆 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_declined_card_is_remembered_for_the_turn() {
    let h = harness(Mode::Ask);
    h.answer_with(CardAnswer::Decline);
    assert_eq!(h.request(ask(json!({}))).await, DECLINED);
    assert_eq!(h.request(ask(json!({}))).await, DECLINED);
    assert_eq!(h.asked(), 1);
    h.request_in(ask(json!({})), "s1", 2).await;
    assert_eq!(h.asked(), 2);
}

#[tokio::test]
async fn a_withdrawn_card_is_cancelled_and_not_remembered() {
    let h = harness(Mode::Ask);
    h.answer_with(CardAnswer::Cancel);
    assert_eq!(h.request(ask(json!({}))).await, CANCELLED);
    h.answer_with(CardAnswer::Accept(BrowserPermissionGrant::Once));
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.asked(), 2);
}

#[tokio::test]
async fn reviews_are_remembered_for_the_turn_and_forgotten_after_it() {
    let h = harness(Mode::Guardian);
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.request(ask(json!({}))).await, PermissionResult::Allowed);
    assert_eq!(h.fake.lock().unwrap().reviews, 1);
    let denied = PermissionResult::ReviewDenied {
        reason: "与任务无关".into(),
    };
    h.fake.lock().unwrap().next_review.push_back(denied.clone());
    let other = ask(json!({ "origin": "https://other.example", "url": "https://other.example/" }));
    assert_eq!(h.request(other.clone()).await, denied);
    assert_eq!(h.request(other.clone()).await, denied);
    assert_eq!(h.fake.lock().unwrap().reviews, 2);
    h.permissions.end_turn("s1");
    h.request(other).await;
    assert_eq!(h.fake.lock().unwrap().reviews, 3);
    assert_eq!(h.asked(), 0);
}

#[tokio::test]
async fn a_withdrawn_review_is_cancelled_and_not_remembered() {
    let h = harness(Mode::Guardian);
    h.fake.lock().unwrap().next_review.push_back(CANCELLED);
    assert_eq!(h.request(ask(json!({}))).await, CANCELLED);
    h.request(ask(json!({}))).await;
    assert_eq!(h.fake.lock().unwrap().reviews, 2);
}

// ── 同站合并 ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn concurrent_requests_for_the_same_site_share_one_card_showing_the_first() {
    let h = harness(Mode::Ask);
    let card = h.hold_card();
    let first = tokio::spawn(h.request_in(ask(json!({ "url": format!("{SITE}/a") })), "s1", 1));
    let second = tokio::spawn(h.request_in(ask(json!({ "url": format!("{SITE}/b") })), "s1", 1));
    h.wait_for_cards(1).await;
    assert_eq!(h.fake.lock().unwrap().asked[0].url, format!("{SITE}/a"));
    card.send(CardAnswer::Accept(BrowserPermissionGrant::Session))
        .unwrap();
    assert_eq!(
        (first.await.unwrap(), second.await.unwrap()),
        (PermissionResult::Allowed, PermissionResult::Allowed)
    );
    assert_eq!(h.asked(), 1);
}

#[tokio::test]
async fn allow_once_only_lets_the_initiator_through_and_the_rest_ask_again() {
    let h = harness(Mode::Ask);
    let card = h.hold_card();
    let first = tokio::spawn(h.request_in(
        ask(json!({ "kind": "upload", "paths": ["/tmp/a"] })),
        "s1",
        1,
    ));
    let second = tokio::spawn(h.request_in(
        ask(json!({ "kind": "upload", "paths": ["/tmp/b"] })),
        "s1",
        1,
    ));
    h.wait_for_cards(1).await;
    card.send(CardAnswer::Accept(BrowserPermissionGrant::Once))
        .unwrap();
    assert_eq!(first.await.unwrap(), PermissionResult::Allowed);
    h.wait_for_cards(2).await;
    assert_eq!(
        h.fake.lock().unwrap().asked[1].paths,
        Some(vec!["/tmp/b".to_owned()])
    );
    second.await.unwrap();
}

#[tokio::test]
async fn a_failing_check_declines() {
    let h = harness(Mode::Ask);
    h.fake.lock().unwrap().fail_always_once = true;
    assert_eq!(h.request(ask(json!({}))).await, DECLINED);
}
