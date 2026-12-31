//! 授权改造的判定与记账（验收表 1～12 条）。
//!
//! `gate` 是纯函数，直接驱动，不起宿主、不连小程序；`GrantBook` 的存储换成内存替身，
//! 只验证「选了授权范围之后，判定输入跟着变」这条链。

use std::collections::HashSet;
use std::sync::Arc;

use cu_protocol::BlockReason;
use ftai_plugin_computer_use::catalog::AppClass;
use ftai_plugin_computer_use::gate::{
    DenyReason, Gate, GateFacts, GateInput, GrantBook, GrantStore, ReadScope, ReviewedReads,
    decide, gate, read_scope,
};
use ftai_plugin_computer_use::permissions::{Action, GrantScope};
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;

const APP: &str = "com.example.Editor";

/// 普通应用、没有授权、有人看着的基线输入；每个用例只改自己关心的那几项。
fn input(preset: &str) -> GateInput<'_> {
    GateInput {
        class: AppClass::Normal,
        allowed_always: false,
        allowed_session: false,
        preset,
        unattended: false,
        reviewed_read: false,
    }
}

// ── 验收表 1～10：判定顺序 ─────────────────────────────────────────────────

#[test]
fn 固定拒绝的应用在三种权限模式下都拒绝() {
    for preset in ["read-only", "guardian", "danger-full-access"] {
        let mut input = input(preset);
        input.class = AppClass::Blocked(BlockReason::SystemSettings);
        assert!(
            matches!(gate(&input), Gate::Deny(_)),
            "固定拒绝的应用在 {preset} 下也应当拒绝"
        );
    }
}

#[test]
fn 始终允许名单里的应用直接放行() {
    // 即使会话是「请求批准」。
    let mut read_only = input("read-only");
    read_only.allowed_always = true;
    assert_eq!(gate(&read_only), Gate::Allow);

    // 即使无人值守。
    let mut unattended = input("read-only");
    unattended.allowed_always = true;
    unattended.unattended = true;
    assert_eq!(gate(&unattended), Gate::Allow);
}

#[test]
fn 本会话已允许的应用直接放行() {
    let mut input = input("read-only");
    input.allowed_session = true;
    assert_eq!(gate(&input), Gate::Allow);
}

#[test]
fn 本会话已允许但无人值守时拒绝() {
    // 子 agent 的 fork 会继承父会话的「本会话记住」记录（父会话到最后一个 turn/end 的事件），
    // 无人值守时只认「始终允许」名单：用户在父对话点的那一下不能静默传给子 agent。
    let mut input = input("read-only");
    input.allowed_session = true;
    input.unattended = true;
    assert_eq!(
        gate(&input),
        Gate::Deny(DenyReason::Unattended),
        "无人值守时本会话的授权不算数"
    );
}

#[test]
fn 完全访问未允许也放行() {
    assert_eq!(gate(&input("danger-full-access")), Gate::Allow);
}

#[test]
fn 替我审批未允许时返回询问() {
    assert_eq!(gate(&input("guardian")), Gate::Ask);
}

#[test]
fn 请求批准未允许时返回询问() {
    assert_eq!(gate(&input("read-only")), Gate::Ask);
}

#[test]
fn 无人值守未允许且请求批准时拒绝() {
    let mut input = input("read-only");
    input.unattended = true;
    assert!(
        matches!(gate(&input), Gate::Deny(_)),
        "无人值守没有界面可问，又不完全访问，只能拒绝"
    );
}

#[test]
fn 无人值守完全访问时放行() {
    let mut input = input("danger-full-access");
    input.unattended = true;
    assert_eq!(gate(&input), Gate::Allow);
}

#[test]
fn 电脑操控自己在三种权限模式下都拒绝() {
    for preset in ["read-only", "guardian", "danger-full-access"] {
        let mut input = input(preset);
        input.class = AppClass::SelfApp;
        assert!(
            matches!(gate(&input), Gate::Deny(_)),
            "电脑操控自己在 {preset} 下也应当拒绝"
        );
    }
}

