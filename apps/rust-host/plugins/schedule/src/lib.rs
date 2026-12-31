//! 已安排的任务，照 0.12 的 `@ftai/plugin-schedule`（派生自 `schedule` 与 `tool-schedule`）：宿主级的定时任务，
//! 到点把提醒投递进任务所属的会话（[`service`]、`runtime`），以及模型的四个定时工具（[`tools`]）。
//!
//! - 任务存在 `$FTAI_HOST_HOME/storages/schedule.json`（[`store`]），与 0.12 同一个文件；规则与给模型的文本见 [`rules`]。
//! - 宿主协议命名空间 `ftaiSchedule`（同 0.12 的 remote）：`list`、`catalog`、`history`、`create`、`update`、`delete`、
//!   `pause`、`resume`、`trigger`、`transfer`，参数与结果是 [`types`] 里的类型（同 0.12 的请求对象与结果）；0.12 的
//!   `schedule/changed` 事件改成流 `ftaiSchedule.changes`（先推一次，之后每次改动推一次 null）。
//! - 归档：会话有还没结束的任务（进行中与暂停的）时报 `schedule` 工作；归档后删掉这些任务。

mod api;
pub mod approval;
pub mod rules;
pub mod runtime;
pub mod service;
pub mod store;
pub mod suggestions;
pub mod time;
pub mod tools;
pub mod types;
pub mod update;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::engine::Engine;
use ftai_agent::registry::{TOOLS, ToolGroup};
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    Caller, ScheduleChanged, SessionActivity, SessionActivityItem, SessionActivityRequest,
    SessionEventNotice, SessionEventPoint, WORKSPACE_REGISTRY_API, WorkspaceSessionActivity,
    WorkspaceSessionStop,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_remote::{REMOTE, RemoteError};
use serde::Deserialize;
use serde_json::Value;

use crate::service::{Clock, EngineSessions, Failure, Schedule, SystemClock};
use crate::store::{Retention, Store};
use crate::suggestions::ScheduleSuggestRequest;
use crate::types::{
    ScheduleCreateTaskRequest, ScheduleDeliveryHistoryRequest, ScheduleListRequest,
    ScheduleTaskRequest, ScheduleTransferRequest, ScheduleUpdateRequest,
};

/// 已安排的任务（导入器等写任务的一方经它）。
pub const SCHEDULE: ServiceKey<Schedule> = ServiceKey::new("schedule");

/// 发送记录默认保留 30 天、200 条（同 0.12）。
/// 定时任务工具在索引表里的组与用途。
const GROUP: &str = "schedule";
// 用户常只说任务名，不提「定时」：不写明的话，模型会把「停一停写周报」当成写周报，去翻文件
const PURPOSE: &str = "Create reminders and scheduled tasks, or see, change, pause, resume, or delete those of any chat. Their titles read like chores, so when the user asks to change, stop, resume, or delete a chore this chat does not mention (\"hold off on the standup notes\"), list them before looking in files";
const DEFAULT_DELIVERY_HISTORY_DAYS: i64 = 30;
const DEFAULT_DELIVERY_HISTORY_RECORDS: i64 = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：任务存储与会话头。
    home: PathBuf,
    /// 发送记录保留的天数（1 到 3650）。
    #[serde(default)]
    delivery_history_days: Option<i64>,
    /// 发送记录保留的条数（1 到 10000）。
    #[serde(default)]
    delivery_history_records: Option<i64>,
}

fn retention(config: &Config) -> anyhow::Result<Retention> {
    let days = config
        .delivery_history_days
        .unwrap_or(DEFAULT_DELIVERY_HISTORY_DAYS);
    let records = config
        .delivery_history_records
        .unwrap_or(DEFAULT_DELIVERY_HISTORY_RECORDS);
    anyhow::ensure!(
        (1..=3650).contains(&days),
        "deliveryHistoryDays must be 1 to 3650"
    );
    anyhow::ensure!(
        (1..=10_000).contains(&records),
        "deliveryHistoryRecords must be 1 to 10000"
    );
    Ok(Retention {
        days,
        records: records as usize,
    })
}

