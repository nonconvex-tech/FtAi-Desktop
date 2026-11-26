//! 由 0.12 的 `packages/plugins/schedule/tests/malformed-unit.test.ts` 翻译：整个存储文件的形状坏了时，任务域要打不开，
//! 不能当作空域打开（否则第一次写入会把这份文件连同看不到的任务一起覆盖掉）。
//!
//! 与 0.12 的写法差别：0.12 经 DomainFacility 打开，断言错误码是 `malformed-medium`；Rust 的 `Store::open` 返回
//! anyhow 错误、没有错误码，改为断言打开失败且原因指向 `tables`。全部用例都翻了。

use ftai_plugin_schedule::rules;
use ftai_plugin_schedule::store::Store;
use serde_json::json;

#[test]
fn refuses_an_array_shaped_tables_map_instead_of_opening_an_empty_task_catalog() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("schedule.json");
    let record = rules::create_at(
        "kept",
        "Keep me",
        &json!("2099-01-01T00:00:00.000Z"),
        0,
        "Keep me",
    )
    .unwrap();
    let task = json!({ "sessionId": "session-1", "record": record, "status": "active" });
    // 数组在 JS 里也是 `typeof 'object'`：当作空域读的话，第一次写入会重写这份文件，丢掉读不到的任务
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "unit": { "name": "schedule", "version": 1 },
            "global": null,
            "tables": [{ "tasks": { "kept": task } }],
        }))
        .unwrap()
    );
    std::fs::write(&path, &text).unwrap();

    let error = match Store::open(root.path()) {
        Ok(_) => panic!("a malformed unit must not open"),
        Err(error) => format!("{error:#}"),
    };
    assert!(error.contains("tables"), "{error}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
}