#[test]
fn 电脑操控自己即使在名单里与完全访问下也拒绝() {
    let mut input = input("danger-full-access");
    input.class = AppClass::SelfApp;
    input.allowed_always = true;
    input.allowed_session = true;
    assert!(
        matches!(gate(&input), Gate::Deny(_)),
        "固定拒绝先于名单与权限模式"
    );
}

#[test]
fn 固定拒绝优先于始终允许与完全访问() {
    let mut input = input("danger-full-access");
    input.class = AppClass::Blocked(BlockReason::Credentials);
    input.allowed_always = true;
    input.allowed_session = true;
    assert!(
        matches!(gate(&input), Gate::Deny(_)),
        "固定拒绝先于名单与权限模式"
    );
}

#[test]
fn 无人值守且权限模式未知时按非完全访问拒绝() {
    for preset in ["", "custom", "unknown-preset"] {
        let mut input = input(preset);
        input.unattended = true;
        assert!(
            matches!(gate(&input), Gate::Deny(_)),
            "认不出 {preset:?} 时不能按完全访问放行"
        );
    }
}

// ── 验收表 11～12：授权记账 ───────────────────────────────────────────────

#[derive(Clone, Default)]
struct FakeStore(Arc<Mutex<FakeState>>);

#[derive(Default)]
struct FakeState {
    session: HashSet<(String, String)>,
    always: HashSet<String>,
}

impl GrantStore for FakeStore {
    fn allows_session(&self, session_id: &str, bundle_id: &str) -> bool {
        self.0
            .lock()
            .session
            .contains(&(session_id.to_string(), bundle_id.to_string()))
    }

    fn grant_session(&self, session_id: &str, bundle_id: &str) {
        self.0
            .lock()
            .session
            .insert((session_id.to_string(), bundle_id.to_string()));
    }

    fn allows_always(&self, bundle_id: &str) -> BoxFuture<'_, anyhow::Result<bool>> {
        let allowed = self.0.lock().always.contains(bundle_id);
        async move { Ok(allowed) }.boxed()
    }

    fn grant_always(&self, bundle_id: &str, _app_name: &str) -> BoxFuture<'_, anyhow::Result<()>> {
        self.0.lock().always.insert(bundle_id.to_string());
        async { Ok::<(), anyhow::Error>(()) }.boxed()
    }
}

#[tokio::test]
async fn 本会话记住之后判定放行() {
    let store = FakeStore::default();
    let book = GrantBook::new(Arc::new(store.clone()));

    book.choose("s1", APP, "编辑器", GrantScope::Session)
        .await
        .unwrap();

    let input = GateInput {
        class: AppClass::Normal,
        allowed_always: store.allows_always(APP).await.unwrap(),
        allowed_session: store.allows_session("s1", APP),
        preset: "read-only",
        unattended: false,
        reviewed_read: false,
    };
    assert_eq!(gate(&input), Gate::Allow, "本会话记住之后，同一会话不再问");
}

#[tokio::test]
async fn 始终允许之后换会话仍放行() {
    let store = FakeStore::default();
    let book = GrantBook::new(Arc::new(store.clone()));

    book.choose("s1", APP, "编辑器", GrantScope::Always)
        .await
        .unwrap();

    // 换一个会话：本会话没有允许过，只有「始终允许」名单生效。
    let input = GateInput {
        class: AppClass::Normal,
        allowed_always: store.allows_always(APP).await.unwrap(),
        allowed_session: store.allows_session("s2", APP),
        preset: "read-only",
        unattended: false,
        reviewed_read: false,
    };
    assert!(!input.allowed_session, "新会话不该继承本会话的授权");
    assert_eq!(gate(&input), Gate::Allow, "始终允许在别的会话也放行");
}

// ── 名单读取出错：fail closed ─────────────────────────────────────────────

/// 名单读不出来：文件损坏、没有读权限、磁盘出错。
struct FailingStore;

