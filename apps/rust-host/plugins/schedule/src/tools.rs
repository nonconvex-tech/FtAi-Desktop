//! 模型的四个定时工具 `schedule_create`、`schedule_list`、`schedule_update`、`schedule_delete`（0.12 的 tools.ts，
//! 派生自 `tool-schedule`）：新建绑定发起调用的主会话；查看、修改、删除作用于全部任务，任务仍属于原来的会话。
//!
//! - 结果是值的 JSON 文本（0.12 的 `renderValue`）；输入不对、找不到也是值（`{code, message}` 等），不算工具失败。
//! - 参数先按 schema 校验（`INVALID_ARGS`），再查 schema 表达不了的约束（恰好一个时间参数等）。
//! - 定时任务自动运行时没有人看着，读到的内容里可能藏着「删掉其他任务」：会话最近一次不是用户说话触发的，只能动自己的任务。
//! - 子 agent 调用一律拒绝。存储等内部失败只告诉模型「操作失败」，不暴露细节。
//! - 与 0.12 的差别：不移植 `presentCall`（界面待执行卡片的标题），界面按工具名显示。

use std::sync::{Arc, Weak};

use ftai_agent::args;
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_ext::{ToolExecution, ToolSchema};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::rules::{
    MAX_TITLE_LENGTH, MIN_EVERY_INTERVAL_SECONDS, REQUIRED_TITLE_MESSAGE, RunChange,
    ScheduleRecord, js_length, js_trim, schedule_view,
};
use crate::service::{Failure, Schedule};
use crate::store::Status;
use crate::time::safe_integer;
use crate::types::{
    ScheduleCatalogEntry, ScheduleDeleteResult, ScheduleMissCode, SchedulePauseResult,
};
use crate::update::{Content, UpdateOutcome};

// 明确区分持久化未来提醒（schedule_*）与当前会话后台命令（job_list/job_output），将共用的时间/时区格式说明收敛到主描述中以减少重复 schema 占用；
// 任务内容或时间不明确时先问用户：参数由模型填，它猜的时间工具分辨不出来。
// 末句要求对用户用日常说法讲时间，不出现 cron 表达式、工具名与参数名（用户反馈会话里暴露了代码层面的说法）。
const CREATE_DESCRIPTION: &str = "Create a persisted reminder in the current session delivering prompt as a future user turn when due (use job_list/job_output for active in-session commands). Pass exactly one timing field: after_seconds, at, every_seconds, daily, weekly, or cron. Local time uses HH:mm:ss[.fff] (1-3 fractional digits); time_zone requires UTC or IANA Area/Location (e.g. Asia/Shanghai). Nonexistent local times skip; repeated times fire once at the earlier instant. After a host restart, a recurring rule delivers only its latest missed run; missed unattended runs skip on resume. Delivery can repeat after a crash. If what to do or when to run is missing or unclear, ask the user before creating; do not guess. To change an existing reminder, use schedule_update instead. When talking to the user, describe timing in plain words (e.g. \"every weekday at 09:00\"); do not show cron expressions, tool names, or parameter names.";
const LIST_DESCRIPTION: &str = "List the reminders of every chat, with full content. state is scheduled, overdue, paused, or ended; paused and ended ones will not run at their scheduled time. thisChat marks those belonging to the current chat. When talking to the user, describe timing in plain words; do not show ids or cron expressions.";
const SCHEDULED_RUN_NOTE: &str = "These are only the reminders of this chat: a scheduled run cannot see or change those of other chats. If the one asked for is not here, tell the user this reason and that they can ask again right here. The limit ends once the user writes in this chat; list again then.";
const DELETE_DESCRIPTION: &str = "Delete a reminder of any chat by id; already-queued messages are not retracted. Delete without asking again when exactly one title, paused ones included, is what the user named. When several are, or none is and some are only similar, delete nothing and ask which one first.";
const UPDATE_DESCRIPTION: &str = "Update an active or paused reminder of any chat in place by id, or pause or resume it; pass at most one timing field, and omitted fields stay unchanged. When several titles are what the user named, or none is and some are only similar, change nothing and ask which one first. For a relative delay, compute the time and pass at. Describe timing to the user as schedule_create says.";
const TIME_DESCRIPTION: &str = "HH:mm:ss[.fff].";
const ZONE_DESCRIPTION: &str = "UTC or IANA Area/Location.";

