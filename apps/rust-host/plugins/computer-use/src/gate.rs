//! 授权改造后的判定与记账。
//!
//! - [`gate`]：一次 `computer_*` 调用在执行前的结论——放行、问（宿主核心的审批卡或 Guardian）、
//!   拒绝。判定顺序按验收表从上到下，前面的条件优先（Blocked 优先于一切）。
//! - [`GrantBook`]：用户在审批卡上选「本会话记住」「始终允许」之后的记账。
//! - [`ReviewedReads`]：「替我审批」下审过的读，同一应用不重复送审。
//!
//! `gate` 是纯函数：不读文件、不发请求、不碰宿主服务，单测直接驱动。与宿主
//! `tools/pre-execute` 瀑布的连接（把结论折成 `PreToolDecision`）在插件入口里，不在这里。
//!
//! 两条容易改坏的顺序，改之前先看这里：
//!
//! - **「无人值守」要排在「本会话记住」之前**。子 agent 的 fork 会继承父会话到最后一个
//!   `turn/end` 的全部事件，其中包括用户在父对话点「本会话内允许」时写下的授权记录；
//!   排在后面的话，这份授权会静默传给无人值守的子 agent。「始终允许」是用户跨会话的明确
//!   授权，所以它仍在无人值守之前放行。
//! - **固定拒绝先于名单与权限模式**：能操作电脑操控自己的界面，就等于能自己点「始终允许」。

use std::collections::HashMap;
use std::sync::Arc;

use ftai_agent::approval::GUARDIAN_PRESET;
use futures::future::BoxFuture;

use crate::catalog::AppClass;
use crate::permissions::{Action, GrantScope};

/// 一次调用在执行前的判定结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    /// 直接执行，不问任何人。
    Allow,
    /// 交给宿主核心：会话是「替我审批」时送 Guardian，是「请求批准」时弹审批卡。
    Ask,
    /// 不执行。
    Deny(DenyReason),
}

/// 拒绝的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DenyReason {
    /// 固定拒绝的应用（系统设置、钥匙串、密码管理器、电脑操控自己）。
    ///
    /// 插件入口的 `authorize` 在调用 [`decide`] 之前就拦掉这两类，所以当前生产路径不会
    /// 走到这一支；它仍是 `gate` 这个纯函数的契约（单测直接驱动），删掉会让以后的调用方
    /// 对固定拒绝的应用静默出卡，属于安全回退。
    Blocked,
    /// 无人值守，又不在「始终允许」名单里：没有界面可以问。
    Unattended,
    /// 兜底。
    NotAllowed,
}

/// [`gate`] 的输入：判定需要的全部事实由调用方读出后交进来。
#[derive(Debug, Clone, Copy)]
pub struct GateInput<'a> {
    /// `catalog::classify` 的结果。
    pub class: AppClass,
    /// 应用在「始终允许」名单里。
    pub allowed_always: bool,
    /// 应用在本会话已允许。
    pub allowed_session: bool,
    /// 会话当前的权限预设：`read-only` / `workspace-write` / `guardian` /
    /// `danger-full-access`，也可能是空或 `custom`。
    pub preset: &'a str,
    /// 子 agent 或定时任务：没有界面可以问。
    pub unattended: bool,
    /// 「替我审批」下，这次是只读调用，而同一个应用、同一范围的读在本会话已经审过（见 [`ReviewedReads`]）。
    pub reviewed_read: bool,
}

/// 判定一次调用。纯函数，不读文件、不发请求。
pub fn gate(input: &GateInput<'_>) -> Gate {
    // 固定拒绝先于一切：能操作电脑操控自己的界面，就等于能自己点「始终允许」。
    if matches!(input.class, AppClass::Blocked(_) | AppClass::SelfApp) {
        return Gate::Deny(DenyReason::Blocked);
    }
    // 「始终允许」是用户跨会话的明确授权：无人值守也认。
    if input.allowed_always {
        return Gate::Allow;
    }
    // 只认得住「完全访问」这一个值：空串、`custom` 与别的写法都按非完全访问处理。
    if input.preset == DANGER_FULL_ACCESS {
        return Gate::Allow;
    }
    // 无人值守只认「始终允许」名单。这一条必须排在 `allowed_session` 之前：子 agent 的 fork
    // 会继承父会话的授权记录，用户在父对话点的那一下不能静默传给无人值守的子 agent。
    if input.unattended {
        return Gate::Deny(DenyReason::Unattended);
    }
    if input.allowed_session {
        return Gate::Allow;
    }
    // 只免重复的读，不等于放行这个应用：写动作每次照样送审。别的预设下由用户在卡上选授权范围，不认这一条。
    if input.preset == GUARDIAN_PRESET && input.reviewed_read {
        return Gate::Allow;
    }
    Gate::Ask
}

/// 一次只读调用看得到多少，从少到多。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ReadScope {
    /// 窗口标题（`computer_list_windows`）。
    Titles,
    /// 窗口里的内容（`computer_get_app_state`、`computer_find`）。
    Content,
}

/// 这个动作作为只读调用的范围；其余动作为 `None`，永远不免审。
///
/// 逐个列出，不写成「其余都算」：新加的动作要在这里表态，漏了编译不过。
pub fn read_scope(action: Action) -> Option<ReadScope> {
    match action {
        Action::ListWindows => Some(ReadScope::Titles),
        Action::ReadState | Action::Find => Some(ReadScope::Content),
        Action::RestoreWindow
        | Action::Click
        | Action::TypeText
        | Action::PressKey
        | Action::SetValue
        | Action::PerformAction
        | Action::MenuList
        | Action::MenuPress
        | Action::Scroll
        | Action::Paste
        | Action::Hover
        | Action::Drag => None,
    }
}

