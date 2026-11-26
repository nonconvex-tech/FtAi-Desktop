//! 回放出的消息与界面缓存合并（同 0.12 导入器的 `message-merge.ts`，即旧界面 `src/lib/chat-history-merge.ts`），照搬。
//!
//! rollout 是历史的权威来源，但用户消息在 rollout 里是展开后发给模型的文本，用户原始正文、引用、审阅评论与界面元数据只在缓存里。
//! 两边的展示 id 不保证一致，所以用户消息按 `clientUserMessageId` 对齐，助手消息按轮次（与回应的用户消息）对齐；对上的沿用缓存里
//! 的 id，已落盘的引用指向的来源才不会失效。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use super::js::{coalesce, set, str_of, truthy};

fn text_of(message: &Value, key: &str) -> Option<String> {
    message
        .get(key)
        .filter(|value| truthy(Some(value)))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// 用户消息的身份：`clientUserMessageId || id`。
fn user_identity(message: &Value) -> Option<String> {
    if str_of(message, "role") != Some("user") {
        return None;
    }
    text_of(message, "clientUserMessageId").or_else(|| text_of(message, "id"))
}

fn assistant_identity(message: &Value) -> Option<String> {
    if str_of(message, "role") != Some("assistant") {
        return None;
    }
    Some(format!(
        "{}:{}",
        text_of(message, "turnId")?,
        text_of(message, "responseToClientUserMessageId")?
    ))
}

fn id_of(message: &Value) -> String {
    match message.get("id") {
        Some(Value::String(id)) => id.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

/// `{ ...backend, 字段: 值, … }`：已有的键原位更新，值为 undefined 的去掉。
fn spread(backend: &Value, fields: Vec<(&str, Option<Value>)>) -> Value {
    let mut object = backend.as_object().cloned().unwrap_or_else(Map::new);
    for (key, value) in fields {
        set(&mut object, key, value);
    }
    Value::Object(object)
}

pub fn merge_with_cache(backend_messages: &[Value], cached: Option<&[Value]>) -> Vec<Value> {
    let cached = match cached {
        Some(cached) if !cached.is_empty() => cached,
        _ => return backend_messages.to_vec(),
    };

    let mut users_by_identity: HashMap<String, &Value> = HashMap::new();
    let mut assistants_by_turn: HashMap<String, &Value> = HashMap::new();
    let mut assistants_by_response: HashMap<String, &Value> = HashMap::new();
    let mut by_id: HashMap<String, &Value> = HashMap::new();
    for message in cached {
        by_id.insert(id_of(message), message);
        if let Some(identity) = user_identity(message) {
            users_by_identity.insert(identity, message);
        }
        if str_of(message, "role") == Some("assistant")
            && let Some(turn) = text_of(message, "turnId")
        {
            assistants_by_turn.insert(turn, message);
        }
        if let Some(response) = assistant_identity(message) {
            assistants_by_response.insert(response, message);
        }
    }
    let mut matched: HashSet<String> = HashSet::new();

    let merged: Vec<Value> = backend_messages
        .iter()
        .map(|backend| {
            let role = str_of(backend, "role");
            if role == Some("user") {
                let local = user_identity(backend)
                    .and_then(|identity| users_by_identity.get(&identity).copied())
                    .or_else(|| {
                        text_of(backend, "clientUserMessageId")
                            .and_then(|id| by_id.get(&id).copied())
                    })
                    .or_else(|| by_id.get(&id_of(backend)).copied());
                let Some(local) = local.filter(|local| str_of(local, "role") == Some("user"))
                else {
                    return backend.clone();
                };
                matched.insert(id_of(local));
                // 展开后的文本、占位符都不能反推原文，缓存里的结构化记录是唯一来源
                let client_id = coalesce(
                    local.get("clientUserMessageId"),
                    coalesce(backend.get("clientUserMessageId"), local.get("id")).as_ref(),
                );
                return spread(
                    backend,
                    vec![
                        ("id", local.get("id").cloned()),
                        ("clientUserMessageId", client_id),
                        ("content", local.get("content").cloned()),
                        (
                            "attachments",
                            coalesce(local.get("attachments"), backend.get("attachments")),
                        ),
                        ("references", local.get("references").cloned()),
                        ("reviewComments", local.get("reviewComments").cloned()),
                        (
                            "promptDigest",
                            coalesce(local.get("promptDigest"), backend.get("promptDigest")),
                        ),
                        (
                            "skills",
                            coalesce(local.get("skills"), backend.get("skills")),
                        ),
                    ],
                );
            }
            if role == Some("assistant")
                && let Some(turn) = text_of(backend, "turnId")
            {
                let local = assistant_identity(backend)
                    .and_then(|response| assistants_by_response.get(&response).copied())
                    .or_else(|| assistants_by_turn.get(&turn).copied());
                if let Some(local) = local {
                    matched.insert(id_of(local));
                    return spread(
                        backend,
                        vec![
                            ("id", local.get("id").cloned()),
                            (
                                "completedGoalTimeUsedSeconds",
                                coalesce(
                                    local.get("completedGoalTimeUsedSeconds"),
                                    backend.get("completedGoalTimeUsedSeconds"),
                                ),
                            ),
                            (
                                "automationResultIds",
                                coalesce(
                                    local.get("automationResultIds"),
                                    backend.get("automationResultIds"),
                                ),
                            ),
                            (
                                "chatCreateResultSessionIds",
                                coalesce(
                                    local.get("chatCreateResultSessionIds"),
                                    backend.get("chatCreateResultSessionIds"),
                                ),
                            ),
                        ],
                    );
                }
            }
            backend.clone()
        })
        .collect();

    // Goal 提示等系统记录只在缓存里，不对应能回滚的轮次：按相邻的存活消息插回；对不上的用户与助手消息视为已回滚
    let surviving: HashSet<String> = merged.iter().map(id_of).collect();
    let mut system_before: HashMap<String, Vec<Value>> = HashMap::new();
    let mut pending_system: Vec<Value> = Vec::new();
    let mut last_surviving_id: Option<String> = None;
    for local in cached {
        let id = id_of(local);
        if str_of(local, "role") == Some("system") {
            if !surviving.contains(&id) {
                pending_system.push(local.clone());
            }
            continue;
        }
        if !surviving.contains(&id) {
            continue;
        }
        if !pending_system.is_empty() {
            system_before.insert(id.clone(), std::mem::take(&mut pending_system));
        }
        last_surviving_id = Some(id);
    }
    let mut result: Vec<Value> = Vec::new();
    if last_surviving_id.is_none() {
        result.append(&mut pending_system.clone());
    }
    for message in merged {
        let id = id_of(&message);
        if let Some(before) = system_before.get(&id) {
            result.extend(before.iter().cloned());
        }
        result.push(message);
        if last_surviving_id.as_deref() == Some(id.as_str()) {
            result.extend(pending_system.iter().cloned());
        }
    }

    // 唯一的例外：已可靠落盘、但还没被模型消费的隐藏投递，排在最后
    result.extend(
        cached
            .iter()
            .filter(|message| {
                truthy(message.get("directDeliveryId")) && !matched.contains(&id_of(message))
            })
            .cloned(),
    );
    result
}
