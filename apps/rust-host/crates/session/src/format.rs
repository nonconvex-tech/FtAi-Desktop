//! 会话文件的行格式（v4）。首行是会话头，之后每行一个事件；键集合固定，多余的键 0.12 会拒绝，可选字段缺省时省略（不写 null）。
//! 键的顺序照 0.12 写出的顺序，读的一方不在意顺序，但逐字节比对请求时一致更好查。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const FORMAT_VERSION: u64 = 4;

/// 会话头（首行）。键与顺序固定为 0.12 的 `HeaderLineV4`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    #[serde(rename = "type")]
    pub kind: HeaderKind,
    pub version: u64,
    pub id: String,
    /// Unix 毫秒；分叉出的会话是分叉的时间。
    pub created_at: u64,
    /// 绝对路径，决定会话所在的项目目录，之后不再改变。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    /// 日志以继承来的前缀开头（分叉）。
    pub is_seeded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// 委派深度，顶层会话为 0；总是写出。
    pub delegation_depth: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_preset: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HeaderKind {
    #[serde(rename = "session")]
    Session,
}

impl Header {
    /// 新建的顶层会话。
    pub fn new(id: &str, created_at: u64, cwd: Option<&str>) -> Header {
        Header {
            kind: HeaderKind::Session,
            version: FORMAT_VERSION,
            id: id.to_owned(),
            created_at,
            cwd: cwd.map(str::to_owned),
            parent_session: None,
            is_seeded: false,
            origin: None,
            delegation_depth: 0,
            agent_preset: Some("ftai".to_owned()),
        }
    }
}

/// 模型可见历史（surface）上的操作：追加一个节点，或把一段节点换成这一个。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SurfaceOp {
    Append,
    Replace { start_seq: u64, end_seq: u64 },
}

/// 一个事件行。
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub kind: String,
    /// 从 0 起连续：第 i 行（不含会话头）的 seq 就是 i。
    pub seq: u64,
    /// Unix 毫秒，不要求单调。
    pub time: u64,
    pub data: Value,
    /// 只能是 true；0.12 不认识的事件必须带上，否则整个会话打不开。
    pub ignorable: bool,
    pub source_event_seqs: Vec<u64>,
    pub surface_op: Option<SurfaceOp>,
}

impl Event {
    pub fn new(kind: &str, data: Value) -> Event {
        Event {
            kind: kind.to_owned(),
            seq: 0,
            time: 0,
            data,
            ignorable: false,
            source_event_seqs: Vec::new(),
            surface_op: None,
        }
    }

    /// 模型可见的事件：追加到 surface。
    pub fn surface(kind: &str, data: Value) -> Event {
        Event {
            surface_op: Some(SurfaceOp::Append),
            ..Event::new(kind, data)
        }
    }

    pub fn citing(mut self, seqs: Vec<u64>) -> Event {
        self.source_event_seqs = seqs;
        self
    }

    /// 写成一行 JSON（不含换行）。
    pub fn to_line(&self) -> String {
        let mut row = Map::new();
        row.insert("type".into(), self.kind.clone().into());
        row.insert("seq".into(), self.seq.into());
        row.insert("time".into(), self.time.into());
        row.insert("data".into(), self.data.clone());
        if self.ignorable {
            row.insert("ignorable".into(), true.into());
        }
        if !self.source_event_seqs.is_empty() {
            row.insert(
                "sourceEventSeqs".into(),
                encode_ranges(&self.source_event_seqs),
            );
        }
        match &self.surface_op {
            None => {}
            Some(SurfaceOp::Append) => {
                row.insert("surfaceOp".into(), "append".into());
            }
            Some(SurfaceOp::Replace { start_seq, end_seq }) => {
                let mut op = Map::new();
                op.insert("op".into(), "replace".into());
                op.insert("startSeq".into(), (*start_seq).into());
                op.insert("endSeq".into(), (*end_seq).into());
                row.insert("surfaceOp".into(), op.into());
            }
        }
        Value::Object(row).to_string()
    }

    /// 从一行 JSON 读出；信封不合规（缺键、多键、类型不对）时报错。
    pub fn from_line(line: &str) -> anyhow::Result<Event> {
        let Value::Object(mut row) = serde_json::from_str::<Value>(line)? else {
            anyhow::bail!("event row is not an object")
        };
        let kind = row
            .remove("type")
            .and_then(|value| value.as_str().map(str::to_owned));
        let seq = row.remove("seq").and_then(|value| value.as_u64());
        let time = row.remove("time").and_then(|value| value.as_u64());
        let data = row.remove("data");
        let (Some(kind), Some(seq), Some(time), Some(data)) = (kind, seq, time, data) else {
            anyhow::bail!("event row lacks type/seq/time/data");
        };
        let ignorable = match row.remove("ignorable") {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(other) => anyhow::bail!("invalid ignorable: {other}"),
        };
        let source_event_seqs = match row.remove("sourceEventSeqs") {
            None => Vec::new(),
            Some(value) => decode_ranges(&value)?,
        };
        let surface_op = match row.remove("surfaceOp") {
            None => None,
            Some(Value::String(op)) if op == "append" => Some(SurfaceOp::Append),
            Some(Value::Object(op)) => {
                let field = |key: &str| op.get(key).and_then(Value::as_u64);
                match (
                    op.get("op").and_then(Value::as_str),
                    field("startSeq"),
                    field("endSeq"),
                ) {
                    (Some("replace"), Some(start_seq), Some(end_seq)) if op.len() == 3 => {
                        Some(SurfaceOp::Replace { start_seq, end_seq })
                    }
                    _ => anyhow::bail!("invalid surfaceOp"),
                }
            }
            Some(other) => anyhow::bail!("invalid surfaceOp: {other}"),
        };
        if let Some(key) = row.keys().next() {
            anyhow::bail!("unexpected event row key `{key}`");
        }
        Ok(Event {
            kind,
            seq,
            time,
            data,
            ignorable,
            source_event_seqs,
            surface_op,
        })
    }
}

