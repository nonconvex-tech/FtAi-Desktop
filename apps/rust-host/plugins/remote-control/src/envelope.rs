//! 信封协议 v3：ft-ai-server 与桌面端之间那条长连接上的帧，照 0.12 的 envelope.ts（它照搬旧版 Rust 的
//! `app-server-transport/src/transport/remote_control/{protocol,segment}.rs`）。
//!
//! - 手机端的每条连接在桌面端是一个虚拟客户端，由 `(client_id, stream_id)` 标识。
//! - 手机发来的 JSON-RPC 原样装在 `client_message` 里；桌面端的回复、通知与请求装在 `server_message` 里，不带 `jsonrpc` 字段。
//! - 序列化后超过 150 KiB 的消息切片传：原始 JSON 字节按约 100 KiB 一片切开、每片 base64，同一条消息的各片共用一个 `seq_id`。

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use serde_json::{Map, Value};

/// 长连接握手头 `x-ftai-protocol-version`。
pub const PROTOCOL_VERSION: &str = "3";
/// 一片原始字节的目标大小：base64 之后约 133 KiB，加上信封仍在单帧上限之内。
pub const SEGMENT_TARGET_BYTES: usize = 100 * 1024;
/// 单帧上限，服务端同样按它拒收。
pub const SEGMENT_MAX_BYTES: usize = 150 * 1024;
/// 一条消息重组后的上限。
pub const REASSEMBLED_MAX_BYTES: usize = 100 * 1024 * 1024;
/// 一条消息最多切成的片数。
pub const SEGMENT_COUNT_MAX: u64 = 1024;
/// 同时在重组的消息数（每个客户端最多一条），超出时丢掉最早开始的。
pub const ASSEMBLY_COUNT_MAX: usize = 128;

/// `Number.MAX_SAFE_INTEGER`：帧里的计数照 0.12 只认安全整数。
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub type JsonRpcMessage = Map<String, Value>;

/// 一片的元数据与内容，两个方向相同。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Chunk {
    pub segment_id: u64,
    pub segment_count: u64,
    pub message_size_bytes: u64,
    pub message_chunk_base64: String,
}

