//! 旧会话的设置写成的事件（同 0.12 导入器的 `session-settings.ts`）：模型选择、权限模式、联网搜索开关、数据源勾选，以及进行中的
//! goal。纯函数。
//!
//! 旧数据只有导入那一刻的值（中途切换过几次无从知道），所以这些事件写在最后一轮之后，不当成会话创建时就这么设的。这几种事件
//! 新版都以最后一条为准、在日志里的位置不影响结果。没有对应的、与新版默认相同的不写，用新版的默认。
//!
//! 事件类型分属 Agent 核心与两个一方插件（web-search、data-sources），导入器按它们的形状直接写。默认模型与会话的模型选择是
//! 同一种写法（[`model_selection`]）。

use serde_json::{Value, json};

use crate::legacy::goals::LegacyGoal;
use crate::legacy::js::{str_of, trim};

/// 会话设置的一个事件；`plugin:` 开头的是插件记录，写时标 `ignorable`。
#[derive(Debug, Clone, PartialEq)]
pub struct SettingEvent {
    pub kind: &'static str,
    pub data: Value,
}

impl SettingEvent {
    fn new(kind: &'static str, data: Value) -> SettingEvent {
        SettingEvent { kind, data }
    }
}

/// 新版的权限预设与它的两个开关（组合包 `permission-presets` 的表）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Permission {
    pub preset: &'static str,
    pub sandbox: &'static str,
    pub approval: &'static str,
}

/// 旧版三种权限模式对应的预设：请求批准、替我审批（Guardian）、完全访问。
const REQUEST: Permission = Permission {
    preset: "read-only",
    sandbox: "read-only",
    approval: "ask",
};
const AUTO_REVIEW: Permission = Permission {
    preset: "guardian",
    sandbox: "workspace-write",
    approval: "ask",
};
const FULL: Permission = Permission {
    preset: "danger-full-access",
    sandbox: "danger-full-access",
    approval: "never",
};

/// 内置路由的推理强度档位，与旧版同名（ftai-account 的模型模板）。
const REASONING_EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];

/// 旧会话的权限模式。没有记过的按旧版的回退算「替我审批」；认不出的值按最严的「请求批准」，不放宽。
pub fn permission_of(session: &Value) -> Permission {
    match session.get("permissionMode") {
        None | Some(Value::Null) => AUTO_REVIEW,
        Some(Value::String(mode)) => match mode.as_str() {
            "request" => REQUEST,
            "autoReview" => AUTO_REVIEW,
            "full" => FULL,
            _ => REQUEST,
        },
        Some(_) => REQUEST,
    }
}

/// 模型选择（`model/selection` 事件与默认模型共用的 `{ provider, model, reasoningEffort? }`）：路由 id 由调用方按旧提供方名称
/// 查出（[`crate::providers::route_of`]），模型 id 照搬（新版目录的 id 与旧版一样，内置路由的带路由前缀）。
/// - 强度只在内置路由上照搬（在它的档位里时）：导入的第三方路由同新版设置页建的一样不声明推理档位，带上强度的选择会在发送时
///   被拒。
/// - 没有对应路由（提供方已删除或没导入）、没选过模型的不写（None），用新版的默认。
/// - 模型已经下线的照写：导入时不查目录（要登录、要联网，重跑结果就不确定了），新界面发现不可用时改用默认模型并写回会话。
pub fn model_selection(
    route: Option<&str>,
    model: Option<&str>,
    effort: Option<&Value>,
) -> Option<Value> {
    let route = route?;
    let id = trim(model?);
    if id.is_empty() {
        return None;
    }
    let mut data = json!({ "provider": route, "model": id });
    // 第三方导入路由固定以 `custom-` 开头（不声明推理档位）；其余均为内置/托管路由，可保留推理强度。
    let builtin = !route.starts_with("custom-");
    if let Some(effort) = effort
        .and_then(Value::as_str)
        .filter(|effort| builtin && REASONING_EFFORTS.contains(effort))
    {
        data["reasoningEffort"] = effort.into();
    }
    Some(data)
}