fn remote_error(failure: Failure) -> RemoteError {
    match failure {
        Failure::Input { code, message } => {
            RemoteError::new(format!("ftai-schedule/{code}"), message)
        }
        Failure::Stopping => {
            RemoteError::new("ftai-schedule/stopping", "the schedule service is stopping")
        }
        Failure::Internal(error) => RemoteError::internal(format!("{error:#}")),
    }
}

/// 宿主协议的方法：参数与结果是 [`types`] 里的类型（同 0.12 的请求对象与结果）。
fn register_remote(ctx: &Context, schedule: &Arc<Schedule>) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    // 方法只持有服务的弱引用：插件停用之后还在路上的调用报 stopping
    macro_rules! method {
        ($name:literal, |$schedule:ident, $params:ident: $params_type:ty| $body:expr) => {{
            let weak = Arc::downgrade(schedule);
            remote.call(ctx, $name, move |$params: $params_type| {
                let weak = weak.clone();
                async move {
                    let $schedule = weak
                        .upgrade()
                        .ok_or_else(|| remote_error(Failure::Stopping))?;
                    $body.map_err(remote_error)
                }
            })?;
        }};
    }
    method!(
        "ftaiSchedule.list",
        |schedule, params: ScheduleListRequest| schedule.list(&params.session_id)
    );
    method!("ftaiSchedule.catalog", |schedule, _params: ()| schedule
        .catalog());
    method!(
        "ftaiSchedule.history",
        |schedule, params: ScheduleDeliveryHistoryRequest| {
            // 条数按 JSON 的数交给校验（不是 1 到 100 的安全整数时报 invalid_rule）
            schedule.history(
                &params.session_id,
                &params.id,
                &Value::from(params.limit),
                params.before.as_deref(),
            )
        }
    );
    method!(
        "ftaiSchedule.delete",
        |schedule, params: ScheduleTaskRequest| {
            schedule.delete(&params.session_id, &params.id).await
        }
    );
    method!(
        "ftaiSchedule.update",
        |schedule, params: ScheduleUpdateRequest| schedule.update_task(&params).await
    );
    method!(
        "ftaiSchedule.create",
        |schedule, params: ScheduleCreateTaskRequest| schedule.create_task(&params).await
    );
    method!(
        "ftaiSchedule.pause",
        |schedule, params: ScheduleTaskRequest| {
            schedule.pause(&params.session_id, &params.id).await
        }
    );
    method!(
        "ftaiSchedule.resume",
        |schedule, params: ScheduleTaskRequest| {
            schedule.resume(&params.session_id, &params.id).await
        }
    );
    method!(
        "ftaiSchedule.trigger",
        |schedule, params: ScheduleTaskRequest| {
            schedule.trigger(&params.session_id, &params.id).await
        }
    );
    method!(
        "ftaiSchedule.transfer",
        |schedule, params: ScheduleTransferRequest| {
            schedule
                .transfer(&params.from_session_id, &params.to_session_id)
                .await
        }
    );
    let weak = Arc::downgrade(schedule);
    // 推送只说「变了」（null），订阅方自己重新读目录
    remote.stream(ctx, "ftaiSchedule.changes", move |(): ()| {
        let changes = weak.upgrade().map(|schedule| schedule.watch());
        futures::stream::unfold(changes, |changes| async move {
            let mut changes = changes?;
            changes.recv().await?;
            Some((Ok::<(), RemoteError>(()), Some(changes)))
        })
    })?;
    Ok(())
}