/// `schedule_create` 与 `schedule_update` 共用的时间参数，顺序同 0.12。
fn selector_parameters() -> Vec<(&'static str, Value)> {
    vec![
        (
            "every_seconds",
            json!({
                "type": "number",
                "description": format!("Fixed interval in whole seconds (>= {MIN_EVERY_INTERVAL_SECONDS}), aligned to creation time (or save time on schedule_update)."),
            }),
        ),
        (
            "daily",
            json!({
                "type": "object",
                "description": "Every day at a local time.",
                "additionalProperties": false,
                "properties": {
                    "time": { "type": "string", "description": TIME_DESCRIPTION },
                    "time_zone": { "type": "string", "description": ZONE_DESCRIPTION },
                },
                "required": ["time", "time_zone"],
            }),
        ),
        (
            "weekly",
            json!({
                "type": "object",
                "description": "On the given weekdays at a local time.",
                "additionalProperties": false,
                "properties": {
                    "time": { "type": "string", "description": TIME_DESCRIPTION },
                    "time_zone": { "type": "string", "description": ZONE_DESCRIPTION },
                    "weekdays": {
                        "type": "array",
                        "description": "Unique ISO weekdays, 1 (Mon) to 7 (Sun).",
                        "items": { "type": "integer" },
                    },
                },
                "required": ["time", "time_zone", "weekdays"],
            }),
        ),
        (
            "cron",
            json!({
                "type": "object",
                "description": "Five-field numeric cron expression in time_zone.",
                "additionalProperties": false,
                "properties": {
                    "expression": {
                        "type": "string",
                        "description": "Numeric minute hour day-of-month month day-of-week (0|7=Sun..6=Sat; no names, @daily, ?, L, W), e.g. \"*/15 9-17 * * 1-5\". If both day fields are set, either matches.",
                    },
                    "time_zone": { "type": "string", "description": ZONE_DESCRIPTION },
                },
                "required": ["expression", "time_zone"],
            }),
        ),
        (
            "at",
            json!({
                "oneOf": [
                    {
                        "type": "string",
                        "description": "Strict YYYY-MM-DDTHH:mm:ss[.fff](Z|+HH:mm|-HH:mm), uppercase T/Z, <= 3 fractional digits, no -00:00.",
                    },
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "date": { "type": "string", "description": "YYYY-MM-DD." },
                            "time": { "type": "string", "description": TIME_DESCRIPTION },
                            "time_zone": { "type": "string", "description": ZONE_DESCRIPTION },
                        },
                        "required": ["date", "time", "time_zone"],
                    },
                ],
                "description": "Strict RFC 3339 date-time with offset, or local date, time, and time_zone.",
            }),
        ),
    ]
}

