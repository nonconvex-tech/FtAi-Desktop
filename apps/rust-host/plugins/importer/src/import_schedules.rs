//! 旧版的定时任务 → schedule 插件的任务（同 0.12 导入器的 `import-schedules.ts`，读
//! `desktop/automations.json`）。在会话之后导入：任务要挂到会话上。
//!
//! - 规则按 [`crate::schedule_rule`] 换算，表达不了的不导入（原因码计入报告），每 n 小时的起算时刻可能与旧版不同，报告里注明。
//!   下次运行时间由插件从导入时按规则算。
//! - 挂到已有会话的，挂到那个会话导入后的 id；那个会话这一项失败了时任务也记为失败、下次一起导，按规则没导入的会话上的任务不导。
//! - 「每次新开会话」的，在目标项目下建一个承载会话（id 由旧任务 id 定，以任务名命名，用任务的模型、权限「替我审批」），之后
//!   每次运行都投递到这个会话（新版不再每次新开会话，见 capability-map）。
//! - 可重入：任务 id 由插件随机起，建之前先看承载的会话上有没有同名、同内容、同种规则的任务，有就是上次建过的。
//! - 暂停的建好后立即暂停。运行记录与每个任务的通知设置不导入。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use ftai_plugin_schedule::rules::MAX_TITLE_LENGTH;
use ftai_plugin_schedule::service::Failure;
use ftai_session::SessionStore;
use serde_json::{Map, Value, json};

use crate::errors::ImportError;
use crate::import_preferences::RouteOf;
use crate::import_sessions::{imported_session_id, store_log, workspace_of};
use crate::ledger::Ledger;
use crate::legacy::automations::{
    LegacyAutomation, LegacyAutomationTarget, read_legacy_automations,
};
use crate::legacy::js::{self, str_of, trim, utf16_prefix};
use crate::legacy::session_list::read_legacy_projects;
use crate::legacy_files::LegacyFiles;
use crate::runner::{IdMapping, ImportStep, ImportUnit, UnitOutcome};
use crate::schedule_rule::schedule_rule;
use crate::session_log::{HistoryModel, SessionAssets, SessionLogInput, build_session_log};
use crate::session_settings::session_settings;
use crate::session_tools::NATIVE_COMMAND_TOOL;
use crate::targets::{Schedules, Workspaces};
use crate::types::UnitStatus;

/// 导入定时任务用到的宿主服务：schedule 插件，加上建承载会话的会话存储、工作区登记、默认目录与目录通知。
#[derive(Clone)]
pub struct ScheduleTarget {
    pub schedules: Arc<dyn Schedules>,
    pub store: Arc<SessionStore>,
    pub workspaces: Arc<dyn Workspaces>,
    pub default_directory: PathBuf,
    pub catalog_changed: Arc<dyn Fn() + Send + Sync>,
}

pub struct ScheduleStepOptions {
    pub importer: u64,
    /// 台账：挂到已有会话的任务看那个会话导入了没有。
    pub ledger: Arc<Ledger>,
    /// 旧提供方名称与模型对应的路由（[`crate::providers::route_of`]）。
    pub route_of: RouteOf,
}

/// schedule 插件拒绝的输入（[`Failure::Input`] 的错误码）：时区、规则或内容不合法，不导入。
const INPUT_ERRORS: [&str; 7] = [
    "invalid_prompt",
    "invalid_selector",
    "invalid_rule",
    "invalid_time_zone",
    "not_future",
    "time_out_of_range",
    "frequency_too_high",
];

/// 承载会话的 id：由旧任务 id 定，重跑算出同一个。
pub fn carrier_session_id(automation_id: &str) -> String {
    format!("import-automation-{automation_id}")
}

/// schedule 的其他失败不是导入的预期失败（同 0.12 记为 `unexpected`）。
fn unexpected(failure: Failure) -> ImportError {
    ImportError::unexpected(match failure {
        Failure::Input { message, .. } => message,
        Failure::Stopping => "the schedule service is stopping".into(),
        Failure::Internal(error) => format!("{error:#}"),
    })
}

/// 「每次新开会话」的目标。
struct NewChat<'a> {
    project_id: Option<&'a str>,
    provider_name: &'a str,
    model: &'a str,
    reasoning_effort: Option<&'a Value>,
}

/// 建「每次新开会话」任务的承载会话（已经建过就核对、续写），归入目标项目。
async fn carrier_session(
    target: &ScheduleTarget,
    options: &ScheduleStepOptions,
    automation: &LegacyAutomation,
    chat: NewChat<'_>,
    projects: &HashMap<String, Value>,
) -> Result<String, ImportError> {
    let folder = chat
        .project_id
        .and_then(|id| projects.get(id))
        .filter(|project| project.get("remote").is_none())
        .and_then(|project| str_of(project, "folderPath"));
    let workspace = match folder {
        Some(folder) => workspace_of(target.workspaces.as_ref(), folder).await?,
        None => None,
    };
    let default_directory = target.default_directory.to_string_lossy();
    let cwd = match (&workspace, folder) {
        (Some(_), Some(folder)) => folder,
        _ => &default_directory,
    };
    let id = carrier_session_id(&automation.id);
    let route = (options.route_of)(trim(chat.provider_name), trim(chat.model))?;
    // 同新版新建会话：模型用任务的，权限「替我审批」
    let mut session = json!({
        "id": automation.id,
        "createdAt": automation.created_at,
        "selectedModel": chat.model,
        "permissionMode": "autoReview",
    });
    if let Some(effort) = chat.reasoning_effort {
        session["reasoningEffort"] = effort.clone();
    }
    let settings = session_settings(&session, route.as_deref());
    let model = HistoryModel {
        provider: route.unwrap_or_else(|| chat.provider_name.to_owned()),
        model: chat.model.to_owned(),
    };
    let mut origin = Map::new();
    origin.insert("importer".into(), options.importer.into());
    origin.insert("automationId".into(), automation.id.clone().into());
    origin.insert("source".into(), "automation".into());
    let log = build_session_log(&SessionLogInput {
        id: &id,
        created_at: automation.created_at,
        cwd,
        working_directory: None,
        title: &automation.name,
        messages: &[],
        model: &model,
        origin: Value::Object(origin),
        assets: &SessionAssets::default(),
        child: &|_| None,
        subagent: None,
        settings: &settings,
        command_tool: NATIVE_COMMAND_TOOL,
    });
    store_log(&target.store, &log).await?;
    (target.catalog_changed)();
    if let Some(workspace) = workspace {
        target.workspaces.attach_session(&workspace, &id).await?;
    }
    Ok(id)
}

