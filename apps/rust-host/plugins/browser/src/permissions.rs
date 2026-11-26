//! 浏览器的站点访问与上传权限，照 0.12 的 permissions.ts（翻译旧版渲染进程 chat-interactions 里的权限入口）。
//!
//! 判定顺序：总是允许 → 本对话已允许 → 本轮已拒绝 → 按权限模式：完全访问放行、替我审批交审查、其余问用户。
//! - 同一对话、同一类、同一站点（规范化后）的并发请求合并：只出一张卡或只审一次，结果共用；
//! - 替我审批通过后，本轮内同站同类不再审；卡上拒绝或审查拒绝后，本轮内同站同类直接给同样的结果，不再出卡或审查；
//! - 取消（停止、调用被撤回）不记：那不是用户对站点的回答；
//! - 「允许一次」（只有上传卡有）只放行发起这张卡的那一个调用，其余等待者各自重新判定。
//!
//! 依赖都注入进来，判定本身不碰宿主服务，单测直接驱动。权限请求、判定结果与卡上的授权范围是 remote 边界上的类型，界面的
//! 类型由它们生成（tests/typescript.rs）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;
use ts_rs::TS;

/// 浏览器要的权限：访问站点，或往站点上传本机文件。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "BrowserPermissionKind")]
pub enum Kind {
    Access,
    Upload,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Access => "access",
            Kind::Upload => "upload",
        }
    }
}

/// 内置浏览器与 Chrome：`browser_open` 的 `browser` 参数取这两个值，其余工具按标签页编号前缀分派。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum BrowserKind {
    Builtin,
    Chrome,
}

/// 界面执行时发现需要的权限（经 `requestPermission` 交来）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
pub struct BrowserPermissionAsk {
    pub kind: Kind,
    /// http(s) 的 origin；判定前先规范化，认不出的直接拒绝。
    pub origin: String,
    /// 完整网址，卡片与审查都用它。
    pub url: String,
    pub browser: BrowserKind,
    /// 上传时这次的文件路径。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub paths: Option<Vec<String>>,
}

/// 用户在卡片上的决定：拒绝，或卡片被撤回（停止、超时以外的撤销）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum BrowserDeclineDecision {
    Decline,
    Cancel,
}

/// 一次判定的结果，原样答复界面的 `requestPermission`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "result", rename_all = "camelCase")]
#[ts(rename = "BrowserPermissionResult")]
pub enum PermissionResult {
    Allowed,
    /// 用户拒绝（`decline`），或卡片被撤回（`cancel`）。
    Declined {
        decision: BrowserDeclineDecision,
    },
    /// 替我审批时被审查拒绝，带理由。
    ReviewDenied {
        reason: String,
    },
}

pub const DECLINED: PermissionResult = PermissionResult::Declined {
    decision: BrowserDeclineDecision::Decline,
};
pub const CANCELLED: PermissionResult = PermissionResult::Declined {
    decision: BrowserDeclineDecision::Cancel,
};

/// 卡片选项的授权范围：只放行这一次（仅上传卡）/ 本对话内 / 总是允许。界面在应答审批之前经 `chooseGrant` 交来。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum BrowserPermissionGrant {
    Once,
    Session,
    Always,
}

/// 会话的权限模式（界面的三种模式）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Full,
    Guardian,
    Ask,
}

/// 用户在卡片上的答复：放行时带上所选范围。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardAnswer {
    Accept(BrowserPermissionGrant),
    Decline,
    Cancel,
}

/// 一次权限请求所在的调用：会话、轮次与这次调用的 id（出卡、送审都按它）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionCall {
    pub session_id: String,
    pub turn: u64,
    pub call_id: String,
}