/// 「替我审批」下已经审过的读：按会话、应用记到哪个范围。
///
/// 模型每做一步都要重读窗口，逐次送审一次多等几秒，审的却是同一件事：能不能看这个应用。所以同一会话里同一应用的读
/// 审过一次就不再重复审；只列过窗口标题的，第一次读内容仍要审。
///
/// 只记在内存里，不写会话日志：宿主重启后重审一次（fail closed），分叉出的会话也不继承。
#[derive(Debug, Default)]
pub struct ReviewedReads {
    /// (会话 id, 小写包名) → 审过的最大范围。
    scopes: HashMap<(String, String), ReadScope>,
}

impl ReviewedReads {
    /// 审查放行了这一次读。
    pub fn record(&mut self, session_id: &str, bundle_id: &str, scope: ReadScope) {
        let reviewed = self
            .scopes
            .entry(Self::key(session_id, bundle_id))
            .or_insert(scope);
        *reviewed = scope.max(*reviewed);
    }

    pub fn covers(&self, session_id: &str, bundle_id: &str, scope: ReadScope) -> bool {
        self.scopes
            .get(&Self::key(session_id, bundle_id))
            .is_some_and(|reviewed| *reviewed >= scope)
    }

    /// 会话归档。
    pub fn forget_session(&mut self, session_id: &str) {
        self.scopes.retain(|(session, _), _| session != session_id);
    }

    fn key(session_id: &str, bundle_id: &str) -> (String, String) {
        (session_id.to_owned(), bundle_id.to_ascii_lowercase())
    }
}

/// 「完全访问」的权限预设。
const DANGER_FULL_ACCESS: &str = "danger-full-access";

/// [`decide`] 的输入：与 [`GateInput`] 相同，但不含 `allowed_always`——那一项由它自己去存储里读。
#[derive(Debug, Clone, Copy)]
pub struct GateFacts<'a> {
    /// 目标应用的包名。
    pub bundle_id: &'a str,
    /// `catalog::classify` 的结果。
    pub class: AppClass,
    /// 应用在本会话已允许。
    pub allowed_session: bool,
    /// 会话当前的权限预设。
    pub preset: &'a str,
    /// 子 agent 或定时任务：没有界面可以问。
    pub unattended: bool,
    /// 同 [`GateInput::reviewed_read`]。
    pub reviewed_read: bool,
}

/// 判定一次调用，顺带从存储里读出「始终允许」。
///
/// 读名单可能失败。权限是安全边界，**其它 IO 错误**（权限不足、磁盘故障等）按拒绝处理
/// （fail closed）：不能把它当成「不在名单里」继续往下判，那会在「请求批准」下变成一次
/// 询问，在完全访问下变成放行。名单文件不存在或内容损坏时，存储层按空名单返回，这里照常
/// 往下判——没有可读的授权，等同于没有授权。
pub async fn decide(store: &dyn GrantStore, facts: &GateFacts<'_>) -> Gate {
    let allowed_always = match store.allows_always(facts.bundle_id).await {
        Ok(allowed) => allowed,
        // 权限是安全边界：IO 错误（读不到文件的内容按空名单处理，走不到这里）就拒绝，
        // 不能当成「不在名单里」继续往下判。
        Err(error) => {
            tracing::warn!("reading the computer-use app permissions failed: {error:#}; denying");
            return Gate::Deny(DenyReason::NotAllowed);
        }
    };
    gate(&GateInput {
        class: facts.class,
        allowed_always,
        allowed_session: facts.allowed_session,
        preset: facts.preset,
        unattended: facts.unattended,
        reviewed_read: facts.reviewed_read,
    })
}

/// 授权记账的两处存储：「本会话记住」记进会话日志，「始终允许」写名单文件。
pub trait GrantStore: Send + Sync {
    fn allows_session(&self, session_id: &str, bundle_id: &str) -> bool;
    fn grant_session(&self, session_id: &str, bundle_id: &str);
    fn allows_always(&self, bundle_id: &str) -> BoxFuture<'_, anyhow::Result<bool>>;
    fn grant_always(&self, bundle_id: &str, app_name: &str) -> BoxFuture<'_, anyhow::Result<()>>;
}

/// 审批卡上选完授权范围之后的记账。「拒绝」不经过这里。
pub struct GrantBook {
    store: Arc<dyn GrantStore>,
}

impl GrantBook {
    pub fn new(store: Arc<dyn GrantStore>) -> GrantBook {
        GrantBook { store }
    }

    /// `scope` 为 `Session` 时记进会话日志，为 `Always` 时写「始终允许」名单。
    /// 写不进去时返回错误，由调用方决定怎么回界面。
    pub async fn choose(
        &self,
        session_id: &str,
        bundle_id: &str,
        app_name: &str,
        scope: GrantScope,
    ) -> anyhow::Result<()> {
        match scope {
            // 会话记录由插件所在的宿主写进会话日志；写不进去只影响下次再问一遍，不报错。
            GrantScope::Session => {
                self.store.grant_session(session_id, bundle_id);
                Ok(())
            }
            // 名单要落盘成功才算数：写不进去就不能保证下次还允许，错误交给调用方。
            GrantScope::Always => self.store.grant_always(bundle_id, app_name).await,
        }
    }
}
