//! 中断的收敛（同 0.12 导入器的 `interruption.ts`，即旧界面 `src/lib/chat-interruption.ts`）：旧版退出时可能有回复还在生成，缓存里
//! 留着 streaming、进行中的工具与思考；打开会话时一律收敛成「已中断」。消息是旧界面的 JSON 对象。

use serde_json::{Value, json};

use super::js::{number, number_of, str_of, truthy};

/// 正的有限时间戳。
fn finite_timestamp(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
}

fn array<'a>(message: &'a Value, key: &str) -> &'a [Value] {
    message
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn in_progress(item: &Value) -> bool {
    str_of(item, "status") == Some("inProgress")
}

fn has_open_details(message: &Value) -> bool {
    array(message, "steps")
        .iter()
        .any(|step| matches!(str_of(step, "status"), Some("pending" | "running")))
        || array(message, "blocks")
            .iter()
            .any(|block| match str_of(block, "type") {
                Some("reasoning") => !truthy(block.get("endedAt")),
                Some("tool") => block.get("item").is_some_and(in_progress),
                Some("autoReview") => block
                    .get("review")
                    .is_some_and(|review| str_of(review, "status") == Some("inProgress")),
                _ => false,
            })
        || array(message, "items").iter().any(in_progress)
}

/// 消息最后一次有动静的时间：创建、最后活动、结束，以及步骤与思考块的起止。
fn last_message_activity_at(message: &Value) -> f64 {
    let created_at = number_of(message, "createdAt").unwrap_or(f64::NAN);
    let mut candidates = vec![
        message.get("createdAt"),
        message.get("lastActivityAt"),
        message.get("endedAt"),
    ];
    for step in array(message, "steps") {
        candidates.push(step.get("startedAt"));
        candidates.push(step.get("endedAt"));
    }
    for block in array(message, "blocks") {
        if str_of(block, "type") == Some("reasoning") {
            candidates.push(block.get("startedAt"));
            candidates.push(block.get("endedAt"));
        }
    }
    candidates
        .into_iter()
        .filter_map(finite_timestamp)
        .fold(created_at, js_max)
}

/// `Math.max`：有 NaN 时为 NaN。
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

fn fail_in_progress_item(item: &mut Value) {
    if in_progress(item)
        && let Some(object) = item.as_object_mut()
    {
        object.insert("status".into(), json!("failed"));
    }
}

/// 把不会再收到事件的消息收敛为中断终态，关掉所有残留的进行中状态。`source` 原样写进 `interruption`。
pub fn mark_message_interrupted(message: &mut Value, source: Value, ended_at: Option<&Value>) {
    let created_at = number_of(message, "createdAt").unwrap_or(f64::NAN);
    let occurred_at = js_max(
        created_at,
        finite_timestamp(ended_at).unwrap_or_else(|| last_message_activity_at(message)),
    );
    let occurred = number(occurred_at);
    let compaction = array(message, "blocks").iter().any(|block| {
        str_of(block, "type") == Some("tool")
            && block.get("item").and_then(|item| str_of(item, "type")) == Some("contextCompaction")
    }) && !truthy(message.get("content"));
    let Some(object) = message.as_object_mut() else {
        return;
    };
    object.insert("status".into(), json!("stopped"));
    object.insert("endedAt".into(), occurred.clone());
    object.insert("lastActivityAt".into(), occurred.clone());
    object.insert(
        "interruption".into(),
        json!({ "source": source, "occurredAt": occurred }),
    );
    object.shift_remove("retryState");
    if object.get("operation").is_none_or(Value::is_null) {
        object.insert(
            "operation".into(),
            json!(if compaction { "compaction" } else { "turn" }),
        );
    }
    if let Some(Value::Array(steps)) = object.get_mut("steps") {
        for step in steps.iter_mut() {
            if !matches!(str_of(step, "status"), Some("pending" | "running")) {
                continue;
            }
            if let Some(step) = step.as_object_mut() {
                step.insert("status".into(), json!("failed"));
                step.insert("endedAt".into(), occurred.clone());
            }
        }
    }
    if let Some(Value::Array(blocks)) = object.get_mut("blocks") {
        for block in blocks.iter_mut() {
            match str_of(block, "type") {
                Some("reasoning") if !truthy(block.get("endedAt")) => {
                    if let Some(block) = block.as_object_mut() {
                        block.insert("endedAt".into(), occurred.clone());
                    }
                }
                Some("tool") => {
                    if let Some(item) = block.get_mut("item") {
                        fail_in_progress_item(item);
                    }
                }
                // 没出结论的自动审批审查按 aborted 收敛
                Some("autoReview") => {
                    if let Some(review) = block.get_mut("review").and_then(Value::as_object_mut)
                        && review.get("status").and_then(Value::as_str) == Some("inProgress")
                    {
                        review.insert("status".into(), json!("aborted"));
                        review.insert("completedAt".into(), occurred.clone());
                    }
                }
                _ => {}
            }
        }
    }
    if let Some(Value::Array(items)) = object.get_mut("items") {
        for item in items.iter_mut() {
            fail_in_progress_item(item);
        }
    }
}

/// 磁盘里的 streaming / sending 没有对应的运行中的流，视为陈旧；已停止但没收敛干净的补齐。返回是否改动了消息。
pub fn reconcile_stale_messages(messages: &mut [Value]) -> bool {
    let mut changed = false;
    for message in messages.iter_mut() {
        if str_of(message, "role") != Some("assistant") {
            continue;
        }
        let status = str_of(message, "status");
        if matches!(status, Some("streaming" | "sending")) {
            mark_message_interrupted(message, json!("appRestart"), None);
            changed = true;
            continue;
        }
        let interruption = message.get("interruption").cloned();
        if status == Some("stopped")
            && (!truthy(message.get("endedAt"))
                || !truthy(interruption.as_ref())
                || truthy(message.get("retryState"))
                || has_open_details(message))
        {
            let source = interruption
                .as_ref()
                .and_then(|interruption| interruption.get("source"))
                .filter(|source| !source.is_null())
                .cloned()
                .unwrap_or_else(|| json!("backend"));
            let ended_at = match message.get("endedAt") {
                Some(value) if !value.is_null() => Some(value.clone()),
                _ => interruption
                    .as_ref()
                    .and_then(|interruption| interruption.get("occurredAt"))
                    .cloned(),
            };
            mark_message_interrupted(message, source, ended_at.as_ref());
            changed = true;
        }
    }
    changed
}