/// 一行事件的类型，不解析整行：两个宿主都把 `type` 写在行首。写法不同（如手工改过）时为 None，由调用方照常解析。
pub fn line_kind(line: &str) -> Option<&str> {
    let rest = line.strip_prefix(r#"{"type":""#)?;
    let kind = &rest[..rest.find('"')?];
    (!kind.contains('\\')).then_some(kind)
}

/// `sourceEventSeqs` 的存储编码：严格递增时，长度不少于 3 的连续段写成 `[起, 止]`，其余照写（同 0.12）。
pub fn encode_ranges(seqs: &[u64]) -> Value {
    let increasing = seqs.windows(2).all(|pair| pair[0] < pair[1]);
    if !increasing {
        return seqs
            .iter()
            .copied()
            .map(Value::from)
            .collect::<Vec<_>>()
            .into();
    }
    let mut out = Vec::new();
    let mut index = 0;
    while index < seqs.len() {
        let mut end = index;
        while end + 1 < seqs.len() && seqs[end + 1] == seqs[end] + 1 {
            end += 1;
        }
        if end - index + 1 >= 3 {
            out.push(Value::from(vec![seqs[index], seqs[end]]));
        } else {
            out.extend(seqs[index..=end].iter().copied().map(Value::from));
        }
        index = end + 1;
    }
    out.into()
}

pub fn decode_ranges(value: &Value) -> anyhow::Result<Vec<u64>> {
    let Value::Array(items) = value else {
        anyhow::bail!("sourceEventSeqs is not an array")
    };
    let mut seqs = Vec::new();
    for item in items {
        match item {
            Value::Number(number) => seqs.push(
                number
                    .as_u64()
                    .ok_or_else(|| anyhow::anyhow!("invalid seq {number}"))?,
            ),
            Value::Array(range) => match range.as_slice() {
                [start, end] => {
                    let (Some(start), Some(end)) = (start.as_u64(), end.as_u64()) else {
                        anyhow::bail!("invalid seq range")
                    };
                    anyhow::ensure!(start < end, "invalid seq range {start}..{end}");
                    seqs.extend(start..=end);
                }
                _ => anyhow::bail!("invalid seq range"),
            },
            other => anyhow::bail!("invalid sourceEventSeqs entry {other}"),
        }
    }
    Ok(seqs)
}

/// 本身就是模型可见消息的事件类型（带 surfaceOp）。
pub const SURFACE_TYPES: [&str; 5] = [
    "system/message",
    "developer/message",
    "user/message",
    "assistant/message",
    "tool/result",
];

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn header_serializes_with_0_12_key_order() {
        let header = Header::new("session-1", 1792465617514, Some("/Users/me/p"));
        assert_eq!(
            serde_json::to_string(&header).unwrap(),
            r#"{"type":"session","version":4,"id":"session-1","createdAt":1792465617514,"cwd":"/Users/me/p","isSeeded":false,"delegationDepth":0,"agentPreset":"ftai"}"#
        );
        let parsed: Header = serde_json::from_str(r#"{"type":"session","version":4,"id":"s","createdAt":1,"isSeeded":true,"parentSession":"p","delegationDepth":0}"#).unwrap();
        assert!(parsed.is_seeded);
        assert!(serde_json::from_str::<Header>(r#"{"type":"session","version":4,"id":"s","createdAt":1,"isSeeded":false,"delegationDepth":0,"sandboxMode":"x"}"#).is_err());
    }

    #[test]
    fn line_kind_reads_the_type_without_parsing_the_row() {
        let line = Event::new("user/message", json!({ "type": "x" })).to_line();
        assert_eq!(line_kind(&line), Some("user/message"));
        assert_eq!(line_kind(r#"{"seq":0,"type":"user/message"}"#), None);
        assert_eq!(line_kind(r#"{"type":"a\"b"}"#), None);
    }

    #[test]
    fn ranges_round_trip_like_0_12() {
        assert_eq!(encode_ranges(&[3, 4, 5, 9]), json!([[3, 5], 9]));
        assert_eq!(encode_ranges(&[7, 8]), json!([7, 8]));
        assert_eq!(encode_ranges(&[5, 1]), json!([5, 1]));
        assert_eq!(
            decode_ranges(&json!([[3, 5], 9])).unwrap(),
            vec![3, 4, 5, 9]
        );
    }

    #[test]
    fn event_lines_round_trip() {
        let line = r#"{"type":"tool/result","seq":26,"time":1792465620423,"data":{"turn":1},"sourceEventSeqs":[25],"surfaceOp":"append"}"#;
        let event = Event::from_line(line).unwrap();
        assert_eq!(event.surface_op, Some(SurfaceOp::Append));
        assert_eq!(event.to_line(), line);
        let replace = r#"{"type":"system/message","seq":32,"time":1,"data":{},"sourceEventSeqs":[16],"surfaceOp":{"op":"replace","startSeq":16,"endSeq":16}}"#;
        assert_eq!(Event::from_line(replace).unwrap().to_line(), replace);
        let plugin = r#"{"type":"plugin:ftai/web-search","seq":3,"time":1,"data":{"enabled":true},"ignorable":true}"#;
        assert_eq!(Event::from_line(plugin).unwrap().to_line(), plugin);
        assert!(Event::from_line(r#"{"type":"x","seq":0,"time":0,"data":{},"extra":1}"#).is_err());
        assert!(Event::from_line(r#"{"type":"x","seq":0,"time":0}"#).is_err());
    }
}