async fn import_automation(
    target: &ScheduleTarget,
    options: &ScheduleStepOptions,
    automation: &LegacyAutomation,
    projects: &HashMap<String, Value>,
) -> Result<UnitOutcome, ImportError> {
    let rule = match schedule_rule(&automation.rrule, &automation.timezone) {
        Ok(rule) => rule,
        Err(reason) => return Ok(UnitOutcome::skipped(reason)),
    };
    // 新版任务名最长 120 字（UTF-16 码元，同 0.12 的 `slice`）
    let title = utf16_prefix(trim(&automation.name), MAX_TITLE_LENGTH);
    let prompt = trim(&automation.prompt);
    if title.is_empty() || prompt.is_empty() {
        return Ok(UnitOutcome::skipped("schedule-invalid"));
    }

    let session_id = match &automation.target {
        // 挂到已有会话的：那个会话导入后的 id
        LegacyAutomationTarget::ExistingChat { session_id } => {
            let unit = options
                .ledger
                .unit("session", session_id)
                .map_err(ImportError::unexpected)?;
            match unit.map(|unit| unit.status) {
                Some(UnitStatus::Done) => imported_session_id(session_id),
                Some(UnitStatus::Failed) => {
                    return Err(ImportError::new(
                        "session-not-imported",
                        "the target session of this automation has not been imported",
                    ));
                }
                // 按规则没导入（远程项目里的等），或旧侧栏里已经没有这个会话
                Some(_) => return Ok(UnitOutcome::skipped("schedule-target-skipped")),
                None => return Ok(UnitOutcome::skipped("schedule-target-missing")),
            }
        }
        LegacyAutomationTarget::NewChat {
            project_id,
            provider_name,
            model,
            reasoning_effort,
        } => {
            let chat = NewChat {
                project_id: project_id.as_deref(),
                provider_name,
                model,
                reasoning_effort: reasoning_effort.as_ref(),
            };
            carrier_session(target, options, automation, chat, projects).await?
        }
    };

    let kind = rule.selector.kind();
    let existing = target
        .schedules
        .tasks()
        .map_err(unexpected)?
        .into_iter()
        .find(|task| {
            task.session_id == session_id
                && task.title == title
                && task.prompt == prompt
                && task.kind == kind
        });
    let (task_id, active) = match existing {
        Some(task) => (task.id, task.active),
        None => {
            let (field, selector) = rule.selector.request_field();
            let mut request = json!({ "title": title, "prompt": prompt });
            request[field] = selector;
            match target.schedules.create(&session_id, &request).await {
                Ok(id) => (id, true),
                Err(Failure::Input { code, .. }) if INPUT_ERRORS.contains(&code) => {
                    return Ok(UnitOutcome::skipped("schedule-invalid"));
                }
                Err(failure) => return Err(unexpected(failure)),
            }
        }
    };
    if automation.paused && active {
        target
            .schedules
            .pause(&session_id, &task_id)
            .await
            .map_err(unexpected)?;
    }
    Ok(UnitOutcome::Done {
        ids: vec![IdMapping {
            kind: "automation".into(),
            old_id: automation.id.clone(),
            new_id: task_id,
        }],
        legacy: None,
        notes: rule.note.into_iter().map(str::to_owned).collect(),
    })
}

pub fn schedule_step(
    legacy: Arc<LegacyFiles>,
    target: ScheduleTarget,
    options: ScheduleStepOptions,
) -> ImportStep {
    let options = Arc::new(options);
    ImportStep::new("schedule", move |_signal, _recorded| {
        let (legacy, target, options) = (legacy.clone(), target.clone(), options.clone());
        async move {
            let (automations, projects) = tokio::try_join!(
                read_legacy_automations(&legacy),
                read_legacy_projects(&legacy)
            )?;
            let projects: Arc<HashMap<String, Value>> = Arc::new(
                projects
                    .into_iter()
                    .map(|project| (js::to_js_string(project.get("id")), project))
                    .collect(),
            );
            Ok(automations
                .into_iter()
                .map(|automation| {
                    let label = trim(&automation.name).to_owned();
                    let (target, options, projects) =
                        (target.clone(), options.clone(), projects.clone());
                    let unit = ImportUnit::new(automation.id.clone(), move |_| async move {
                        import_automation(&target, &options, &automation, &projects).await
                    });
                    if label.is_empty() {
                        unit
                    } else {
                        unit.with_label(label)
                    }
                })
                .collect())
        }
    })
}
