//! 宿主协议 `ftaiSchedule.*` 边界上的请求与结果，形状同 0.12 的 `@ftai/plugin-schedule/types`。记录、状态与发送记录的
//! 类型在 [`rules`](crate::rules) 与 [`store`](crate::store) 里；界面的类型由它们一起生成（tests/typescript.rs）。
//!
//! 选择器（`at`、`daily` 等）与修改的内容按 JSON 校验（[`rules`](crate::rules) 与 [`update`](crate::update)，与模型工具
//! 共用 0.12 的报错顺序与说明）：请求解码成这里的类型之后再原样写回 JSON 交给它们，没给的选择器不写出（规则按键在不在
//! 判断给了几个）。请求的形状不对（缺字段、类型不对、选择器多出键）在解码时就报 `invalid_params`；内容不合规（时间已过、
//! 时区不认识等）才是带 `code` 的结果。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::rules::ScheduleRecord;
use crate::store::{Delivery, Receipt, Retention, Status};

// ── 请求 ────────────────────────────────────────────────────────────────────

/// 定位一个任务：任务 id 与它绑定的会话（宿主按两者一起核对）。暂停、恢复、立即运行与删除用它。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTaskRequest {
    pub session_id: String,
    pub id: String,
}

/// 会话里进行中的任务（`list`，界面不用）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleListRequest {
    pub session_id: String,
}

/// `at` 的本地日历写法。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct LocalAtInput {
    /// 四位年份的 ISO 日期。
    pub date: String,
    /// 本地钟点 `HH:mm:ss`，可带一到三位小数。
    pub time: String,
    /// `UTC` 或 IANA 的 Area/Location 时区名。
    pub time_zone: String,
}

/// 一次性的时刻：带偏移的 RFC 3339 字符串，或本地日历时刻。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum AtInput {
    Instant(String),
    Local(LocalAtInput),
}

/// 每天的本地钟点。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct DailyInput {
    /// 本地钟点 `HH:mm:ss`，可带一到三位小数。
    pub time: String,
    /// `UTC` 或 IANA 的 Area/Location 时区名。
    pub time_zone: String,
}

/// 每周的本地钟点与星期。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct WeeklyInput {
    /// 本地钟点 `HH:mm:ss`，可带一到三位小数。
    pub time: String,
    /// `UTC` 或 IANA 的 Area/Location 时区名。
    pub time_zone: String,
    /// 非空的 ISO 星期集合，周一 1 到周日 7，不重复。
    // 按 JSON 的数交给规则，整数与范围由规则校验
    pub weekdays: Vec<f64>,
}

/// 五段 cron（分 时 日 月 星期），在给出的时区里算。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct CronInput {
    pub expression: String,
    /// `UTC` 或 IANA 的 Area/Location 时区名。
    pub time_zone: String,
}

/// 建任务的名字、指令与恰好一种规则（模型工具 `schedule_create` 的参数）。
// 写回 JSON 时没给的选择器不出现：规则按键在不在判断给了几个
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ScheduleCreateRequest {
    // 两个开关同其余字段一样用模型工具的 snake_case；修改请求整份是 camelCase，所以两处写法不同，不合成一个类型。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub new_chat_per_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub archive_successful_runs: Option<bool>,
    /// 到点时的提醒内容，trim 之后非空。
    pub prompt: String,
    /// 任务名：trim 之后非空，不超过 120 个字符。
    pub title: String,
    /// 一次性：从现在起的秒数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub after_seconds: Option<f64>,
    /// 一次性：指定的时刻。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub at: Option<AtInput>,
    /// 重复：固定间隔的秒数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub every_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub daily: Option<DailyInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub weekly: Option<WeeklyInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub cron: Option<CronInput>,
}

/// 界面建任务：模型工具的创建参数加上到点时投递到的会话。
#[derive(Debug, Clone, PartialEq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCreateTaskRequest {
    pub session_id: String,
    /// 名字是界面的占位：会话第一次由模型起好标题时，任务名改用这个标题。
    #[serde(default)]
    #[ts(optional)]
    pub title_from_chat: Option<bool>,
    #[serde(flatten)]
    pub request: ScheduleCreateRequest,
}

/// 只改时间：种类可以与原来的不同，一次性的时刻用 `at`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ScheduleTimingChange {
    At { at: AtInput },
    Every { every_seconds: f64 },
    Daily { daily: DailyInput },
    Weekly { weekly: WeeklyInput },
    Cron { cron: CronInput },
}

/// 先核对再修改：给出的名字、指令与时间替换原来的，没给的不变。
#[derive(Debug, Clone, PartialEq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleUpdateRequest {
    // 同其余字段用 camelCase（建任务请求是模型工具的 snake_case，见 `ScheduleCreateRequest`）。
    #[serde(default)]
    #[ts(optional)]
    pub new_chat_per_run: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub archive_successful_runs: Option<bool>,
    pub session_id: String,
    pub id: String,
    /// 打开编辑时看到的整份记录（含已定的下一次）。
    // 宿主按存下的记录同样严格地解码再比对，不合规是 `invalid_rule` 的结果而不是请求失败，所以收原样的 JSON
    #[ts(type = "ScheduleRecord")]
    pub expected: Value,
    /// 新的时间；没给时保留已定的下一次。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub change: Option<ScheduleTimingChange>,
    /// 新的任务名（trim 之后非空，不超过 120 个字符）；没给时不变。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    /// 新的指令（trim 之后非空）；没给时不变。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub prompt: Option<String>,
}