/// 个性化推荐（[`suggestions`]）：补上可用的能力与已有任务，去掉定时运行的对话。
fn register_suggestions(
    ctx: &Context,
    schedule: &Arc<Schedule>,
    engine: &Arc<Engine>,
) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    let (scope, weak, generator) = (ctx.clone(), Arc::downgrade(schedule), engine.generator());
    remote.call(
        ctx,
        "ftaiSchedule.suggest",
        move |mut request: ScheduleSuggestRequest| {
            let (scope, weak, generator) = (scope.clone(), weak.clone(), generator.clone());
            async move {
                let internal = |error: anyhow::Error| RemoteError::internal(format!("{error:#}"));
                let tasks = weak
                    .upgrade()
                    .ok_or_else(|| remote_error(Failure::Stopping))?
                    .store
                    .tasks()
                    .map_err(internal)?;
                request
                    .chats
                    .retain(|chat| !tasks.iter().any(|task| task.ran_in(&chat.session_id)));
                // 去掉定时运行的之后再截，免得它们占满名额
                request.chats.truncate(suggestions::MAX_CHATS);
                let mut tools: Vec<String> = scope
                    .get(TOOLS)
                    .map(|registry| registry.deferred_index("").1)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|(name, group)| name != GROUP && !group.purpose.is_empty())
                    .map(|(_, group)| group.purpose)
                    .collect();
                tools.sort();
                let titles = tasks.iter().map(|task| task.record.title.clone()).collect();
                suggestions::generate(&generator, &request, tools, titles)
                    .await
                    .map_err(internal)
            }
        },
    )?;
    Ok(())
}

/// 归档前报还没结束的任务，归档后删掉它们（只在这个宿主写任务时删）。
fn register_archive(ctx: &Context, schedule: &Arc<Schedule>) {
    let weak = Arc::downgrade(schedule);
    ctx.on_waterfall::<WorkspaceSessionActivity, _, _>(
        move |request: SessionActivityRequest, next| {
            let weak = weak.clone();
            async move {
                let session_id = &request.session_id;
                let unfinished = match weak
                    .upgrade()
                    .map(|schedule| schedule.unfinished(session_id))
                {
                    Some(Ok(records)) => records,
                    Some(Err(failure)) => {
                        tracing::warn!(
                            "schedule: could not read the tasks of {session_id}: {failure:?}"
                        );
                        Vec::new()
                    }
                    None => Vec::new(),
                };
                let mut activity = next.run(request).await;
                if !unfinished.is_empty() {
                    let items = unfinished
                        .iter()
                        .map(|record| SessionActivityItem {
                            id: record.id.clone(),
                            label: Some(record.title.clone()),
                        })
                        .collect();
                    activity.insert(
                        0,
                        SessionActivity {
                            kind: "schedule".into(),
                            items: Some(items),
                        },
                    );
                }
                activity
            }
        },
    );
    let weak = Arc::downgrade(schedule);
    ctx.on::<WorkspaceSessionStop, _, _>(move |request: SessionActivityRequest| {
        let weak = weak.clone();
        async move {
            let session_id = request.session_id;
            if let Some(schedule) = weak.upgrade()
                && let Err(failure) = schedule.stop_session_tasks(&session_id).await
            {
                tracing::warn!("schedule: could not stop the tasks of {session_id}: {failure:?}");
            }
            Ok(())
        }
    });
}

fn register_run_archive(ctx: &Context, schedule: &Arc<Schedule>) {
    let scope = ctx.clone();
    let weak = Arc::downgrade(schedule);
    ctx.on::<SessionEventPoint, _, _>(move |notice: SessionEventNotice| {
        // 先查内存里的运行会话登记：不是运行会话的（绝大多数）直接返回，不读事件、不另起任务。
        if notice.event["type"] == "turn/end"
            && notice.event["data"]["reason"]["kind"] == "completed"
            && weak
                .upgrade()
                .is_some_and(|schedule| schedule.store.is_archivable_run(&notice.session_id))
        {
            let scope = scope.clone();
            let weak = weak.clone();
            // 等待投递回执和驱动退出不能占着会话事件分发任务。
            scope.clone().spawn(async move {
                if let Err(error) = archive_run(&scope, weak, notice).await {
                    tracing::warn!("schedule: could not archive a run: {error:#}");
                }
            });
        }
        async {}
    });
}