/// 服务端转来的一帧：手机端的消息、服务端对桌面端帧的确认、探活与客户端断开。
#[derive(Debug, Clone, PartialEq)]
pub struct ClientEnvelope {
    pub client_id: String,
    pub stream_id: Option<String>,
    pub seq_id: Option<u64>,
    pub cursor: Option<String>,
    pub body: ClientBody,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientBody {
    Message(JsonRpcMessage),
    Chunk(Chunk),
    Ack { segment_id: Option<u64> },
    Ping,
    Closed,
}

/// 桌面端发出的一帧。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ServerEnvelope {
    #[serde(flatten)]
    pub body: ServerBody,
    pub client_id: String,
    pub stream_id: String,
    pub seq_id: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerBody {
    ServerMessage {
        message: JsonRpcMessage,
    },
    ServerMessageChunk {
        #[serde(flatten)]
        chunk: Chunk,
    },
    Pong {
        status: PongStatus,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PongStatus {
    Active,
    Unknown,
}

/// 帧的头：发给哪个客户端的哪条流、本流的第几帧。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub client_id: String,
    pub stream_id: String,
    pub seq_id: u64,
}

impl ServerEnvelope {
    pub fn new(head: &Head, body: ServerBody) -> ServerEnvelope {
        ServerEnvelope {
            body,
            client_id: head.client_id.clone(),
            stream_id: head.stream_id.clone(),
            seq_id: head.seq_id,
        }
    }

    pub fn to_text(&self) -> String {
        serde_json::to_string(self).expect("envelopes serialize")
    }
}

/// 非负的安全整数（0.12 的 `isCount`）。
fn count(value: &Value) -> Option<u64> {
    match value.as_u64() {
        Some(count) => (count <= MAX_SAFE_INTEGER).then_some(count),
        None => value
            .as_f64()
            .filter(|number| *number >= 0.0 && number.fract() == 0.0)
            .filter(|number| *number <= MAX_SAFE_INTEGER as f64)
            .map(|number| number as u64),
    }
}

/// 可选字段：没有时为 None，有但不合规（含 null）时整帧不认。
fn optional<'a, T>(
    object: &'a JsonRpcMessage,
    key: &str,
    accept: impl FnOnce(&'a Value) -> Option<T>,
) -> Result<Option<T>, ()> {
    match object.get(key) {
        None => Ok(None),
        Some(value) => accept(value).map(Some).ok_or(()),
    }
}

fn non_empty_text(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// 解析服务端转来的一帧；不认识的类型与字段不合规的帧返回 None（同 0.12：记一条日志后跳过，不断开）。
pub fn parse_client_envelope(text: &str) -> Option<ClientEnvelope> {
    let Ok(Value::Object(object)) = serde_json::from_str::<Value>(text) else {
        return None;
    };
    let client_id = object.get("client_id").and_then(non_empty_text)?;
    let stream_id = optional(&object, "stream_id", non_empty_text).ok()?;
    let seq_id = optional(&object, "seq_id", count).ok()?;
    let cursor = optional(&object, "cursor", |value| value.as_str().map(str::to_owned)).ok()?;
    let body = match object.get("type").and_then(Value::as_str)? {
        "client_message" => ClientBody::Message(object.get("message")?.as_object()?.clone()),
        "client_message_chunk" => {
            seq_id?;
            ClientBody::Chunk(Chunk {
                segment_id: count(object.get("segment_id")?)?,
                segment_count: count(object.get("segment_count")?)?,
                message_size_bytes: count(object.get("message_size_bytes")?)?,
                message_chunk_base64: object.get("message_chunk_base64")?.as_str()?.to_owned(),
            })
        }
        "ack" => ClientBody::Ack {
            segment_id: optional(&object, "segment_id", count).ok()?,
        },
        "ping" => ClientBody::Ping,
        "client_closed" => ClientBody::Closed,
        _ => return None,
    };
    Some(ClientEnvelope {
        client_id,
        stream_id,
        seq_id,
        cursor,
        body,
    })
}

/// 把一条发往手机端的消息装成帧：序列化后不超过单帧上限时一帧发出，否则切片（至少两片）。
/// 超过重组上限的消息无法送达，返回空，由调用方记日志。
pub fn server_message_envelopes(head: &Head, message: JsonRpcMessage) -> Vec<ServerEnvelope> {
    let whole = ServerEnvelope::new(head, ServerBody::ServerMessage { message });
    if whole.to_text().len() <= SEGMENT_MAX_BYTES {
        return vec![whole];
    }
    let ServerBody::ServerMessage { message } = whole.body else {
        unreachable!("built above")
    };
    let raw = serde_json::to_vec(&message).expect("messages serialize");
    if raw.len() > REASSEMBLED_MAX_BYTES {
        return Vec::new();
    }
    // 各片等长（最后一片可能短些），片数按实际切出来的算
    let size = raw
        .len()
        .div_ceil(raw.len().div_ceil(SEGMENT_TARGET_BYTES).max(2));
    let count = raw.len().div_ceil(size) as u64;
    raw.chunks(size)
        .enumerate()
        .map(|(index, part)| {
            ServerEnvelope::new(
                head,
                ServerBody::ServerMessageChunk {
                    chunk: Chunk {
                        segment_id: index as u64,
                        segment_count: count,
                        message_size_bytes: raw.len() as u64,
                        message_chunk_base64: STANDARD.encode(part),
                    },
                },
            )
        })
        .collect()
}

struct Assembly {
    client_id: String,
    seq: u64,
    count: u64,
    size: u64,
    next: u64,
    bytes: Vec<u8>,
}

/// 一片交给重组之后的结果。
#[derive(Debug, Clone, PartialEq)]
pub enum Assembled {
    /// 重组完成的消息。
    Message(JsonRpcMessage),
    /// 还在等后续的片。
    Pending,
    /// 整条丢掉。
    Dropped,
}

/// 手机端发来的切片消息的重组，每个客户端同时只重组一条（同 0.12）。各片必须按序到达、元数据一致；
/// 重复的片忽略，乱序、元数据变化、超限都丢掉整条消息。
#[derive(Default)]
pub struct ChunkAssembler {
    /// 按开始的先后排：超出上限时丢掉第一个。
    assemblies: Vec<Assembly>,
}

impl ChunkAssembler {
    pub fn accept(&mut self, client_id: &str, seq: u64, chunk: &Chunk) -> Assembled {
        let Chunk {
            segment_id: segment,
            segment_count: count,
            message_size_bytes: size,
            ..
        } = *chunk;
        if count < 1
            || count > SEGMENT_COUNT_MAX
            || size > REASSEMBLED_MAX_BYTES as u64
            || segment >= count
        {
            return self.drop(client_id);
        }
        let position = self.position(client_id);
        let index = match position {
            Some(index) if self.assemblies[index].seq == seq => index,
            _ => {
                if segment != 0 {
                    return self.drop(client_id);
                }
                self.forget(client_id);
                self.assemblies.push(Assembly {
                    client_id: client_id.to_owned(),
                    seq,
                    count,
                    size,
                    next: 0,
                    bytes: Vec::new(),
                });
                if self.assemblies.len() > ASSEMBLY_COUNT_MAX {
                    self.assemblies.remove(0);
                }
                self.assemblies.len() - 1
            }
        };
        let assembly = &mut self.assemblies[index];
        if assembly.count != count || assembly.size != size {
            return self.drop(client_id);
        }
        if segment < assembly.next {
            return Assembled::Pending;
        }
        if segment > assembly.next {
            return self.drop(client_id);
        }
        let Ok(part) = STANDARD.decode(&chunk.message_chunk_base64) else {
            return self.drop(client_id);
        };
        if (assembly.bytes.len() + part.len()) as u64 > size {
            return self.drop(client_id);
        }
        assembly.bytes.extend_from_slice(&part);
        assembly.next += 1;
        if assembly.next < count {
            return Assembled::Pending;
        }
        let assembly = self.assemblies.remove(index);
        if assembly.bytes.len() as u64 != size {
            return Assembled::Dropped;
        }
        match serde_json::from_slice::<Value>(&assembly.bytes) {
            Ok(Value::Object(message)) => Assembled::Message(message),
            _ => Assembled::Dropped,
        }
    }

    /// 客户端断开时丢掉它未完成的重组。
    pub fn forget(&mut self, client_id: &str) {
        self.assemblies
            .retain(|assembly| assembly.client_id != client_id);
    }

    fn position(&self, client_id: &str) -> Option<usize> {
        self.assemblies
            .iter()
            .position(|assembly| assembly.client_id == client_id)
    }

    fn drop(&mut self, client_id: &str) -> Assembled {
        self.forget(client_id);
        Assembled::Dropped
    }
}
