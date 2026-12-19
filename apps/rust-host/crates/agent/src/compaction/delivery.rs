//! 主任务工具结果的交付凭据。只认实际请求快照和正常完成的回复，摘要、失败、截断、插话都不能推进。
use std::collections::{HashMap, HashSet};

use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::context;
use crate::meter::PricedNode;

pub(crate) const RECEIPT: &str = "plugin:ftai/compact-delivery";

pub(super) fn digest(message: &Value) -> String {
    format!("{:x}", Sha256::digest(message.to_string().as_bytes()))
}

/// 同一 seq 也可能因插件改写、图片卸载而变更。仅保存内容指纹，不再复制工具内容。
fn versions(events: &[Event], start: usize) -> impl Iterator<Item = (u64, String)> + '_ {
    let marks = context::offload_marks(events);
    context::surface(events)
        .into_iter()
        .filter(move |&i| i >= start)
        .filter_map(move |i| {
            let event = &events[i];
            if event.kind != "tool/result" {
                return None;
            }
            let message = context::derived_message(event, &marks)?;
            Some((event.seq, digest(&message)))
        })
}

fn delivered(events: &[Event]) -> HashMap<u64, &str> {
    fingerprints(events, "results").collect()
}

/// 压缩判断使用最后一次交付的版本。回查不能用新版本覆盖旧权限，同一来源见过不同版本就不再开放。
pub(super) fn historical_versions(events: &[Event]) -> HashMap<u64, Option<&str>> {
    let mut versions = HashMap::new();
    for (seq, digest) in fingerprints(events, "results").chain(fingerprints(events, "views")) {
        let value = versions.entry(seq).or_insert(Some(digest));
        if *value != Some(digest) {
            *value = None;
        }
    }
    versions
}

fn fingerprints<'a>(
    events: &'a [Event],
    field: &'static str,
) -> impl Iterator<Item = (u64, &'a str)> {
    events
        .iter()
        .filter(|e| e.kind == RECEIPT && e.ignorable)
        .filter_map(move |e| e.data[field].as_array())
        .flatten()
        .filter_map(|result| Some((result["seq"].as_u64()?, result["digest"].as_str()?)))
}

/// 仅新增或变化的结果写回。与 assistant/message 成批写，缺失凭据时宁可再交付一次。
pub(crate) fn receipt(events: &[Event]) -> Option<Event> {
    // 普通会话的事件只追加，已确认的前缀无需每次重算全部工具输出的哈希。第三方投影
    // 可能在同一 seq 上发生等长改写，图片卸载也会改变请求表示，遇到这两类变化再全量核对。
    let through = events
        .iter()
        .rev()
        .find(|event| event.ignorable && event.kind == RECEIPT)
        .and_then(|event| event.data["through"].as_u64())
        .and_then(|n| usize::try_from(n).ok())
        .filter(|&through| through <= events.len())
        .unwrap_or(0);
    let recheck = events.iter().any(crate::projection::candidate)
        || events[through..].iter().any(|e| e.kind == "image/offload");
    let start = if recheck { 0 } else { through };
    // 插件可能改写先前的正文。仅在有新投影记录时补记实际交付的版本变化，
    // 保留旧凭据以便识别多版本冲突。普通会话不增加记录或正文副本。
    let mut views = Vec::new();
    if let Some(last) = events[through..]
        .iter()
        .rfind(|e| crate::projection::candidate(e))
    {
        let seen: HashMap<_, _> = fingerprints(events, "views").collect();
        let marks = context::offload_marks(events);
        for i in context::surface(events) {
            let event = &events[i];
            if event.seq < last.seq
                && (super::retention::human(event)
                    || event.kind == "assistant/message"
                    || event.data["source"]["kind"] == "compact-checkpoint")
                && let Some(message) = context::derived_message(event, &marks)
            {
                let version = digest(&message);
                if seen.get(&event.seq) != Some(&version.as_str()) {
                    views.push(json!({"seq":event.seq,"digest":version}));
                }
            }
        }
    }
    if views.is_empty() && !events[start..].iter().any(|e| e.kind == "tool/result") {
        return None;
    }
    let known = if start == 0 {
        delivered(events)
    } else {
        HashMap::new()
    };
    let results: Vec<Value> = versions(events, start)
        .filter(|(seq, digest)| known.get(seq).copied() != Some(digest.as_str()))
        .map(|(seq, digest)| json!({"seq":seq,"digest":digest}))
        .collect();
    if results.is_empty() && views.is_empty() {
        return None;
    }
    let mut record = Event::new(RECEIPT, json!({"through":events.len(),"results":results}));
    if !views.is_empty() {
        record.data["views"] = Value::Array(views);
    }
    record.ignorable = true;
    Some(record)
}