/// 界面新建时没起名的任务跟随会话标题：模型起的标题改任务名，用户改会话名就不再跟；回退标题不管。
/// 会话改选模型或 Orchestrator 时顺带唤醒调度器，让此前因模型不可用被跳过的一次性任务及时重新评估。
fn register_session_watchers(ctx: &Context, schedule: &Arc<Schedule>) {
    let scope = ctx.clone();
    let weak = Arc::downgrade(schedule);
    ctx.on::<SessionEventPoint, _, _>(move |notice: SessionEventNotice| {
        let kind = notice.event["type"].as_str().unwrap_or_default();
        if matches!(kind, "model/selection" | "orchestrator/selection") {
            if let Some(schedule) = weak.upgrade() {
                schedule.wake.notify_one();
            }
        } else {
            let data = &notice.event["data"];
            let source = data["source"]["kind"].as_str().unwrap_or_default();
            let title = (kind == "session/title" && source != "fallback")
                .then(|| {
                    data["title"]
                        .as_str()
                        .map(|title| (title.to_owned(), source == "provider"))
                })
                .flatten();
            if let (Some((title, by_model)), Some(schedule)) = (title, weak.upgrade()) {
                let session_id = notice.session_id.clone();
                // 改任务要排进任务队列，不占着会话事件分发
                scope.spawn(async move {
                    if let Err(error) = schedule
                        .follow_chat_title(&session_id, &title, by_model)
                        .await
                    {
                        tracing::warn!("schedule: could not follow a chat title: {error:?}");
                    }
                });
            }
        }
        async {}
    });
}

async fn archive_run(
    ctx: &Context,
    schedule: std::sync::Weak<Schedule>,
    notice: SessionEventNotice,
) -> anyhow::Result<()> {
    let Some(session) = ctx
        .get(ENGINE)
        .and_then(|engine| engine.live(&notice.session_id))
    else {
        return Ok(());
    };
    let Some(schedule) = schedule.upgrade() else {
        return Ok(());
    };
    // 轮次结束事件总带 seq；万一没有就界定不出定时那一轮，按不归档处理（只会少归档，不会误归档）。
    let Some(seq) = notice.event["seq"].as_u64() else {
        return Ok(());
    };
    let events = session.events_in(None, Some(seq));
    // 运行会话没有继承记录；只接受首轮中的定时投递，不把后来接着聊成功算成任务成功。
    let mut turns = events.iter().filter(|event| event["type"] == "turn/start");
    let Some(start) = turns.next() else {
        return Ok(());
    };
    if start["data"]["turn"] != notice.event["data"]["turn"] {
        return Ok(());
    }
    let Some(message_id) = events.iter().find_map(|event| {
        (event["type"] == "user/message" && event["data"]["source"]["kind"] == "schedule")
            .then(|| event["data"]["id"].as_str())
            .flatten()
    }) else {
        return Ok(());
    };
    // 用户在接着用这条聊天就不归档（归档后只读，会打断用户）：亲手发的消息（插话并进定时那一轮，在 seq 之前；排队的
    // 另起一轮，等空闲后出现在 seq 之后，只取这段尾部），或在这里开了 Goal（`goal/change`；Goal 停在暂停、到达轮数
    // 上限时会话空闲，归档了就不能继续）。归档之后不会再有，归档的会话不能发送。
    let typed = |events: &[Value]| {
        events.iter().any(|event| {
            (event["type"] == "user/message" && event["data"]["source"]["kind"] == "user")
                || event["type"] == "goal/change"
        })
    };
    if typed(&events) {
        return Ok(());
    }
    session.when_idle().await;
    let eligible = {
        let _queued = schedule
            .serialize()
            .await
            .map_err(|error| anyhow::anyhow!("{error:?}"))?;
        // 排进队列之后再看尾部，尽量贴近归档那一刻；再之后才发的消息会让会话在跑，由工作区登记的活动检查拒绝普通归档。
        if typed(&session.events_in(Some(seq + 1), None)) {
            return Ok(());
        }
        schedule.store.tasks()?.iter().any(|task| {
            task.record.run.archive_successful_runs && task.has_run(&notice.session_id, message_id)
        })
    };
    if eligible && let Some(workspace) = ctx.get(WORKSPACE_REGISTRY_API) {
        // 使用正常归档路径，不中断用户已开始的其他工作。
        workspace
            .archive_session(&Caller::host(), notice.session_id, false)
            .await?;
    }
    Ok(())
}

