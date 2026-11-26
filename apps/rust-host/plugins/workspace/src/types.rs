//! 存储格式、给界面与其他插件的视图，以及本插件的扩展点（归档的两个点在扩展点表里，这里转出）。
//!
//! 存储格式与 0.12 的 `workspace` 的域声明相同（`storages/workspace.json`，版本 2），0.12 写下的文件原地可用。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// 一个工作区的记录。`path` 是登记时的真实路径；`sessionIds` 是有序的归属账（顺序即显示顺序）；时间是 ISO-8601。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub path: String,
    pub title: String,
    pub session_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// 两步写入之间的可恢复标记：先落盘标记，再让记录与顺序可能出现分歧，启动时据此区分中断的操作与介质损坏。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "lowercase")]
pub enum PendingMutation {
    #[serde(rename_all = "camelCase")]
    Create { workspace_id: String },
    #[serde(rename_all = "camelCase")]
    Delete { workspace_id: String },
}

impl PendingMutation {
    pub fn workspace_id(&self) -> &str {
        match self {
            PendingMutation::Create { workspace_id } | PendingMutation::Delete { workspace_id } => {
                workspace_id
            }
        }
    }

    fn operation(&self) -> &'static str {
        match self {
            PendingMutation::Create { .. } => "create",
            PendingMutation::Delete { .. } => "delete",
        }
    }
}

impl std::fmt::Display for PendingMutation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.operation())
    }
}

/// 登记的全局状态。`initialized` 区分合法的空登记与还没做历史引导的登记；`workspaceIds` 是权威的显示顺序；
/// 归档集与置顶集是叠在归属账之上的全局集合（归档的会话保留它的归属位置，取消归档时回到原处），二者互斥。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDomainState {
    pub initialized: bool,
    /// 首次使用时建的默认工作区，登记删掉后仍保留（0.12 的界面不用，原样保留）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_workspace_id: Option<String>,
    pub workspace_ids: Vec<String>,
    #[serde(default)]
    pub archived_session_ids: Vec<String>,
    #[serde(default)]
    pub pinned_session_ids: Vec<String>,
    /// 开始记已读的时间（毫秒）：这台宿主第一次带着已读状态启动时记下。没有已读记录的会话按读到这一刻算，
    /// 否则升级后全部历史会话都会显示未读（docs/features/sidebar-session-list.md「状态优先级与宿主已读算法」）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_since: Option<u64>,
    /// 会话的已读状态：会话 id → 已读时间与手动标的未读。只记读过或标过的会话。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub read_states: BTreeMap<String, ReadState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_mutation: Option<PendingMutation>,
}

/// 一个会话的已读状态。界面算未读：手动标了未读，或最近一轮的结束（会话目录的 `lastTurnEnd`）晚于已读时间。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadState {
    /// 最后一次读的时间（毫秒，宿主的时钟，与会话事件的时间同一个钟）。
    pub read_at: u64,
    /// 用户手动标为未读；读一次就清掉。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub marked_unread: bool,
}

impl Default for WorkspaceDomainState {
    fn default() -> WorkspaceDomainState {
        WorkspaceDomainState {
            initialized: false,
            default_workspace_id: None,
            workspace_ids: Vec::new(),
            archived_session_ids: Vec::new(),
            pinned_session_ids: Vec::new(),
            read_since: None,
            read_states: BTreeMap::new(),
            pending_mutation: None,
        }
    }
}

/// 给界面的工作区（同 0.12 的 `api-workspace-controller` 的 `workspaceView`）；`sessionIds` 只含按会话头核对过归属的会话。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceView {
    pub workspace_id: String,
    pub path: String,
    pub title: String,
    pub session_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// 登记的整体快照：按显示顺序的工作区，以及归档集与置顶集。会话与项目目录（Agent 核心的 `catalog.watch`）据此填归属、归档与置顶。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrySnapshot {
    pub workspaces: Vec<WorkspaceView>,
    pub archived_session_ids: Vec<String>,
    pub pinned_session_ids: Vec<String>,
    /// 开始记已读的时间；没有已读记录的会话按读到这一刻算。旧版宿主的快照没有这一项，界面据此不显示它的未读与出错。
    pub read_since: u64,
    /// 读过或标过的会话的已读状态。
    pub read_states: BTreeMap<String, ReadState>,
}

/// 归档前问会话的工作与归档后请各方停下：两个扩展点由工作区登记发出，定义在扩展点表里（Agent 核心也监听，不依赖本插件）。
pub use ftai_ext::{
    SessionActivity, SessionActivityRequest, WorkspaceSessionActivity, WorkspaceSessionStop,
};

/// 扩展点 `workspace/changed`：登记有了变化（工作区、顺序、归属、归档或置顶），读者重取 [`RegistrySnapshot`]。
pub struct WorkspaceChanged;

impl ftai_framework::Event for WorkspaceChanged {
    const NAME: &'static str = "workspace/changed";
    type Input = ();
    type Output = ();
}

/// ISO-8601 的 UTC 时间，精确到毫秒（同 JS 的 `Date#toISOString`）。
pub fn iso_from_millis(millis: i64) -> String {
    let days = millis.div_euclid(86_400_000);
    let within = millis.rem_euclid(86_400_000);
    // 公历换算（Howard Hinnant 的 civil_from_days）
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        within / 3_600_000,
        within / 60_000 % 60,
        within / 1000 % 60,
        within % 1000
    )
}

/// 当前时间的 ISO-8601 写法。
pub fn iso_now() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as i64);
    iso_from_millis(millis)
}

/// 解析 [`iso_from_millis`] 写下的时间（`Date.parse` 的子集）；解析不了为 None。
pub fn parse_iso_millis(text: &str) -> Option<i64> {
    let (date, time) = text.strip_suffix('Z')?.split_once('T')?;
    let mut date = date.splitn(3, '-').map(str::parse::<i64>);
    let (year, month, day) = (date.next()?.ok()?, date.next()?.ok()?, date.next()?.ok()?);
    let (clock, fraction) = time.split_once('.').unwrap_or((time, "0"));
    let mut clock = clock.splitn(3, ':').map(str::parse::<i64>);
    let (hour, minute, second) = (
        clock.next()?.ok()?,
        clock.next()?.ok()?,
        clock.next()?.ok()?,
    );
    let millis: i64 = format!("{fraction:0<3}")[..3].parse().ok()?;
    // 公历换算（Howard Hinnant 的 days_from_civil）
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let yoe = year.rem_euclid(400);
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400_000 + ((hour * 60 + minute) * 60 + second) * 1000 + millis)
}