/// 旧会话没有交付凭据。只信任最近一批之前、有完整模型回复覆盖的旧结果，
/// 对不明确的尾部保守处理。写入新凭据后所有仍在表层的结果都有明确版本。
pub(super) fn pending(events: &[Event]) -> HashSet<u64> {
    let known = delivered(events);
    let legacy_before = if known.is_empty() {
        let last_call = events.iter().rev().find(|e| {
            e.kind == "assistant/message"
                && e.data["message"]["content"]
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|b| b["type"] == "tool-call"))
        });
        let last_complete = events.iter().rev().find(|e| {
            e.kind == "assistant/message"
                && e.data["interrupted"] != true
                && matches!(
                    e.data["message"]["source"]["replayState"]["response"]["stopReason"].as_str(),
                    Some("stop" | "toolUse")
                )
        });
        last_call
            .zip(last_complete)
            .map_or(0, |(call, complete)| call.seq.min(complete.seq))
    } else {
        0
    };
    versions(events, 0)
        .filter_map(|(seq, digest)| {
            (seq >= legacy_before && known.get(&seq).copied() != Some(digest.as_str()))
                .then_some(seq)
        })
        .collect()
}

/// 切口由调用 id 配对决定。异常重复、缺失、串组时只允许在错误之前切。
/// 如果一组中有结果尚未发给主模型，整组和其后的历史都留在原位。
pub(super) fn cuts(events: &[Event], nodes: &[PricedNode]) -> Vec<bool> {
    paired_cuts(events, nodes, &pending(events))
}

fn paired_cuts(events: &[Event], nodes: &[PricedNode], pending: &HashSet<u64>) -> Vec<bool> {
    let mut open = HashSet::new();
    let mut cuts = vec![false; nodes.len() + 1];
    cuts[0] = true;
    for (i, node) in nodes.iter().enumerate() {
        let event = &events[node.seq as usize];
        let message = &event.data["message"];
        match event.kind.as_str() {
            "assistant/message" => {
                if !open.is_empty() {
                    break;
                }
                for block in message["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|b| b["type"] == "tool-call")
                {
                    let Some(id) = block["id"].as_str().filter(|id| !id.is_empty()) else {
                        return cuts;
                    };
                    if !open.insert(id) {
                        return cuts;
                    }
                }
            }
            "tool/result" => {
                let Some(id) = message["toolCallId"].as_str() else {
                    break;
                };
                if pending.contains(&node.seq) || !open.remove(id) {
                    break;
                }
            }
            _ => {}
        }
        cuts[i + 1] = open.is_empty();
    }
    cuts
}

/// 保留整组问答和同批尚未交付的输出。裁剪产生的替换不能再次进入裁剪计划。
/// 仅在主请求已经超窗且没有其他可移除历史时，允许用可回查的分页替代未交付的大段文本。
pub(super) fn candidates(events: &[Event], nodes: &[PricedNode], emergency: bool) -> Vec<u64> {
    let pending = pending(events);
    let cuts = if emergency {
        paired_cuts(events, nodes, &HashSet::new())
    } else {
        paired_cuts(events, nodes, &pending)
    };
    let mut group = Vec::new();
    let mut output = Vec::new();
    let mut protected = false;
    for (i, node) in nodes.iter().enumerate() {
        let event = &events[node.seq as usize];
        if event.kind == "assistant/message" {
            protected = event.data["message"]["content"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|b| b["type"] == "tool-call" && b["name"] == crate::ask_user::NAME);
        }
        if event.kind == "tool/result"
            && event.surface_op == Some(SurfaceOp::Append)
            && !protected
            && pending.contains(&node.seq) == emergency
        {
            group.push(event.seq);
        }
        if cuts[i + 1] {
            output.append(&mut group);
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> (Vec<Event>, Vec<PricedNode>) {
        let mut events = vec![Event::surface(
            "assistant/message",
            json!({"message":{"role":"assistant","content":[{"type":"tool-call","name":"read","id":"a"},{"type":"tool-call","name":"read","id":"b"}]}}),
        )];
        for id in ["a", "b"] {
            let mut result = Event::surface(
                "tool/result",
                json!({"message":{"role":"tool","toolCallId":id,"content":[{"type":"text","text":"first"}]}}),
            );
            result.seq = events.len() as u64;
            events.push(result);
        }
        let nodes = events
            .iter()
            .map(|e| PricedNode {
                seq: e.seq,
                tokens: 10,
                heuristic_tokens: 10,
            })
            .collect();
        (events, nodes)
    }

    #[test]
    fn only_the_acknowledged_projection_can_be_shortened() {
        let (mut events, nodes) = sample();
        assert!(candidates(&events, &nodes, false).is_empty());
        events.push(receipt(&events).unwrap());
        assert_eq!(cuts(&events, &nodes), [true, false, false, true]);
        assert_eq!(candidates(&events, &nodes, false), [1, 2]);
        assert!(receipt(&events).is_none());
        let mut rewrite = Event::new("plugin:test/redaction", json!({}));
        rewrite.ignorable = true;
        events.push(rewrite);
        events[2].data["message"]["content"][0]["text"] = "other".into();
        assert!(candidates(&events, &nodes, false).is_empty());
        assert!(!cuts(&events, &nodes)[3]);
        events.push(receipt(&events).unwrap());
        assert!(cuts(&events, &nodes)[3]);
    }

    #[test]
    fn repeated_result_id_and_questions_are_not_prunable() {
        let (mut events, nodes) = sample();
        events[0].data["message"]["content"][1]["name"] = crate::ask_user::NAME.into();
        events.push(receipt(&events).unwrap());
        assert!(candidates(&events, &nodes, false).is_empty());
        let (mut events, nodes) = sample();
        events[2].data["message"]["toolCallId"] = "a".into();
        events.push(receipt(&events).unwrap());
        assert!(!cuts(&events, &nodes)[3]);
    }
}