/// 用系统时钟的插件。
pub fn plugin() -> PluginSpec {
    plugin_with_clock(Arc::new(SystemClock))
}

/// 换一个时钟（测试拨动墙钟用）。
pub fn plugin_with_clock(clock: Arc<dyn Clock>) -> PluginSpec {
    PluginSpec::new("schedule", move |ctx: Context, config: Config| {
        let clock = clock.clone();
        async move {
            let retention = retention(&config)?;
            let engine = ctx
                .get(ENGINE)
                .ok_or_else(|| anyhow::anyhow!("agent engine is not provided"))?;
            let registry = ctx
                .get(TOOLS)
                .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
            let store = Store::open(&ftai_storage::storages_dir(&config.home))?;
            let sessions = EngineSessions {
                engine: Arc::downgrade(&engine),
                store: ftai_session::SessionStore::new(&config.home),
            };
            let schedule = Arc::new(Schedule::new(store, retention, clock, Arc::new(sessions)));
            ctx.provide(SCHEDULE, schedule.clone())?;
            // 用户说要提醒、要安排时才用得上：按需加载，首步不带它们的定义，索引表里占一行
            for tool in tools::schedule_tools(Arc::downgrade(&schedule)) {
                registry.register_deferred(&ctx, None, GROUP, tool)?;
            }
            registry.tool_group(
                &ctx,
                GROUP,
                ToolGroup {
                    purpose: PURPOSE.into(),
                    instructions: String::new(),
                },
            );
            approval::register(&ctx, &schedule, &engine);
            register_remote(&ctx, &schedule)?;
            register_suggestions(&ctx, &schedule, &engine)?;
            register_archive(&ctx, &schedule);
            register_run_archive(&ctx, &schedule);
            register_session_watchers(&ctx, &schedule);
            api::provide(&ctx, &schedule)?;
            // 模型路由变动（切账号/主体、改自定义模型）时唤醒调度器，让此前因模型不可用被跳过的一次性任务及时恢复调度
            let mut route_changes = engine.watch_routes();
            let route_wake = Arc::downgrade(&schedule);
            ctx.spawn(async move {
                while route_changes.recv().await.is_some() {
                    while route_changes.try_recv().is_ok() {}
                    let Some(schedule) = route_wake.upgrade() else {
                        break;
                    };
                    schedule.wake.notify_one();
                }
            });
            // 改动的通知（0.12 的 `schedule/changed`）：订阅时的第一次推送不算改动；一批变化只通知一次，载荷是空的，监听者都是重新读
            let mut changes = schedule.watch();
            let notifying = ctx.clone();
            ctx.spawn(async move {
                changes.recv().await;
                while changes.recv().await.is_some() {
                    while changes.try_recv().is_ok() {}
                    notifying.emit::<ScheduleChanged>(()).await;
                }
            });
            // 只在宿主有客户端连着时投递（runtime::run）
            ctx.spawn(runtime::run(
                Arc::downgrade(&schedule),
                ftai_ext::presence::subscribe(&ctx),
            ));
            let stopping = Arc::downgrade(&schedule);
            ctx.effect(move || {
                if let Some(schedule) = stopping.upgrade() {
                    schedule.stop();
                }
            });
            Ok(())
        }
    })
    .inject(&[TOOLS.name(), ENGINE.name(), REMOTE.name()])
}
