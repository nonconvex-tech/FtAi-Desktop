//! 「本对话允许」在会话日志里的折算（apps/computer-use/README.md）。
//!
//! 审批卡上选「本对话允许」追加一条授权记录 [`GRANT_RECORD`]，在对话「来源」卡片里撤销追加一条撤销记录
//! [`REVOKE_RECORD`]。两种都是可忽略的插件记录，只追加、不改写，重启后照样读出来。同一应用（包名不分大小写）按事件
//! 顺序以最后一条为准：最后一条是授权，才算本对话已允许。分叉的会话继承来源到分叉点为止的全部记录，之后各自追加，
//! 所以分叉前后各管各的。
//!
//! 纯函数：只读交进来的会话事件（`events_json` 的形状），不碰宿主。

use std::collections::HashMap;

use serde_json::Value;

/// 「本对话允许」的授权记录：`{ bundle_id, name? }`。
///
/// `name` 是授权时插件认得的应用显示名，插件那时还不认得就不写；旧版本写下的记录也没有它。
pub const GRANT_RECORD: &str = "plugin:ftai/computer-use-grant";

/// 撤销「本对话允许」的记录：`{ bundle_id }`。格式冻结，0.12 读到时按可忽略跳过。
pub const REVOKE_RECORD: &str = "plugin:ftai/computer-use-revoke";

/// 本对话已允许的一个应用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionGrant {
    /// 这段有效期里第一条授权记录写下的包名，原样保留大小写。撤销时界面把它原样传回来。
    pub bundle_id: String,
    /// 这个应用最新一条带名字的授权记录里的名字；全都没有名字时为 `None`，由调用方往后退。
    pub name: Option<String>,
}

/// 这条会话事件是授权或撤销记录：它落盘之后，本对话已允许的应用可能变了。
pub fn is_grant_record(event: &Value) -> bool {
    matches!(event["type"].as_str(), Some(GRANT_RECORD | REVOKE_RECORD))
}

/// 按事件顺序折算出本对话已允许的应用，按这段有效期里第一次授权的时间排列。
///
/// - 同一应用没撤销又连着授权多次（两张卡同时开着都选了本对话允许），位置按这段有效期里的第一次，不往后挪；
/// - 撤销后再授权算新的一段，排到当时已允许的应用之后；
/// - 名字取这个应用在整个日志里最新一条带名字的授权记录，不限于当前这一段：名字说的是应用本身，与哪一段授权无关。
pub fn session_grants(events: &[Value]) -> Vec<SessionGrant> {
    // 已允许的应用，按这一段的开始顺序：(小写包名, 写下的包名)。数量是一个对话里允许过的应用数，线性查找足够。
    let mut active: Vec<(String, String)> = Vec::new();
    let mut names: HashMap<String, String> = HashMap::new();
    for event in events {
        let kind = event["type"].as_str();
        if !matches!(kind, Some(GRANT_RECORD | REVOKE_RECORD)) {
            continue;
        }
        let Some(bundle_id) = event["data"]["bundle_id"].as_str() else {
            continue;
        };
        let key = bundle_id.to_ascii_lowercase();
        if kind == Some(REVOKE_RECORD) {
            active.retain(|(granted, _)| *granted != key);
            continue;
        }
        // 空串当作没存名字：退到插件认得的名字，而不是在区块里画出一行空白。
        if let Some(name) = event["data"]["name"]
            .as_str()
            .filter(|name| !name.is_empty())
        {
            names.insert(key.clone(), name.to_owned());
        }
        if !active.iter().any(|(granted, _)| *granted == key) {
            active.push((key, bundle_id.to_owned()));
        }
    }
    active
        .into_iter()
        .map(|(key, bundle_id)| SessionGrant {
            name: names.remove(&key),
            bundle_id,
        })
        .collect()
}

/// 这个应用本对话是否已允许：同一应用（包名不分大小写）最后一条记录是授权。
///
/// 与 [`session_grants`] 的结论一致，只是从后往前找第一条相关记录，不必折完整个日志。
pub fn allows(events: &[Value], bundle_id: &str) -> bool {
    events
        .iter()
        .rev()
        .find(|event| {
            is_grant_record(event)
                && event["data"]["bundle_id"]
                    .as_str()
                    .is_some_and(|recorded| recorded.eq_ignore_ascii_case(bundle_id))
        })
        .is_some_and(|event| event["type"] == GRANT_RECORD)
}