/// 发送记录的一页（从新到旧）。
#[derive(Debug, Clone, PartialEq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDeliveryHistoryRequest {
    pub session_id: String,
    pub id: String,
    /// 一页的条数：1 到 100 的安全整数。
    // 按 JSON 的数交给校验，不合规时报 `invalid_rule`
    pub limit: f64,
    /// 上一页最后一条的消息 id（这一页不含它）；没给时从最新的开始。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub before: Option<String>,
}

/// 把一个会话的全部任务转给另一个会话（编辑重发时新会话接替旧会话）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTransferRequest {
    pub from_session_id: String,
    pub to_session_id: String,
}

// ── 结果 ────────────────────────────────────────────────────────────────────

/// 输入不合规时的错误值，与模型工具返回的同一套：`invalid_prompt`、`invalid_selector`、`invalid_rule`、
/// `invalid_time_zone`、`not_future`、`time_out_of_range`、`frequency_too_high`、`subagent_session`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct ScheduleToolError {
    pub code: &'static str,
    /// 英文说明（同 0.12），界面按 `code` 翻译。
    pub message: String,
}

/// 没做成的原因：找不到这个任务（或它不属于这个会话）、任务已结束、调用方看到的记录已经不是现在的、翻页的游标
/// 找不到了，或者任务会话选中的模型在当前账号下不可用。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleMissCode {
    ScheduleNotFound,
    ScheduleEnded,
    ScheduleConflict,
    DeliveryCursorNotFound,
    ModelUnavailable,
}

/// 没做成，任务不变。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct ScheduleMiss {
    pub id: String,
    pub code: ScheduleMissCode,
}

/// 界面的目录里的一项：记录加上绑定的会话、状态与最后一次投递。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCatalogEntry {
    #[serde(flatten)]
    pub record: ScheduleRecord,
    /// 到点时投递到的会话。
    pub session_id: String,
    pub status: Status,
    /// 最近一次被会话落盘确认的投递；还没投递过时没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_delivery: Option<Receipt>,
}

/// 建好的任务，或输入不合规时的错误。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum ScheduleCreateTaskResult {
    Created { record: ScheduleRecord },
    Invalid(ScheduleToolError),
}

/// 修改的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum ScheduleUpdateResult {
    /// 现在的记录；`updated` 为 false 时什么都没变。
    Record {
        id: String,
        updated: bool,
        record: ScheduleRecord,
    },
    /// 没改（`updated` 总是 false）：找不到、已结束，或调用方看到的记录已经不是现在的。
    Miss {
        id: String,
        updated: bool,
        code: ScheduleMissCode,
    },
    /// 新的名字、指令或时间不合规。
    Invalid(ScheduleToolError),
}

/// 暂停或恢复的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum SchedulePauseResult {
    /// 之后的状态与记录：恢复会重算重复任务的下一次，所以带上记录。
    Status {
        id: String,
        status: Status,
        record: ScheduleRecord,
    },
    Miss(ScheduleMiss),
    /// 恢复到收不到投递的会话（子 agent 的），或重算下一次时规则不合规。
    Invalid(ScheduleToolError),
}

/// 立即运行的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum ScheduleTriggerResult {
    /// 投递已被会话落盘确认（`delivered` 总是 true）。
    Delivered {
        id: String,
        delivered: bool,
    },
    Miss(ScheduleMiss),
}

/// 删除的结果：删掉了，或者找不到（`deleted` 为 false 时带 `code`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct ScheduleDeleteResult {
    pub id: String,
    pub deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<ScheduleMissCode>,
}

/// 转过去的任务数，或目标会话收不到投递时的拒绝（`subagent_session`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum ScheduleTransferResult {
    Moved { moved: usize },
    Refused(ScheduleToolError),
}

/// 发送记录的一页，从新到旧。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDeliveryHistoryPage {
    pub id: String,
    pub records: Vec<Delivery>,
    /// 更早的记录可能看不到了（旧数据只有最后一次，或者被裁掉过）；缺的回执不会补出来。
    pub earlier_records_unavailable: bool,
    /// 追加时裁掉过记录才为 true；旧数据里没有这项时为 false。
    pub earlier_records_pruned: bool,
    /// 宿主现在的保留设置（追加发送记录时按它裁剪）。
    pub retention: Retention,
    /// 这一页最早一条的消息 id，只在还有更早的记录时给出；作为下一页的 `before`。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_before: Option<String>,
}

/// 发送记录的一页，或找不到任务、找不到游标。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum ScheduleDeliveryHistoryResult {
    Page(ScheduleDeliveryHistoryPage),
    Miss(ScheduleMiss),
}
