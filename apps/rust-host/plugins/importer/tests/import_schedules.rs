//! 定时任务，由 0.12 的 `import-schedules.test.ts` 翻译：挂到导入的会话或新建的承载会话上，暂停的照旧暂停，进行中的 goal 写进
//! 会话，重跑不重复。会话存储用真的，schedule 与工作区登记用内存实现（规则的校验由 schedule 插件的单测覆盖）。

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use common::targets::{FakeHost, Round, run_round};
use ftai_plugin_importer::import_projects::project_step;
use ftai_plugin_importer::import_schedules::{
    ScheduleStepOptions, ScheduleTarget, carrier_session_id, schedule_step,
};
use ftai_plugin_importer::import_sessions::{SessionStepOptions, SessionTarget, session_step};
use ftai_plugin_importer::ledger::Ledger;
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::providers::route_of;
use ftai_plugin_importer::runner::ImportStep;
use ftai_plugin_importer::session_log::ORIGIN_RECORD;
use ftai_plugin_importer::types::UnitStatus;
use serde_json::{Value, json};

/// 一个本地项目、两个会话（一个在远程项目里）、goal 库，以及各种目标与规则的定时任务。
fn legacy_home(root: &Path) -> (PathBuf, PathBuf) {
    let ftai_home = root.join(".ftai");
    let folder = root.join("project");
    std::fs::create_dir_all(ftai_home.join("desktop/session-messages")).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let write = |name: &str, value: Value| {
        std::fs::write(ftai_home.join(name), value.to_string()).unwrap();
    };
    write(
        "desktop/projects.json",
        json!([
            { "id": "p1", "name": "项目", "folderPath": folder, "updatedAt": 1 },
            { "id": "p-remote", "name": "远程", "remote": { "hostId": "h" }, "updatedAt": 2 },
        ]),
    );
    write(
        "desktop/sessions.json",
        json!([
            { "id": "s-a", "title": "A", "createdAt": 100, "updatedAt": 200, "projectId": null, "threadId": "T-A" },
            { "id": "s-remote", "title": "R", "createdAt": 100, "updatedAt": 100, "projectId": "p-remote" },
        ]),
    );
    write(
        "desktop/session-messages/s-a.json",
        json!([{ "id": "u", "sessionId": "s-a", "role": "user", "content": "问", "createdAt": 110, "status": "done" }]),
    );
    let automation = |id: &str, target: Value, rrule: &str, fields: Value| {
        let mut automation = json!({
            "id": id, "name": format!("任务 {id}"), "prompt": format!(" 汇总 {id} "), "target": target, "rrule": rrule,
            "timezone": "Asia/Shanghai", "nextRunAt": 0, "status": "enabled", "notificationPolicy": "all_runs",
            "createdAt": 50, "updatedAt": 50,
        });
        for (key, value) in fields.as_object().unwrap() {
            automation[key] = value.clone();
        }
        automation
    };
    let daily = "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0";
    write(
        "desktop/automations.json",
        json!({
            "version": 2,
            "automations": [
                automation("a1", json!({ "kind": "existing_chat", "sessionId": "s-a", "threadId": "T-A" }), daily, json!({})),
                automation(
                    "a2",
                    json!({ "kind": "new_chat", "projectId": "p1", "providerName": "FTAI", "model": "deepseek/v4", "reasoningEffort": "high" }),
                    "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
                    json!({ "status": "paused" }),
                ),
                automation("a3", json!({ "kind": "existing_chat", "sessionId": "s-remote", "threadId": "T-R" }), daily, json!({})),
                automation("a4", json!({ "kind": "existing_chat", "sessionId": "s-gone", "threadId": "T-G" }), daily, json!({})),
                automation(
                    "a5",
                    json!({ "kind": "existing_chat", "sessionId": "s-a", "threadId": "T-A" }),
                    "FREQ=MONTHLY;BYMONTHDAY=31,-1;BYSETPOS=1;BYHOUR=9;BYMINUTE=0;BYSECOND=0",
                    json!({}),
                ),
            ],
            "runsByAutomationId": {},
        }),
    );
    let db = rusqlite::Connection::open(ftai_home.join("goals_1.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, goal_id TEXT, objective TEXT, status TEXT, token_budget INTEGER,
           tokens_used INTEGER, time_used_seconds INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
         INSERT INTO thread_goals VALUES ('t-a', 'g-1', ' 把报告写完 ', 'active', NULL, 10, 5, 120, 150), ('t-x', 'g-2', '暂停的', 'paused', NULL, 0, 0, 1, 1);",
    )
    .unwrap();
    (ftai_home, folder)
}

fn steps(host: &FakeHost, ftai_home: &Path, ledger: &Arc<Ledger>) -> Vec<ImportStep> {
    let legacy = Arc::new(LegacyFiles::new(ftai_home, None));
    let routes = ledger.clone();
    let route_of: ftai_plugin_importer::import_preferences::RouteOf =
        Arc::new(move |name, model| route_of(&routes, name, model));
    let targets = host.targets();
    vec![
        project_step(legacy.clone(), host.workspaces.clone()),
        session_step(
            legacy.clone(),
            SessionTarget {
                store: host.sessions.clone(),
                workspaces: host.workspaces.clone(),
                attachments: host.attachments.clone(),
                changes: host.changes.clone(),
                default_directory: host.default_directory.clone(),
                catalog_changed: targets.catalog_changed.clone(),
            },
            SessionStepOptions {
                importer: 1,
                route_of: route_of.clone(),
            },
        ),
        schedule_step(
            legacy,
            ScheduleTarget {
                schedules: host.schedules.clone(),
                store: host.sessions.clone(),
                workspaces: host.workspaces.clone(),
                default_directory: host.default_directory.clone(),
                catalog_changed: targets.catalog_changed,
            },
            ScheduleStepOptions {
                importer: 1,
                ledger: ledger.clone(),
                route_of,
            },
        ),
    ]
}

async fn run(host: &FakeHost, ftai_home: &Path) -> (Round, Vec<Option<String>>) {
    let ledger = Arc::new(Ledger::open(&host.home().join("storages")).unwrap());
    let round = run_round(&steps(host, ftai_home, &ledger), &ledger).await;
    let reasons = ["a3", "a4", "a5"]
        .iter()
        .map(|key| {
            ledger
                .unit("schedule", key)
                .unwrap()
                .and_then(|unit| unit.reason)
        })
        .collect();
    (round, reasons)
}

/// 会话里某种事件的数据。
fn data(host: &FakeHost, id: &str, kind: &str) -> Vec<Value> {
    host.sessions
        .read(id)
        .unwrap()
        .unwrap()
        .events
        .into_iter()
        .filter(|event| event.kind == kind)
        .map(|event| event.data)
        .collect()
}

#[tokio::test]
async fn automations_attach_to_imported_or_carrier_sessions_once() {
    let host = FakeHost::default();
    let (ftai_home, _) = legacy_home(host.dir.path());
    let (round, reasons) = run(&host, &ftai_home).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(
        reasons,
        [
            Some("schedule-target-skipped".to_owned()),
            Some("schedule-target-missing".to_owned()),
            Some("schedule-rule-unsupported".to_owned()),
        ]
    );
    let mapped = round
        .results
        .iter()
        .find(|(kind, key, _, _)| kind == "schedule" && key == "a1")
        .unwrap();
    assert_eq!(mapped.3.status, UnitStatus::Done);

    let carrier = carrier_session_id("a2");
    let task = |session: &str, kind: &str, id: &str, active: bool| {
        (
            session.to_owned(),
            kind.to_owned(),
            format!("任务 {id}"),
            format!("汇总 {id}"),
            active,
        )
    };
    assert_eq!(
        host.schedules.summary(),
        [
            task("import-s-a", "daily", "a1", true),
            task(&carrier, "weekly", "a2", false),
        ]
    );
    // 规则照换算写进建任务的请求
    assert_eq!(
        host.schedules.tasks.lock().unwrap()[1].1,
        json!({ "title": "任务 a2", "prompt": "汇总 a2", "weekly": { "time": "09:00:00", "time_zone": "Asia/Shanghai", "weekdays": [1] } })
    );

    // 承载会话：以任务名命名，用任务的模型，权限替我审批，归入目标项目
    assert_eq!(
        data(&host, &carrier, "session/title")[0]["title"],
        "任务 a2"
    );
    assert_eq!(
        data(&host, &carrier, "model/selection"),
        [json!({ "provider": "ftai", "model": "deepseek/v4", "reasoningEffort": "high" })]
    );
    assert_eq!(
        data(&host, &carrier, "permission/preset"),
        [json!({ "preset": "guardian" })]
    );
    assert_eq!(
        data(&host, &carrier, ORIGIN_RECORD),
        [json!({ "importer": 1, "automationId": "a2", "source": "automation" })]
    );
    assert_eq!(
        host.workspaces.list(),
        [("项目".to_owned(), vec![carrier.clone()])]
    );

    // 只有进行中的 goal，目标去掉首尾空白，轮次从零起
    assert_eq!(
        data(&host, "import-s-a", "goal/change"),
        [json!({
            "kind": "goal/change", "version": 1, "operation": "create",
            "goal": { "id": "g-1", "revision": 1, "objective": "把报告写完", "phase": "active", "maxGoalRounds": 256 },
            "roundsStarted": 0, "createdAt": 120, "updatedAt": 150,
        })]
    );

    let (again, _) = run(&host, &ftai_home).await;
    assert_eq!(again.failures, Vec::<String>::new());
    assert_eq!(host.schedules.tasks.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn rules_the_schedule_plugin_refuses_are_skipped() {
    // schedule 插件拒绝的输入（时区不认得等）不导入，其余照常
    let host = FakeHost::default();
    let (ftai_home, _) = legacy_home(host.dir.path());
    *host.schedules.reject.lock().unwrap() = Some("invalid_time_zone");
    let (round, _) = run(&host, &ftai_home).await;
    assert_eq!(round.failures, Vec::<String>::new());
    let outcome = |key: &str| {
        round
            .results
            .iter()
            .find(|(kind, unit, _, _)| kind == "schedule" && unit == key)
            .map(|(_, _, _, record)| (record.status, record.reason.clone()))
            .unwrap()
    };
    for key in ["a1", "a2"] {
        assert_eq!(
            outcome(key),
            (UnitStatus::Skipped, Some("schedule-invalid".to_owned()))
        );
    }
    assert!(host.schedules.tasks.lock().unwrap().is_empty());
}