impl GrantStore for FailingStore {
    fn allows_session(&self, _session_id: &str, _bundle_id: &str) -> bool {
        false
    }

    fn grant_session(&self, _session_id: &str, _bundle_id: &str) {}

    fn allows_always(&self, _bundle_id: &str) -> BoxFuture<'_, anyhow::Result<bool>> {
        async { Err(anyhow::anyhow!("名单读不出来")) }.boxed()
    }

    fn grant_always(&self, _bundle_id: &str, _app_name: &str) -> BoxFuture<'_, anyhow::Result<()>> {
        async { Ok(()) }.boxed()
    }
}

#[tokio::test]
async fn 名单读取失败时按拒绝() {
    // 「请求批准」下把读失败当成「不在名单里」会变成一次询问；这里要求直接拒绝。
    let facts = GateFacts {
        bundle_id: APP,
        class: AppClass::Normal,
        allowed_session: false,
        preset: "read-only",
        unattended: false,
        reviewed_read: false,
    };
    assert!(
        matches!(decide(&FailingStore, &facts).await, Gate::Deny(_)),
        "读不出名单时不能继续往下判，也不能放行"
    );
}

// ── 「替我审批」：审过的读不重复送审 ─────────────────────────────────────────

#[test]
fn 审过的读只在替我审批下放行_固定拒绝与无人值守照旧() {
    let reviewed = |preset| GateInput {
        reviewed_read: true,
        ..input(preset)
    };
    assert_eq!(gate(&reviewed("guardian")), Gate::Allow);
    assert_eq!(
        gate(&reviewed("workspace-write")),
        Gate::Ask,
        "「请求批准」由用户在卡上选授权范围"
    );
    let mut blocked = reviewed("guardian");
    blocked.class = AppClass::Blocked(BlockReason::SystemSettings);
    assert_eq!(gate(&blocked), Gate::Deny(DenyReason::Blocked));
    let mut own = reviewed("guardian");
    own.class = AppClass::SelfApp;
    assert_eq!(gate(&own), Gate::Deny(DenyReason::Blocked));
    let mut unattended = reviewed("guardian");
    unattended.unattended = true;
    assert_eq!(gate(&unattended), Gate::Deny(DenyReason::Unattended));
}

#[test]
fn 只有列窗口_读状态_查找算只读() {
    assert_eq!(read_scope(Action::ListWindows), Some(ReadScope::Titles));
    assert_eq!(read_scope(Action::ReadState), Some(ReadScope::Content));
    assert_eq!(read_scope(Action::Find), Some(ReadScope::Content));
    for action in [
        Action::RestoreWindow,
        Action::Click,
        Action::TypeText,
        Action::PressKey,
        Action::SetValue,
        Action::PerformAction,
        Action::MenuPress,
        Action::Scroll,
        Action::Paste,
        Action::Hover,
        Action::Drag,
    ] {
        assert_eq!(
            read_scope(action),
            None,
            "{action:?} 会改动应用，每次都要审"
        );
    }
}

#[test]
fn 审过的读按会话与应用分开_看标题不等于能看内容() {
    let mut reads = ReviewedReads::default();
    reads.record("s1", APP, ReadScope::Titles);
    assert!(reads.covers("s1", &APP.to_uppercase(), ReadScope::Titles));
    assert!(!reads.covers("s1", APP, ReadScope::Content));
    assert!(
        !reads.covers("s2", APP, ReadScope::Titles),
        "别的会话要重新审"
    );
    assert!(!reads.covers("s1", "com.example.Mail", ReadScope::Titles));

    reads.record("s1", APP, ReadScope::Content);
    // 之后又列了一次窗口，范围不能缩回去。
    reads.record("s1", APP, ReadScope::Titles);
    assert!(reads.covers("s1", APP, ReadScope::Content));
    assert!(reads.covers("s1", APP, ReadScope::Titles));

    reads.forget_session("s1");
    assert!(!reads.covers("s1", APP, ReadScope::Titles));
}
