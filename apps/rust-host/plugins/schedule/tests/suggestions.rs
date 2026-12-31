//! 个性化推荐：对回答的取舍（调用模型的部分靠走查）。
use ftai_plugin_schedule::suggestions::parse;
use serde_json::{Value, json};

fn item(change: Value) -> Value {
    let mut item = json!({
        "title": "新闻早报", "description": "汇总新闻", "content": "搜索并汇总今天的新闻",
        "schedule": { "repeat": "daily", "time": "09:00" }, "basis": ["看看今天的新闻"],
    });
    for (key, value) in change.as_object().unwrap() {
        item[key] = value.clone();
    }
    item
}

#[test]
fn drops_unusable_items_and_keeps_at_most_three() {
    let kept = |items: Vec<Value>| {
        let answer = format!("```json\n{}\n```", json!(items));
        parse(&answer, &["demo"]).unwrap()
    };
    for bad in [
        json!({ "title": " " }),
        json!({ "content": "" }),
        json!({ "content": null }),
        json!({ "schedule": { "repeat": "daily", "time": "9:00" } }),
        json!({ "schedule": { "repeat": "daily", "time": "24:00" } }),
        json!({ "schedule": { "repeat": "daily", "time": "09:10" } }),
        json!({ "schedule": { "repeat": "hourly", "time": "09:00" } }),
        json!({ "schedule": { "repeat": "weekly", "time": "09:00" } }),
        json!({ "schedule": { "repeat": "weekly", "time": "09:00", "weekdays": [0] } }),
    ] {
        assert_eq!(
            kept(vec![item(bad.clone()), item(json!({}))]).len(),
            1,
            "{bad}"
        );
    }
    assert_eq!(kept(vec![item(json!({})); 4]).len(), 3);
    let weekly = kept(vec![item(json!({
        "schedule": { "repeat": "weekly", "time": "16:00", "weekdays": [5, 1, 5] },
    }))]);
    assert_eq!(weekly[0].schedule.weekdays, Some(vec![1, 5]));
    // 每天的不带星期
    let daily = kept(vec![item(json!({
        "schedule": { "repeat": "daily", "time": "16:00", "weekdays": [1] },
    }))]);
    assert_eq!(daily[0].schedule.weekdays, None);
    // 对话里没出现过的项目名不要
    let projects = kept(vec![
        item(json!({ "project": "demo" })),
        item(json!({ "project": "made-up" })),
        item(json!({ "project": null })),
    ]);
    assert_eq!(
        projects
            .iter()
            .map(|item| item.project.as_deref())
            .collect::<Vec<_>>(),
        [Some("demo"), None, None]
    );
    assert!(parse("[]", &[]).unwrap().is_empty());
    assert!(parse("no idea", &[]).is_err());
}