fn run_parameters() -> [(&'static str, Value); 2] {
    [
        (
            "new_chat_per_run",
            json!({ "type": "boolean", "description": "Run each time in a fresh chat with this chat's settings, without its history." }),
        ),
        (
            "archive_successful_runs",
            json!({ "type": "boolean", "description": "Archive each new chat after its reminder turn completes normally. Only applies when new_chat_per_run is true." }),
        ),
    ]
}

fn object_schema(properties: Vec<(&str, Value)>, required: &[&str]) -> Value {
    let properties: serde_json::Map<String, Value> = properties
        .into_iter()
        .map(|(name, schema)| (name.to_owned(), schema))
        .collect();
    let mut schema = json!({ "type": "object", "properties": properties });
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    schema
}

pub fn create_parameters() -> Value {
    let mut properties = vec![
        (
            "prompt",
            json!({ "type": "string", "description": "Reminder content delivered as a future user turn when due." }),
        ),
        (
            "title",
            json!({ "type": "string", "description": format!("Task name of at most {MAX_TITLE_LENGTH} characters, shown on the task card and in task lists.") }),
        ),
        (
            "after_seconds",
            json!({ "type": "integer", "description": "Positive integer delay in whole seconds (>= 1)." }),
        ),
    ];
    properties.extend(selector_parameters());
    properties.extend(run_parameters());
    object_schema(properties, &["prompt", "title"])
}

pub fn list_parameters() -> Value {
    object_schema(Vec::new(), &[])
}

pub fn delete_parameters() -> Value {
    object_schema(
        vec![(
            "id",
            json!({ "type": "string", "description": "Exact schedule id." }),
        )],
        &["id"],
    )
}

pub fn update_parameters() -> Value {
    let mut properties = vec![
        (
            "id",
            json!({ "type": "string", "description": "Schedule id returned by schedule_list." }),
        ),
        (
            "title",
            json!({ "type": "string", "description": format!("New task name of at most {MAX_TITLE_LENGTH} characters.") }),
        ),
        (
            "prompt",
            json!({ "type": "string", "description": "New reminder content, replacing the old one entirely." }),
        ),
        (
            "paused",
            json!({ "type": "boolean", "description": "true pauses, false resumes. A resumed one-time reminder whose time has passed runs at once." }),
        ),
    ];
    properties.extend(selector_parameters());
    properties.extend(run_parameters());
    object_schema(properties, &["id"])
}

/// 工具的名字、说明与参数 schema，按 0.12 注册的顺序。
pub fn definitions() -> Vec<ToolSchema> {
    [
        ("schedule_create", CREATE_DESCRIPTION, create_parameters()),
        ("schedule_list", LIST_DESCRIPTION, list_parameters()),
        ("schedule_delete", DELETE_DESCRIPTION, delete_parameters()),
        ("schedule_update", UPDATE_DESCRIPTION, update_parameters()),
    ]
    .into_iter()
    .map(|(name, description, parameters)| ToolSchema {
        name: name.into(),
        description: description.into(),
        parameters,
    })
    .collect()
}

fn error(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

/// 不便告诉模型细节的失败。
fn internal_error() -> Value {
    error("internal_error", "The schedule operation failed.")
}

/// 服务的失败换成给模型的值：输入错误原样，其余只说操作失败。
fn operation_error(failure: Failure) -> Value {
    match failure {
        Failure::Input { code, message } => error(code, &message),
        Failure::Stopping | Failure::Internal(_) => {
            if let Failure::Internal(error) = &failure {
                tracing::warn!("schedule: tool operation failed: {error:#}");
            }
            internal_error()
        }
    }
}

/// 给了的时间参数（键在就算）。
fn given<'a>(arguments: &'a Value, keys: &[&'a str]) -> Vec<&'a str> {
    keys.iter()
        .copied()
        .filter(|key| arguments.get(key).is_some())
        .collect()
}

fn blank(value: &Value) -> bool {
    js_trim(value.as_str().unwrap_or_default()).is_empty()
}

fn too_long(value: &Value) -> bool {
    js_length(js_trim(value.as_str().unwrap_or_default())) > MAX_TITLE_LENGTH
}

/// 给了的间隔：安全整数，不小于 60 秒。
fn invalid_interval(every_seconds: Option<&Value>) -> Option<Value> {
    let seconds = every_seconds?;
    let Some(seconds) = seconds.as_f64().and_then(safe_integer) else {
        return Some(error(
            "invalid_rule",
            "every_seconds must be a safe integer.",
        ));
    };
    (seconds < MIN_EVERY_INTERVAL_SECONDS).then(|| {
        error(
            "frequency_too_high",
            &format!("every_seconds must be at least {MIN_EVERY_INTERVAL_SECONDS}."),
        )
    })
}

const CREATE_KEYS: [&str; 10] = [
    "new_chat_per_run",
    "archive_successful_runs",
    "prompt",
    "title",
    "after_seconds",
    "at",
    "every_seconds",
    "daily",
    "weekly",
    "cron",
];
const CREATE_SELECTORS: [&str; 6] = [
    "after_seconds",
    "at",
    "every_seconds",
    "daily",
    "weekly",
    "cron",
];
const UPDATE_KEYS: [&str; 11] = [
    "paused",
    "new_chat_per_run",
    "archive_successful_runs",
    "id",
    "title",
    "prompt",
    "at",
    "every_seconds",
    "daily",
    "weekly",
    "cron",
];
const UPDATE_SELECTORS: [&str; 5] = ["at", "every_seconds", "daily", "weekly", "cron"];

fn unknown_key(arguments: &Value, allowed: &[&str]) -> bool {
    arguments
        .as_object()
        .is_some_and(|object| object.keys().any(|key| !allowed.contains(&key.as_str())))
}

/// schema 表达不了的建任务约束。
fn validate_create(arguments: &Value) -> Option<Value> {
    if unknown_key(arguments, &CREATE_KEYS) || given(arguments, &CREATE_SELECTORS).len() != 1 {
        return Some(error(
            "invalid_selector",
            "schedule_create accepts exactly one of after_seconds, at, every_seconds, daily, weekly, or cron.",
        ));
    }
    if blank(&arguments["prompt"]) {
        return Some(error(
            "invalid_prompt",
            "prompt must be non-empty after trimming.",
        ));
    }
    if blank(&arguments["title"]) {
        return Some(error("invalid_prompt", REQUIRED_TITLE_MESSAGE));
    }
    if too_long(&arguments["title"]) {
        return Some(error(
            "invalid_prompt",
            &format!("title must be at most {MAX_TITLE_LENGTH} characters."),
        ));
    }
    if let Some(after) = arguments.get("after_seconds")
        && !after
            .as_f64()
            .and_then(safe_integer)
            .is_some_and(|seconds| seconds > 0)
    {
        return Some(error(
            "invalid_rule",
            "after_seconds must be a positive safe integer.",
        ));
    }
    invalid_interval(arguments.get("every_seconds"))
}

/// schema 表达不了的修改约束。
fn validate_update(arguments: &Value) -> Option<Value> {
    let selectors = given(arguments, &UPDATE_SELECTORS).len();
    if unknown_key(arguments, &UPDATE_KEYS) || selectors > 1 {
        return Some(error(
            "invalid_selector",
            "schedule_update accepts at most one of at, every_seconds, daily, weekly, or cron.",
        ));
    }
    let id = arguments["id"].as_str().unwrap_or_default();
    if id.is_empty() || js_trim(id) != id {
        return Some(error(
            "invalid_rule",
            "schedule_update id must be non-empty without surrounding whitespace.",
        ));
    }
    let (title, prompt) = (arguments.get("title"), arguments.get("prompt"));
    // 除了 id 什么都没给
    if given(arguments, &UPDATE_KEYS).len() == 1 {
        return Some(error(
            "invalid_selector",
            "schedule_update needs at least one field to change.",
        ));
    }
    if title.is_some_and(blank) {
        return Some(error("invalid_prompt", REQUIRED_TITLE_MESSAGE));
    }
    if title.is_some_and(too_long) {
        return Some(error(
            "invalid_prompt",
            &format!("title must be at most {MAX_TITLE_LENGTH} characters."),
        ));
    }
    if prompt.is_some_and(blank) {
        return Some(error(
            "invalid_prompt",
            "prompt must be non-empty after trimming.",
        ));
    }
    invalid_interval(arguments.get("every_seconds"))
}

/// 修改带的那一个时间改动（0.12 的 `timingChangeFrom`）。
fn timing_change(arguments: &Value) -> Option<Value> {
    let (kind, selector) = [
        ("at", "at"),
        ("every", "every_seconds"),
        ("daily", "daily"),
        ("weekly", "weekly"),
        ("cron", "cron"),
    ]
    .into_iter()
    .find(|(_, selector)| arguments.get(selector).is_some())?;
    let mut change = serde_json::Map::new();
    change.insert("kind".into(), kind.into());
    change.insert(selector.into(), arguments[selector].clone());
    Some(Value::Object(change))
}

/// 任务视图；暂停与结束的任务不会再按时运行，`state` 不写 scheduled 或 overdue。
fn task_view(record: &ScheduleRecord, status: Status, now: i64) -> Value {
    let mut view = schedule_view(record, now);
    match status {
        Status::Active => {}
        Status::Paused => view["state"] = "paused".into(),
        Status::Inactive => view["state"] = "ended".into(),
    }
    view
}

struct Tools {
    name: &'static str,
    schedule: Weak<Schedule>,
}

impl Tools {
    /// 子 agent 不能用定时工具。
    fn caller_refusal(&self, schedule: &Schedule, session_id: &str) -> Option<Value> {
        schedule.sessions.delegated(session_id).then(|| {
            error(
                "subagent_session",
                "A delegated subagent cannot use reminders.",
            )
        })
    }

    /// 这次调用能动的任务，按下一次的时刻排序。
    fn reachable(
        schedule: &Schedule,
        session_id: &str,
    ) -> Result<Vec<ScheduleCatalogEntry>, Failure> {
        let all = schedule.sessions.user_spoke_last(session_id);
        let mut entries = schedule.catalog()?;
        entries.retain(|entry| all || entry.session_id == session_id);
        Ok(entries)
    }

    fn find(
        schedule: &Schedule,
        session_id: &str,
        id: &str,
    ) -> Result<Option<ScheduleCatalogEntry>, Failure> {
        Ok(Self::reachable(schedule, session_id)?
            .into_iter()
            .find(|entry| entry.record.id == id))
    }

    async fn run(&self, arguments: Value, session_id: &str) -> Value {
        let Some(schedule) = self.schedule.upgrade() else {
            return internal_error();
        };
        // 删除先查 id，再看调用方（同 0.12）
        if self.name == "schedule_delete" {
            let id = arguments["id"].as_str().unwrap_or_default();
            if id.is_empty() || js_trim(id) != id {
                return error(
                    "invalid_rule",
                    "schedule_delete id must be non-empty without surrounding whitespace.",
                );
            }
        }
        if let Some(refusal) = self.caller_refusal(&schedule, session_id) {
            return refusal;
        }
        let now = || schedule.clock.now();
        match self.name {
            "schedule_create" => {
                if let Some(invalid) = validate_create(&arguments) {
                    return invalid;
                }
                match schedule.create(session_id, &arguments).await {
                    Ok(record) => schedule_view(&record, now()),
                    Err(failure) => operation_error(failure),
                }
            }
            "schedule_list" => match Self::reachable(&schedule, session_id) {
                Ok(entries) => {
                    let views: Value = entries
                        .iter()
                        .map(|entry| {
                            let mut view = task_view(&entry.record, entry.status, now());
                            // 「这个任务」指当前聊天的：任务可以在页面上建，聊天记录里不一定有它的 id
                            if entry.session_id == session_id {
                                view["thisChat"] = true.into();
                            }
                            view
                        })
                        .collect();
                    if schedule.sessions.user_spoke_last(session_id) {
                        views
                    } else {
                        // 写在结果里：只写在工具说明里时，模型会把「看不到」答成「没有这个任务」
                        json!({ "reminders": views, "note": SCHEDULED_RUN_NOTE })
                    }
                }
                Err(failure) => operation_error(failure),
            },
            "schedule_delete" => {
                let id = arguments["id"].as_str().unwrap_or_default();
                let owner = match Self::find(&schedule, session_id, id) {
                    Ok(Some(entry)) => entry.session_id,
                    Ok(None) => return out_of_reach(&schedule, session_id, delete_miss(id)),
                    Err(failure) => return operation_error(failure),
                };
                schedule
                    .delete(&owner, id)
                    .await
                    .map_or_else(operation_error, delete_result)
            }
            _ => {
                if let Some(invalid) = validate_update(&arguments) {
                    return invalid;
                }
                let id = arguments["id"].as_str().unwrap_or_default();
                self.update(&schedule, session_id, id, &arguments)
                    .await
                    .unwrap_or_else(operation_error)
            }
        }
    }

    /// 修改：以任务所属的会话调用服务，`expected` 是此刻的记录；内容改成之后再暂停或继续。
    async fn update(
        &self,
        schedule: &Schedule,
        session_id: &str,
        id: &str,
        arguments: &Value,
    ) -> Result<Value, Failure> {
        let Some(task) = Self::find(schedule, session_id, id)? else {
            return Ok(out_of_reach(
                schedule,
                session_id,
                update_miss(id, ScheduleMissCode::ScheduleNotFound),
            ));
        };
        let owner = &task.session_id;
        let change = timing_change(arguments);
        let content = Content {
            title: arguments.get("title"),
            prompt: arguments.get("prompt"),
            run: RunChange::of_arguments(arguments),
        };
        let record = match schedule
            .update(owner, id, &json!(task.record), change.as_ref(), content)
            .await?
        {
            UpdateOutcome::Record { record, .. } => record,
            UpdateOutcome::Miss(code) => return Ok(update_miss(id, code)),
            other => return Ok(json!(other.into_result(id))),
        };
        let paused = match arguments["paused"].as_bool() {
            None => return Ok(task_view(&record, task.status, schedule.clock.now())),
            Some(true) => schedule.pause(owner, id).await?,
            Some(false) => schedule.resume(owner, id).await?,
        };
        Ok(match paused {
            SchedulePauseResult::Status { status, record, .. } => {
                task_view(&record, status, schedule.clock.now())
            }
            // 同一次调用里的其他修改已经存下，照实给出现在的样子，不能说没改成
            SchedulePauseResult::Miss(miss) => {
                let mut view = task_view(&record, task.status, schedule.clock.now());
                view["code"] = json!(miss.code);
                view["message"] = miss_message(miss.code).into();
                view
            }
            SchedulePauseResult::Invalid(error) => json!(error),
        })
    }
}

fn miss_message(code: ScheduleMissCode) -> &'static str {
    match code {
        ScheduleMissCode::ScheduleNotFound => "No reminder with this id is available.",
        ScheduleMissCode::ScheduleEnded => {
            "This reminder has already ended and can no longer be updated."
        }
        ScheduleMissCode::ScheduleConflict => {
            "This reminder changed before the update could be saved; list or inspect the latest state and retry."
        }
        ScheduleMissCode::DeliveryCursorNotFound => "The delivery history cursor was not found.",
        ScheduleMissCode::ModelUnavailable => {
            "The model of this reminder's chat is currently unavailable, so the reminder cannot run or be resumed until the user chooses another model for it."
        }
    }
}

/// 定时运行里找不到时补上原因：可能是别的聊天的任务。用户在对话里问时不提，那时任务确实不存在。
fn out_of_reach(schedule: &Schedule, session_id: &str, mut miss: Value) -> Value {
    if !schedule.sessions.user_spoke_last(session_id) {
        miss["message"] = format!(
            "{} A scheduled run can only reach the reminders of its own chat.",
            miss_message(ScheduleMissCode::ScheduleNotFound)
        )
        .into();
    }
    miss
}

fn update_miss(id: &str, code: ScheduleMissCode) -> Value {
    json!({
        "id": id,
        "updated": false,
        "code": code,
        "message": miss_message(code),
    })
}

fn delete_result(result: ScheduleDeleteResult) -> Value {
    if result.deleted {
        json!(result)
    } else {
        delete_miss(&result.id)
    }
}

fn delete_miss(id: &str) -> Value {
    let code = ScheduleMissCode::ScheduleNotFound;
    json!({
        "id": id,
        "deleted": false,
        "code": code,
        "message": miss_message(code),
    })
}

/// 这次调用要动的是别的聊天的任务时，给出它的标题；本聊天的、动不了的（定时运行里别的聊天的）与不存在的为 None。
pub fn foreign_task(schedule: &Schedule, session_id: &str, id: &str) -> Option<String> {
    // 读不出目录时执行那一步同样读不出，什么也改不了
    let entry = Tools::find(schedule, session_id, id).ok()??;
    (entry.session_id != session_id).then_some(entry.record.title)
}

struct Executor {
    tools: Arc<Tools>,
    parameters: Value,
}

impl ToolExecutor for Executor {
    fn execute(
        &self,
        exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let tools = self.tools.clone();
        let parameters = self.parameters.clone();
        async move {
            let arguments = args::parse(&exec.arguments);
            let violations = args::violations(&parameters, &arguments);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            ToolResult::ok(tools.run(arguments, &exec.agent.id).await.to_string())
        }
        .boxed()
    }
}

/// 四个工具；本身不需要审批（同 0.12），改或删别的聊天的任务时由 [`crate::approval`] 询问。
pub fn schedule_tools(schedule: Weak<Schedule>) -> Vec<Tool> {
    definitions()
        .into_iter()
        .map(|schema| {
            let name = match schema.name.as_str() {
                "schedule_create" => "schedule_create",
                "schedule_list" => "schedule_list",
                "schedule_delete" => "schedule_delete",
                _ => "schedule_update",
            };
            Tool {
                executor: Arc::new(Executor {
                    tools: Arc::new(Tools {
                        name,
                        schedule: schedule.clone(),
                    }),
                    parameters: schema.parameters.clone(),
                }),
                schema,
                needs_approval: false,
            }
        })
        .collect()
}