/// 顶层会话的设置。模型见 [`model_selection`]，`route` 是会话所选提供方对应的路由。权限三条都写，同新版新建会话时的写法
/// （不经切换命令，没有「审批策略已变更」的提示）：少了预设，Guardian 与 workspace-write 的开关相同、认不出来；少了开关，
/// 预设与默认的开关对不上，同样认不出来。
pub fn session_settings(session: &Value, route: Option<&str>) -> Vec<SettingEvent> {
    let mut events = Vec::new();
    if let Some(model) = model_selection(
        route,
        str_of(session, "selectedModel"),
        session.get("reasoningEffort"),
    ) {
        events.push(SettingEvent::new("model/selection", model));
    }
    let permission = permission_of(session);
    events.push(SettingEvent::new(
        "permission/preset",
        json!({ "preset": permission.preset }),
    ));
    events.push(SettingEvent::new(
        "sandbox/mode",
        json!({ "mode": permission.sandbox }),
    ));
    events.push(SettingEvent::new(
        "approval/policy",
        json!({ "policy": permission.approval }),
    ));
    // 新版默认开，开着的不写
    if session.get("webSearchEnabled") == Some(&Value::Bool(false)) {
        events.push(SettingEvent::new(
            ftai_agent::catalog::WEB_SEARCH_RECORD,
            json!({ "enabled": false }),
        ));
    }
    // 照搬：新版读同一个数据源目录、同样的 id，认不出的源与分类由插件读取时跳过
    if let Some(selections) = session
        .get("dataSourceSelections")
        .filter(|selections| selections.as_array().is_some_and(|list| !list.is_empty()))
    {
        events.push(SettingEvent::new(
            ftai_agent::catalog::DATA_SOURCES_RECORD,
            json!({ "selections": selections }),
        ));
    }
    events
}

/// 子 agent 会话的权限：同委派时记在子会话里的（0.12 的 `subagent` 的 `captureDelegatedPolicyOverrides`）：沙箱随父会话、审批固定为
/// 不询问，都标来源为委派；父会话是完全访问时再记预设。旧数据只有父会话导入那一刻的权限，就按它算。导入的子会话不能接着对话，
/// 不写模型；联网与数据源由两个插件按顶层会话算，也不写。
pub fn subagent_settings(parent: Permission) -> Vec<SettingEvent> {
    let mut events = vec![
        SettingEvent::new(
            "sandbox/mode",
            json!({ "mode": parent.sandbox, "source": "delegation" }),
        ),
        SettingEvent::new(
            "approval/policy",
            json!({ "policy": "never", "source": "delegation" }),
        ),
    ];
    if parent.preset == FULL.preset {
        events.push(SettingEvent::new(
            "permission/preset",
            json!({ "preset": parent.preset }),
        ));
    }
    events
}

/// 0.12 的 `goal` 新建 goal 时默认的轮数上限（`defaultMaxGoalRounds`，组合里没改）。旧版按 token 预算限，没有轮数。
const DEFAULT_MAX_GOAL_ROUNDS: u64 = 256;

/// 安全整数且不为负（JS 的 `Number.isSafeInteger(value) && value >= 0`）。
fn timestamp(value: f64) -> Option<u64> {
    (value.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&value))
        .then_some(value as u64)
}

/// 进行中的 goal 写成新建它的记录：同一个 goal id、第 1 版、还没跑过轮次。旧版已用的时间与 token 新版没有对应，不带过来；
/// 新版重开会话后 goal 显示为进行中，由用户继续（宿主不会在导入后自己开跑）。目标是空的、时间不是时间戳时为 None（读这个会话
/// 时会被拒绝）。
pub fn goal_setting(goal: &LegacyGoal) -> Option<SettingEvent> {
    let objective = trim(&goal.objective);
    let (Some(created_at), Some(updated_at)) =
        (timestamp(goal.created_at), timestamp(goal.updated_at))
    else {
        return None;
    };
    if objective.is_empty() || goal.goal_id.is_empty() {
        return None;
    }
    Some(SettingEvent::new(
        "goal/change",
        json!({
            "kind": "goal/change",
            "version": 1,
            "operation": "create",
            "goal": {
                "id": goal.goal_id,
                "revision": 1,
                "objective": objective,
                "phase": "active",
                "maxGoalRounds": DEFAULT_MAX_GOAL_ROUNDS,
            },
            "roundsStarted": 0,
            "createdAt": created_at,
            "updatedAt": created_at.max(updated_at),
        }),
    ))
}
