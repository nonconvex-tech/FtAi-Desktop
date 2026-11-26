//! 导入汇总的埋点，由 0.12 的 `telemetry.test.ts` 翻译：汇总只含计数、原因码与错误码。第一轮存下、登录后补报一次见
//! `service.rs`。

use ftai_plugin_importer::telemetry::summarize_round;
use ftai_plugin_importer::types::ImportReport;
use serde_json::{Value, json};

#[test]
fn the_summary_has_only_counts_reasons_and_error_codes() {
    // 跳过按原因、失败按错误码计数，整类读不了记错误码
    let report: ImportReport = serde_json::from_value(json!({
        "status": {
            "state": "finished",
            "steps": [
                { "kind": "credential", "total": 2, "done": 1, "imported": 1, "skipped": 1, "failed": 0 },
                { "kind": "session", "total": 4, "done": 1, "imported": 1, "skipped": 2, "failed": 1 },
                { "kind": "schedule", "total": 0, "done": 0, "imported": 0, "skipped": 0, "failed": 0, "error": { "code": "legacy-malformed", "message": "bad json" } },
            ],
        },
        "items": [
            { "kind": "credential", "key": "login-token", "status": "skipped", "reason": "legacy-token-missing" },
            { "kind": "session", "key": "thread-a", "label": "私密标题", "status": "skipped", "reason": "remote-project" },
            { "kind": "session", "key": "thread-b", "status": "skipped", "reason": "remote-project" },
            { "kind": "session", "key": "thread-c", "status": "failed", "error": { "code": "session-conflict", "message": "/Users/someone/project" } },
            { "kind": "session", "key": "thread-d", "status": "done", "notes": ["remote-control-origin"] },
        ],
        "legacy": {},
    }))
    .unwrap();
    let summary = Value::Object(summarize_round(&report, 2, 1500));
    assert_eq!(
        summary,
        json!({
            "importer": 2,
            "duration_ms": 1500,
            "credential.total": 2, "credential.done": 1, "credential.imported": 1, "credential.skipped": 1, "credential.failed": 0,
            "session.total": 4, "session.done": 1, "session.imported": 1, "session.skipped": 2, "session.failed": 1,
            "schedule.total": 0, "schedule.done": 0, "schedule.imported": 0, "schedule.skipped": 0, "schedule.failed": 0,
            "schedule.unreadable": "legacy-malformed",
            "skipped.credential.legacy-token-missing": 1,
            "skipped.session.remote-project": 2,
            "failed.session.session-conflict": 1,
        })
    );
    // 旧数据的键、名字与失败详情都不出现
    let text = summary.to_string();
    for private in ["thread-", "私密", "someone"] {
        assert!(!text.contains(private), "{private}");
    }
}