pub trait PermissionDeps: Send + Sync {
    /// 「总是允许」：所有对话、两种浏览器共用。
    fn allows_always(&self, kind: Kind, origin: &str) -> BoxFuture<'_, anyhow::Result<bool>>;
    fn grant_always(&self, kind: Kind, origin: &str) -> BoxFuture<'_, anyhow::Result<()>>;
    /// 「本对话内允许」：记在调用所在会话的日志里。
    fn allows_session(&self, call: &PermissionCall, kind: Kind, origin: &str) -> bool;
    fn grant_session(&self, call: &PermissionCall, kind: Kind, origin: &str);
    /// 调用所在会话当前的权限模式。
    fn mode(&self, call: &PermissionCall) -> Mode;
    /// 交给审查；结论即最终结论（失败、超时都按拒绝，带理由）。`ask` 的站点已规范化，下同。
    fn review(
        &self,
        call: &PermissionCall,
        ask: &BrowserPermissionAsk,
    ) -> BoxFuture<'_, PermissionResult>;
    /// 出卡问用户。
    fn ask_user(
        &self,
        call: &PermissionCall,
        ask: &BrowserPermissionAsk,
    ) -> BoxFuture<'_, CardAnswer>;
}

/// 把一个「站点」字符串规范化：必须是 http(s) 的 origin 本身，主机小写、去掉默认端口；带路径、查询、片段或账号的是网址而不是
/// 站点，返回 None。存盘的名单与请求里的站点都过这一道。
pub fn normalize_site_origin(value: &Value) -> Option<String> {
    let text = value.as_str().filter(|text| !text.is_empty())?;
    let url = url::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if url.path() != "/"
        || url.query().is_some_and(|query| !query.is_empty())
        || url.fragment().is_some_and(|fragment| !fragment.is_empty())
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

struct Waiter {
    call: PermissionCall,
    ask: BrowserPermissionAsk,
    resolve: oneshot::Sender<PermissionResult>,
}

struct Group {
    id: u64,
    waiters: Vec<Waiter>,
    /// 已按取消结算：之后才回来的名单查询、审查结论一律丢弃，不出卡、不写记忆。
    cancelled: bool,
}

/// 本轮记忆：按对话记这一轮里对某站点、某一类得出的结果；轮次变了即作废（惰性判断）。
#[derive(Default)]
struct TurnMemory {
    entries: HashMap<String, (u64, HashMap<(Kind, String), PermissionResult>)>,
}

impl TurnMemory {
    fn recall(
        &self,
        session: &str,
        turn: u64,
        kind: Kind,
        origin: &str,
    ) -> Option<PermissionResult> {
        self.entries
            .get(session)
            .filter(|(at, _)| *at == turn)
            .and_then(|(_, results)| results.get(&(kind, origin.to_owned())).cloned())
    }

    fn remember(
        &mut self,
        session: &str,
        turn: u64,
        kind: Kind,
        origin: &str,
        result: PermissionResult,
    ) {
        let entry = self
            .entries
            .entry(session.to_owned())
            .or_insert_with(|| (turn, HashMap::new()));
        if entry.0 != turn {
            *entry = (turn, HashMap::new());
        }
        entry.1.insert((kind, origin.to_owned()), result);
    }

    fn forget(&mut self, session: &str) {
        self.entries.remove(session);
    }
}

#[derive(Default)]
struct State {
    next_group: u64,
    groups: HashMap<String, Group>,
    /// 替我审批的本轮通过：审查结论只对审查时那一轮的上下文成立。
    review_approvals: TurnMemory,
    /// 本轮记住的拒绝（卡上拒绝、审查拒绝与审查失败）。
    turn_denials: TurnMemory,
}

pub struct BrowserPermissions {
    deps: Arc<dyn PermissionDeps>,
    state: Mutex<State>,
}

/// 一个合并组的标识与发起者。
struct GroupRef {
    key: String,
    id: u64,
    session: String,
    turn: u64,
    kind: Kind,
    origin: String,
    first_call: PermissionCall,
    first_ask: BrowserPermissionAsk,
}

impl BrowserPermissions {
    pub fn new(deps: Arc<dyn PermissionDeps>) -> Arc<BrowserPermissions> {
        Arc::new(BrowserPermissions {
            deps,
            state: Mutex::default(),
        })
    }

    /// 判定一次权限请求：放行、拒绝（用户拒绝或卡片撤回）或审查拒绝。
    pub fn request(
        self: &Arc<Self>,
        call: PermissionCall,
        ask: BrowserPermissionAsk,
    ) -> BoxFuture<'static, PermissionResult> {
        let this = self.clone();
        Box::pin(async move {
            // 界面只会传 http(s) 站点；认不出来的一律拒绝，不能让坏值变成「没有站点、不用问」
            let Some(origin) = normalize_site_origin(&Value::String(ask.origin.clone())) else {
                return DECLINED;
            };
            if this.deps.mode(&call) == Mode::Full {
                return PermissionResult::Allowed;
            }
            let kind = ask.kind;
            // 卡片、审查与合并都按规范化后的站点
            let ask = BrowserPermissionAsk {
                origin: origin.clone(),
                ..ask
            };
            let key = format!("{}\n{}\n{origin}", call.session_id, kind.as_str());
            let (resolve, receiver) = oneshot::channel();
            // 合并必须同步登记：同一时刻连发的几个请求不能各自先去读名单、再各出一张卡
            let created = {
                let mut state = this.state.lock().unwrap();
                let waiter = Waiter {
                    call: call.clone(),
                    ask: ask.clone(),
                    resolve,
                };
                match state.groups.get_mut(&key) {
                    Some(group) => {
                        group.waiters.push(waiter);
                        None
                    }
                    None => {
                        state.next_group += 1;
                        let id = state.next_group;
                        state.groups.insert(
                            key.clone(),
                            Group {
                                id,
                                waiters: vec![waiter],
                                cancelled: false,
                            },
                        );
                        Some(GroupRef {
                            key,
                            id,
                            session: call.session_id.clone(),
                            turn: call.turn,
                            kind,
                            origin,
                            first_call: call,
                            first_ask: ask,
                        })
                    }
                }
            };
            if let Some(group) = created {
                let resolver = this.clone();
                tokio::spawn(async move {
                    if resolver.resolve_group(&group).await.is_err() && !resolver.cancelled(&group)
                    {
                        // 判定本身出错（读名单、写授权失败）按拒绝：权限是安全边界，出错不放行
                        resolver.settle(&group, DECLINED);
                    }
                });
            }
            receiver.await.unwrap_or(CANCELLED)
        })
    }

    /// 一轮结束：这一轮的通过与拒绝记忆随之作废。
    pub fn end_turn(&self, session_id: &str) {
        let mut state = self.state.lock().unwrap();
        state.review_approvals.forget(session_id);
        state.turn_denials.forget(session_id);
    }

    fn cancelled(&self, group: &GroupRef) -> bool {
        let state = self.state.lock().unwrap();
        state
            .groups
            .get(&group.key)
            .is_none_or(|current| current.id != group.id || current.cancelled)
    }

    /// 结算整组：所有等待者拿到同一个结果。
    fn settle(&self, group: &GroupRef, result: PermissionResult) {
        let waiters = {
            let mut state = self.state.lock().unwrap();
            match state.groups.get(&group.key) {
                Some(current) if current.id == group.id => {
                    let mut current = state.groups.remove(&group.key).expect("present");
                    if result == CANCELLED {
                        current.cancelled = true;
                    }
                    current.waiters
                }
                _ => Vec::new(),
            }
        };
        for waiter in waiters {
            let _ = waiter.resolve.send(result.clone());
        }
    }

    async fn resolve_group(self: &Arc<Self>, group: &GroupRef) -> anyhow::Result<()> {
        let (kind, origin) = (group.kind, group.origin.as_str());
        // 总是允许每次都重读：设置页刚移除的站点要立刻生效
        if self.deps.allows_always(kind, origin).await? {
            self.settle(group, PermissionResult::Allowed);
            return Ok(());
        }
        if self.cancelled(group) {
            return Ok(());
        }
        if self.deps.allows_session(&group.first_call, kind, origin) {
            self.settle(group, PermissionResult::Allowed);
            return Ok(());
        }
        // 放在两份授权名单之后：之后别处写下的授权（别的对话选了「总是允许」）仍然优先
        let denied = self.state.lock().unwrap().turn_denials.recall(
            &group.session,
            group.turn,
            kind,
            origin,
        );
        if let Some(denied) = denied {
            self.settle(group, denied);
            return Ok(());
        }
        match self.deps.mode(&group.first_call) {
            Mode::Full => {
                self.settle(group, PermissionResult::Allowed);
                Ok(())
            }
            Mode::Guardian => {
                self.review_group(group).await;
                Ok(())
            }
            Mode::Ask => self.ask_group(group).await,
        }
    }

    async fn review_group(&self, group: &GroupRef) {
        let approved = self.state.lock().unwrap().review_approvals.recall(
            &group.session,
            group.turn,
            group.kind,
            &group.origin,
        );
        if approved.is_some() {
            self.settle(group, PermissionResult::Allowed);
            return;
        }
        let outcome = self.deps.review(&group.first_call, &group.first_ask).await;
        // 审查在途时调用被撤回：等待者已按取消返回，迟到的结论不记
        if self.cancelled(group) {
            return;
        }
        if outcome == CANCELLED {
            self.settle(group, CANCELLED);
            return;
        }
        {
            let mut state = self.state.lock().unwrap();
            let memory = if outcome == PermissionResult::Allowed {
                &mut state.review_approvals
            } else {
                &mut state.turn_denials
            };
            memory.remember(
                &group.session,
                group.turn,
                group.kind,
                &group.origin,
                outcome.clone(),
            );
        }
        self.settle(group, outcome);
    }

    async fn ask_group(self: &Arc<Self>, group: &GroupRef) -> anyhow::Result<()> {
        let answer = self
            .deps
            .ask_user(&group.first_call, &group.first_ask)
            .await;
        if self.cancelled(group) {
            return Ok(());
        }
        let grant = match answer {
            CardAnswer::Cancel => {
                self.settle(group, CANCELLED);
                return Ok(());
            }
            CardAnswer::Decline => {
                self.state.lock().unwrap().turn_denials.remember(
                    &group.session,
                    group.turn,
                    group.kind,
                    &group.origin,
                    DECLINED,
                );
                self.settle(group, DECLINED);
                return Ok(());
            }
            CardAnswer::Accept(grant) => grant,
        };
        match grant {
            BrowserPermissionGrant::Session => {
                self.deps
                    .grant_session(&group.first_call, group.kind, &group.origin);
                self.settle(group, PermissionResult::Allowed);
            }
            BrowserPermissionGrant::Always => {
                // 先落盘再放行：放行后的下一步可能就在另一个对话里访问同一站点
                self.deps.grant_always(group.kind, &group.origin).await?;
                self.settle(group, PermissionResult::Allowed);
            }
            BrowserPermissionGrant::Once => {
                // 允许一次：只放行发起这张卡的那一个，其余等待者各自重新判定（再出一张卡）
                let waiters = {
                    let mut state = self.state.lock().unwrap();
                    match state.groups.get(&group.key) {
                        Some(current) if current.id == group.id => {
                            state.groups.remove(&group.key).expect("present").waiters
                        }
                        _ => Vec::new(),
                    }
                };
                let mut waiters = waiters.into_iter();
                if let Some(initiator) = waiters.next() {
                    let _ = initiator.resolve.send(PermissionResult::Allowed);
                }
                for waiter in waiters {
                    let retry = self.request(waiter.call, waiter.ask);
                    tokio::spawn(async move {
                        let _ = waiter.resolve.send(retry.await);
                    });
                }
            }
        }
        Ok(())
    }
}
