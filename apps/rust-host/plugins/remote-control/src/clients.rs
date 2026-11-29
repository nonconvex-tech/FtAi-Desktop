//! 长连接上的虚拟客户端（手机端的每条连接），照 0.12 的 clients.ts（它照搬旧版的 `client_tracker.rs` 与 `websocket.rs`）：
//!
//! - 只有 `initialize` 请求打开一个客户端；同一 `(client_id, stream_id)` 再次 `initialize` 时先关掉旧的。打开之前的其他消息丢弃。
//! - 桌面端发出的每一帧带本流递增的 `seq_id`（同一条消息的各片共用一个），留着直到服务端 `ack`；
//!   长连接断开重连后先重发所有没确认的帧。长连接断开不关客户端，手机那边的连接由服务端保持。
//! - 手机端消息的 `seq_id` 不大于已交付的就丢掉（服务端重发造成的重复），`initialize` 除外。
//! - 服务端代手机探活（`ping`）：认识的客户端回 `pong active`，不认识的回 `pong unknown`。
//! - `client_closed` 或 10 分钟没有任何来帧时关掉客户端。
//!
//! 端到端加密（[`StreamSecurity`]，插件里总是给出；只有测试传输层本身时省略）：每条流先完成握手（[`crate::e2e`]），
//! 之后手机的消息是加密帧、在这里解开再交给 JSON-RPC 连接，发回手机的消息在这里加密。任何明文业务消息都拒绝，
//! 这正是「只有账号 token、没有配对」的人能发出的东西；没配对的设备握手后要等本机确认，期间什么也收发不了。
//! 加密模式下流由 `e2e/hello` 开启（`initialize` 在密文里），同一条流再次 hello 时先关掉旧的。
//!
//! 这一层不做 IO：帧经构造时给的 `sink` 交给长连接（不阻塞），客户端的打开、来消息与关闭作为 [`ClientEvent`] 交回调用方。
//! 等本机确认是异步的，同样交回调用方（[`ClientEvent::PairingRequested`]）：它在锁外发起，结论经
//! [`RemoteClients::pairing_settled`] 交回；这条流在此期间关掉或重新握手时结论作废。

use std::collections::HashMap;
use std::sync::Arc;

use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::e2e::{
    E2E_FEATURE_PAIRING_MISMATCH, E2E_JOIN_PROOF, E2E_MSG, E2E_READY, E2E_REVEAL, E2eErrorCode,
    FrameOpener, FrameSealer, Key, PendingHandshake, decode_key, encode_key, error_frame,
    finish_handshake, is_e2e_hello, is_notification, notification, start_handshake,
};
use crate::envelope::{
    Assembled, ChunkAssembler, ClientBody, ClientEnvelope, Head, JsonRpcMessage, PongStatus,
    ServerBody, ServerEnvelope, server_message_envelopes,
};
use crate::join::JoinCheck;
use crate::pairing::{PairingCandidate, PairingOutcome};

/// 没有来帧多久关掉客户端（旧版 10 分钟），毫秒。
pub const CLIENT_IDLE_MS: u64 = 10 * 60 * 1000;
/// 一个客户端最多留着的未确认帧：服务端长时间不确认说明那边出了问题，关掉这个客户端而不是无限攒着。
pub const UNACKED_MAX: usize = 1024;
/// 握手完成前（或就绪后迟迟不 initialize）的流最多留这么多条，免得被大量握手占住内存。
pub const MAX_HANDSHAKING_STREAMS: usize = 32;

/// 一个打开了的客户端（JSON-RPC 连接）的标识；同一条流再次 `initialize` 得到新的。
pub type ConnId = u64;

/// 端到端加密依赖的身份与配对。除 [`StreamSecurity::request_pairing`] 外都在调用方的锁里调用：不能阻塞，也不能回头调用这里。
pub trait StreamSecurity: Send + Sync {
    /// 桌面端长期私钥；还没准备好时为 None（握手按失败处理）。
    fn identity(&self) -> Option<Key>;
    /// 按设备长期公钥（base64）判断是否已配对（在已配对名单里）。
    fn is_trusted(&self, public_key: &str) -> bool;
    /// 这台机器要不要求配对（用户开启远程控制时选的，见 [`crate::switch`]）：不要求时没配对的设备握手后直接就绪，不记进名单。
    fn pairing_required(&self) -> bool;
    /// 已配对的设备连上来了。
    fn seen(&self, public_key: &str);
    /// 本机在它离线时移除过它：一次性取走这条记录（见 [`crate::pairing::PairingRegistry::take_revocation`]）。
    fn take_revocation(&self, public_key: &str) -> bool;
    /// 没配对的设备握手完成：请本机确认；`cancel` 在这条流关掉时取消。在锁外调用（见 [`ClientEvent::PairingRequested`]）。
    fn request_pairing(
        &self,
        candidate: PairingCandidate,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, PairingOutcome>;
    /// reveal 带了添加码的证明（[`crate::join`]）：核对它。没有备着添加码的实现一律照常配对。
    fn join(&self, _public_key: &str, _binding: &Key, _proof: &Key) -> JoinCheck {
        JoinCheck::NotJoining
    }
    /// 用添加码接进来的设备说明要不要共享附加凭据（`join/complete`），返回要回给控制端的 JSON 字段；不是刚接进来的那台时为
    /// None。在锁外调用。
    fn complete_join(
        &self,
        _public_key: &str,
        _params: serde_json::Value,
    ) -> BoxFuture<'static, Option<serde_json::Map<String, serde_json::Value>>> {
        Box::pin(async { None })
    }
}

/// 一台没配对的设备握手完成、要请本机确认。
#[derive(Debug, Clone)]
pub struct PairingTicket {
    /// 这次等待的编号：结论回来时据此认出流还是不是同一次等待（没被关掉或重新握手）。
    pub id: u64,
    pub candidate: PairingCandidate,
    /// 这条流关掉时取消：本机的确认框随之消失。
    pub cancel: CancellationToken,
}

/// 交回调用方的客户端变化。
#[derive(Debug, Clone)]
pub enum ClientEvent {
    Opened(ConnId),
    /// 手机端发来的一条 JSON-RPC 消息。
    Received(ConnId, JsonRpcMessage),
    /// 客户端被关掉（断开、空闲、被新的 initialize 替换、未确认的帧太多）。
    Closed(ConnId),
    /// 请本机确认一台设备：调用方在锁外经 [`StreamSecurity::request_pairing`] 发起，结论交回
    /// [`RemoteClients::pairing_settled`]。
    PairingRequested(PairingTicket),
}

type StreamKey = (String, String);

/// 一条已就绪连接对应的对端设备身份（来自端到端握手）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientPeer {
    pub public_key: String,
    pub device_id: String,
    pub device_name: String,
}

/// 一条流的端到端加密阶段。
enum Phase {
    /// 回了 hello，等 reveal。`listed` 是 hello 时这台设备在不在已配对名单里。
    AwaitingReveal {
        pending: PendingHandshake,
        listed: bool,
    },
    /// 握手完成，等本机确认（`ticket` 是这次等待的编号）。
    AwaitingApproval {
        public_key: String,
        device_id: String,
        device_name: String,
        opener: FrameOpener,
        sealer: FrameSealer,
        ticket: u64,
        cancel: CancellationToken,
        /// 手机认得 pairingMismatch（hello 里声明过），见 [`RemoteClients::pairing_settled`]。
        accepts_mismatch: bool,
    },
    Ready {
        public_key: String,
        device_id: String,
        device_name: String,
        opener: FrameOpener,
        sealer: FrameSealer,
    },
}

impl Phase {
    /// 这条流属于哪台设备（长期公钥的 base64）。
    fn device_key(&self) -> String {
        match self {
            Phase::AwaitingReveal { pending, .. } => encode_key(&pending.hello.client_static),
            Phase::AwaitingApproval { public_key, .. } | Phase::Ready { public_key, .. } => {
                public_key.clone()
            }
        }
    }
}

struct Stream {
    conn: Option<ConnId>,
    /// 本流上一次发出的 seq。
    seq: u64,
    /// 已交付的手机端消息的最大 seq。
    delivered: u64,
    unacked: Vec<ServerEnvelope>,
    active_at: u64,
    /// 端到端加密的握手与收发状态；新流开始握手前为 None。
    phase: Option<Phase>,
}

pub struct RemoteClients {
    streams: HashMap<StreamKey, Stream>,
    conns: HashMap<ConnId, StreamKey>,
    /// 不带 stream_id 的旧式客户端：`initialize` 时分配的流 id。
    legacy: HashMap<String, String>,
    chunks: ChunkAssembler,
    cursor: Option<String>,
    next_conn: ConnId,
    next_ticket: u64,
    security: Option<Arc<dyn StreamSecurity>>,
    sink: Box<dyn Fn(&ServerEnvelope) + Send>,
}

/// 就绪通知；用添加码接进来的带上本机的证明（[`crate::join`]）。
fn ready(join_proof: Option<&Key>) -> JsonRpcMessage {
    let params = match join_proof {
        Some(proof) => json!({ E2E_JOIN_PROOF: encode_key(proof) }),
        None => json!({}),
    };
    notification(E2E_READY, params)
}

fn is_initialize(message: &JsonRpcMessage) -> bool {
    message.get("method").and_then(|method| method.as_str()) == Some("initialize")
        && message.contains_key("id")
}

fn new_stream_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

impl RemoteClients {
    /// `security` 为 None 时不加密（只给测试传输层本身用）。`sink` 把一帧交给长连接；没连上时它什么也不做
    /// （帧留在未确认里，重连后重发）。不能回头调用这里。
    pub fn new(
        security: Option<Arc<dyn StreamSecurity>>,
        sink: impl Fn(&ServerEnvelope) + Send + 'static,
    ) -> RemoteClients {
        RemoteClients {
            streams: HashMap::new(),
            conns: HashMap::new(),
            legacy: HashMap::new(),
            chunks: ChunkAssembler::default(),
            cursor: None,
            next_conn: 0,
            next_ticket: 0,
            security,
            sink: Box::new(sink),
        }
    }

    /// 服务端最近给的订阅游标，重连时经握手头带回去。
    pub fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    /// 打开着的客户端数。
    pub fn size(&self) -> usize {
        self.conns.len()
    }

    /// 这条连接当前尚未被中转确认的帧数；连接已关闭时返回 None，供集线器对虚拟宿主连接做背压流控。
    pub fn unacked_len(&self, conn: ConnId) -> Option<usize> {
        let key = self.conns.get(&conn)?;
        self.streams.get(key).map(|stream| stream.unacked.len())
    }

    /// 处理服务端转来的一帧。`now` 是毫秒（只用来算空闲）。
    pub fn handle(&mut self, envelope: ClientEnvelope, now: u64) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        if let Some(cursor) = envelope.cursor {
            self.cursor = Some(cursor);
        }
        // 加密模式下流由 e2e/hello 开启，initialize 在密文里
        let opening = matches!(&envelope.body, ClientBody::Message(message)
            if is_initialize(message) || (self.security.is_some() && is_e2e_hello(message)));
        let Some(stream_id) = self.stream_id_of(
            &envelope.client_id,
            envelope.stream_id,
            &envelope.body,
            opening,
        ) else {
            return events;
        };
        let key = (envelope.client_id, stream_id);
        if let Some(stream) = self.streams.get_mut(&key) {
            stream.active_at = now;
        }
        match envelope.body {
            ClientBody::Message(message) => {
                self.deliver(&key, message, envelope.seq_id, now, &mut events)
            }
            ClientBody::Chunk(chunk) => {
                match self
                    .chunks
                    .accept(&key.0, envelope.seq_id.unwrap_or(0), &chunk)
                {
                    Assembled::Message(message) => {
                        self.deliver(&key, message, envelope.seq_id, now, &mut events)
                    }
                    Assembled::Dropped => tracing::warn!(
                        "remote-control: dropped a chunked message from remote client {}",
                        key.0
                    ),
                    Assembled::Pending => {}
                }
            }
            ClientBody::Ack { segment_id } => {
                if let (Some(stream), Some(seq)) = (self.streams.get_mut(&key), envelope.seq_id) {
                    acknowledge(stream, seq, segment_id);
                }
            }
            ClientBody::Ping => {
                let stream = self.stream(&key, now);
                let status = match stream.conn {
                    Some(_) => PongStatus::Active,
                    None => PongStatus::Unknown,
                };
                self.emit(&key, Body::Pong(status), &mut events);
            }
            ClientBody::Closed => self.close_stream(&key, &mut events),
        }
        events
    }

    /// 发一条消息给 `conn` 这个客户端；它已关掉（或被替换）时不发。
    pub fn send(&mut self, conn: ConnId, message: JsonRpcMessage) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        if let Some(key) = self.conns.get(&conn).cloned() {
            self.emit(&key, Body::Message(message), &mut events);
        }
        events
    }

    /// 长连接（重新）建立后：按序重发所有没确认的帧。
    pub fn resend(&self) {
        for stream in self.streams.values() {
            for envelope in &stream.unacked {
                (self.sink)(envelope);
            }
        }
    }

    /// 关掉超过空闲时间的客户端，以及只回过 `pong unknown`、早已没人用的流。
    /// 加密模式下已进入握手/就绪态的流在清理前发 `handshakeFailed`，让对端即时感知并重连，
    /// 避免对端停留在假在线状态、直到用户下一次操作才失败。
    pub fn sweep(&mut self, now: u64) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        let deadline = now.saturating_sub(CLIENT_IDLE_MS);
        let idle: Vec<StreamKey> = self
            .streams
            .iter()
            .filter(|(_, stream)| stream.active_at < deadline)
            .map(|(key, _)| key.clone())
            .collect();
        for key in idle {
            let notify_peer = self.security.is_some()
                && self
                    .streams
                    .get(&key)
                    .is_some_and(|stream| stream.phase.is_some());
            if notify_peer {
                self.fail(&key, E2eErrorCode::HandshakeFailed, &mut events);
            } else {
                self.close_stream(&key, &mut events);
            }
        }
        events
    }

    /// 本机对配对请求（[`PairingTicket::id`]）的结论到了；流已关掉或已重新握手时不再理会。
    pub fn pairing_settled(&mut self, ticket: u64, outcome: PairingOutcome) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        let Some((key, accepts_mismatch)) =
            self.streams
                .iter()
                .find_map(|(key, stream)| match &stream.phase {
                    Some(Phase::AwaitingApproval {
                        ticket: waiting,
                        accepts_mismatch,
                        ..
                    }) if *waiting == ticket => Some((key.clone(), *accepts_mismatch)),
                    _ => None,
                })
        else {
            return events;
        };
        // 验证码输错不是本机拒绝：旧版手机收到 pairingRejected 会隐藏这台电脑、不再自动连，用户手滑一位就得重新扫码。
        // 认得 pairingMismatch 的手机提示重新配对；旧版手机只认得 handshakeFailed，它的处理是提示重试、保留这台电脑。
        // 冷却期（连续输错）回 pairingBusy，新旧手机都提示稍后重试。
        let code = match outcome {
            PairingOutcome::Approved | PairingOutcome::Joined(_) => None,
            PairingOutcome::Rejected => Some(E2eErrorCode::PairingRejected),
            PairingOutcome::Mismatch if accepts_mismatch => Some(E2eErrorCode::PairingMismatch),
            PairingOutcome::Mismatch => Some(E2eErrorCode::HandshakeFailed),
            PairingOutcome::Expired => Some(E2eErrorCode::PairingExpired),
            PairingOutcome::Busy | PairingOutcome::Cooldown => Some(E2eErrorCode::PairingBusy),
            PairingOutcome::Cancelled => Some(E2eErrorCode::HandshakeFailed),
        };
        if let Some(code) = code {
            self.fail(&key, code, &mut events);
            return events;
        }
        tracing::info!("remote-control: remote client {} paired", key.0);
        let stream = self.streams.get_mut(&key).expect("found above");
        if let Some(Phase::AwaitingApproval {
            public_key,
            device_id,
            device_name,
            opener,
            sealer,
            ..
        }) = stream.phase.take()
        {
            stream.phase = Some(Phase::Ready {
                public_key,
                device_id,
                device_name,
                opener,
                sealer,
            });
        }
        let joined = match outcome {
            PairingOutcome::Joined(proof) => Some(proof),
            _ => None,
        };
        self.emit(&key, Body::Message(ready(joined.as_ref())), &mut events);
        events
    }

    /// 这条连接属于哪台设备（长期公钥的 base64）。
    pub fn device_of(&self, conn: ConnId) -> Option<String> {
        let stream = self.streams.get(self.conns.get(&conn)?)?;
        stream.phase.as_ref().map(Phase::device_key)
    }

    /// 这条连接的对端设备身份（长期公钥、设备标识与握手时自报的设备名）。
    pub fn peer_of(&self, conn: ConnId) -> Option<ClientPeer> {
        let stream = self.streams.get(self.conns.get(&conn)?)?;
        match stream.phase.as_ref()? {
            Phase::Ready {
                public_key,
                device_id,
                device_name,
                ..
            }
            | Phase::AwaitingApproval {
                public_key,
                device_id,
                device_name,
                ..
            } => Some(ClientPeer {
                public_key: public_key.clone(),
                device_id: device_id.clone(),
                device_name: device_name.clone(),
            }),
            Phase::AwaitingReveal { .. } => None,
        }
    }

    /// 主动断开某条活跃连接（不撤销永久配对：加密模式下发 `handshakeFailed` 让对端即时感知断开，下次仍可免验证重连）。
    pub fn disconnect_connection(&mut self, conn: ConnId) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        let Some(key) = self.conns.get(&conn).cloned() else {
            return events;
        };
        if self.security.is_some() {
            self.fail(&key, E2eErrorCode::HandshakeFailed, &mut events);
        } else {
            self.close_stream(&key, &mut events);
        }
        events
    }

    /// 断开某台设备（长期公钥的 base64）的所有流（本机移除了这台设备、同一设备换了密钥），包括还没完成握手或等待本机
    /// 确认的阶段。
    pub fn disconnect_device(&mut self, public_key: &str) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        for key in self.streams_of_device(public_key) {
            self.fail(&key, E2eErrorCode::DeviceRevoked, &mut events);
        }
        events
    }

    /// 断开已就绪、却不在已配对名单里的设备（不要求配对时连上的）：本机改成了要求配对。告诉它握手失败，它重新握手时走配对；
    /// 不发 deviceRevoked，否则手机会当作被移除、不再自动连。
    pub fn close_unpaired(&mut self, is_paired: impl Fn(&str) -> bool) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        let keys: Vec<StreamKey> = self
            .streams
            .iter()
            .filter(|(_, stream)| {
                matches!(&stream.phase, Some(Phase::Ready { public_key, .. }) if !is_paired(public_key))
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in keys {
            self.fail(&key, E2eErrorCode::HandshakeFailed, &mut events);
        }
        events
    }

    /// 这台设备此刻有没有连着（断开时能收到 deviceRevoked）。
    pub fn has_device(&self, public_key: &str) -> bool {
        !self.streams_of_device(public_key).is_empty()
    }

    fn streams_of_device(&self, public_key: &str) -> Vec<StreamKey> {
        self.streams
            .iter()
            .filter(|(_, stream)| {
                stream
                    .phase
                    .as_ref()
                    .is_some_and(|phase| phase.device_key() == public_key)
            })
            .map(|(key, _)| key.clone())
            .collect()
    }

    /// 关掉全部客户端（关闭远程控制、换账号）。
    pub fn close_all(&mut self) -> Vec<ClientEvent> {
        let mut events = Vec::new();
        let keys: Vec<StreamKey> = self.streams.keys().cloned().collect();
        for key in keys {
            self.close_stream(&key, &mut events);
        }
        self.legacy.clear();
        events
    }

    fn stream_id_of(
        &mut self,
        client_id: &str,
        stream_id: Option<String>,
        body: &ClientBody,
        opening: bool,
    ) -> Option<String> {
        if stream_id.is_some() {
            return stream_id;
        }
        // 旧式客户端：initialize 时分配流 id，之后沿用；不认识的探活给一个新流，回 pong unknown
        if opening {
            let stream_id = new_stream_id();
            self.legacy.insert(client_id.to_owned(), stream_id.clone());
            return Some(stream_id);
        }
        if let Some(known) = self.legacy.get(client_id) {
            return Some(known.clone());
        }
        matches!(body, ClientBody::Ping).then(new_stream_id)
    }

    fn stream(&mut self, key: &StreamKey, now: u64) -> &mut Stream {
        self.streams.entry(key.clone()).or_insert_with(|| Stream {
            conn: None,
            seq: 0,
            delivered: 0,
            unacked: Vec::new(),
            active_at: now,
            phase: None,
        })
    }

    fn deliver(
        &mut self,
        key: &StreamKey,
        incoming: JsonRpcMessage,
        seq: Option<u64>,
        now: u64,
        events: &mut Vec<ClientEvent>,
    ) {
        let message = match self.security.clone() {
            None => incoming,
            Some(security) => {
                match self.secure_intake(security.as_ref(), key, incoming, now, events) {
                    Some(message) => message,
                    None => return,
                }
            }
        };
        let opening = is_initialize(&message);
        if !opening {
            let Some(stream) = self.streams.get(key) else {
                return;
            };
            if stream.conn.is_none() || seq.is_some_and(|seq| seq <= stream.delivered) {
                return;
            }
        }
        if opening {
            let conn = self.next_conn + 1;
            self.next_conn = conn;
            // 被替换的连接之后再发出的消息不送：它已不在 conns 里
            if let Some(old) = self.stream(key, now).conn.replace(conn) {
                self.conns.remove(&old);
                events.push(ClientEvent::Closed(old));
            }
            self.conns.insert(conn, key.clone());
            tracing::info!("remote-control: remote client {} connected", key.0);
            events.push(ClientEvent::Opened(conn));
        }
        let stream = self
            .streams
            .get_mut(key)
            .expect("delivered to a known stream");
        if let Some(seq) = seq {
            stream.delivered = stream.delivered.max(seq);
        }
        if let Some(conn) = stream.conn {
            events.push(ClientEvent::Received(conn, message));
        }
    }

    /// 端到端加密入口：消化握手报文、解开加密帧。返回可交给 JSON-RPC 层的明文消息；握手报文、重复帧与被拒绝的消息
    /// 返回 None。
    fn secure_intake(
        &mut self,
        security: &dyn StreamSecurity,
        key: &StreamKey,
        message: JsonRpcMessage,
        now: u64,
        events: &mut Vec<ClientEvent>,
    ) -> Option<JsonRpcMessage> {
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        if is_e2e_hello(&message) {
            // 同一条流重新握手：先拆掉旧的连接与状态
            self.close_stream(key, events);
            let handshaking = self
                .streams
                .values()
                .filter(|stream| stream.conn.is_none() && stream.phase.is_some())
                .count();
            self.stream(key, now);
            if handshaking >= MAX_HANDSHAKING_STREAMS {
                return self.fail(key, E2eErrorCode::PairingBusy, events);
            }
            let Some(identity) = security.identity() else {
                return self.fail(key, E2eErrorCode::HandshakeFailed, events);
            };
            // hello 的回复告诉手机它受不受信任：在名单里，或这台机器不要求配对
            let mut listed = false;
            match start_handshake(&identity, &params, |public_key| {
                listed = security.is_trusted(public_key);
                listed || !security.pairing_required()
            }) {
                Ok((pending, reply)) => {
                    self.set_phase(key, Phase::AwaitingReveal { pending, listed });
                    self.emit(key, Body::Plain(reply), events);
                    return None;
                }
                Err(code) => return self.fail(key, code, events),
            }
        }
        // 没有这条流时也建一条临时的，好把错误码告诉手机，随后即关掉
        let stream = self.stream(key, now);
        if is_notification(&message, E2E_REVEAL) {
            let Some(Phase::AwaitingReveal { pending, listed }) = stream.phase.take() else {
                return self.fail(key, E2eErrorCode::HandshakeFailed, events);
            };
            let Some(identity) = security.identity() else {
                return self.fail(key, E2eErrorCode::HandshakeFailed, events);
            };
            let channel = match finish_handshake(&identity, pending, &params) {
                Ok(channel) => channel,
                Err(code) => return self.fail(key, code, events),
            };
            let public_key = encode_key(&channel.hello.client_static);
            // 带了添加码的证明：对上了就不用人工确认，回给它的 ready 里带上本机的证明；不对则结束这次连接，同输错验证码
            let joined = match decode_key(params.get(E2E_JOIN_PROOF)) {
                Ok(proof) => match security.join(&public_key, &channel.binding, &proof) {
                    JoinCheck::Accepted(proof) => Some(proof),
                    JoinCheck::Rejected => {
                        return self.fail(key, E2eErrorCode::PairingMismatch, events);
                    }
                    JoinCheck::NotJoining => None,
                },
                Err(_) => None,
            };
            // hello 里的信任结论可能已过期：reveal 时必须看当前的名单与配对方式，不能凭 hello 时的结论进入就绪。
            // 不要求配对时没配对的设备也直接就绪，但不记进名单、不记最近连接时间，移除记录也留着
            let paired = security.is_trusted(&public_key);
            if paired || !security.pairing_required() {
                if paired {
                    security.seen(&public_key);
                }
                self.set_phase(
                    key,
                    Phase::Ready {
                        public_key,
                        device_id: channel.hello.device_id,
                        device_name: channel.hello.device_name,
                        opener: channel.opener,
                        sealer: channel.sealer,
                    },
                );
                self.emit(key, Body::Message(ready(joined.as_ref())), events);
                return None;
            }
            // hello 时还在名单里、reveal 前却被移除是失败，不能降级成一次新的配对申请。hello 时只因为不要求配对才受信任的，
            // 期间改成了要求配对，照常走配对
            if listed {
                return self.fail(key, E2eErrorCode::DeviceRevoked, events);
            }
            // 本机在它离线时移除过它：告诉它已被移除（手机据此隐藏这台电脑、不再自动连），不弹配对请求。用添加码接进来的
            // 是用户刚刚重新添加的，移除记录作废、不拦它
            if security.take_revocation(&public_key) && joined.is_none() {
                return self.fail(key, E2eErrorCode::DeviceRevoked, events);
            }
            tracing::info!(
                "remote-control: remote device {} completed the handshake; waiting for local approval",
                channel.hello.device_id
            );
            self.next_ticket += 1;
            let ticket = self.next_ticket;
            let cancel = CancellationToken::new();
            let accepts_mismatch = channel
                .hello
                .features
                .iter()
                .any(|feature| feature == E2E_FEATURE_PAIRING_MISMATCH);
            let device_id = channel.hello.device_id;
            let device_name = channel.hello.device_name;
            events.push(ClientEvent::PairingRequested(PairingTicket {
                id: ticket,
                candidate: PairingCandidate {
                    device_id: device_id.clone(),
                    device_name: device_name.clone(),
                    public_key: public_key.clone(),
                    verification_code: channel.verification_code,
                    joined,
                },
                cancel: cancel.clone(),
            }));
            self.set_phase(
                key,
                Phase::AwaitingApproval {
                    public_key,
                    device_id,
                    device_name,
                    opener: channel.opener,
                    sealer: channel.sealer,
                    ticket,
                    cancel,
                    accepts_mismatch,
                },
            );
            return None;
        }
        if is_notification(&message, E2E_MSG) {
            // 等本机确认期间（以及握手没完成时）的业务帧一律拒绝
            let Some(Phase::Ready { opener, .. }) = &mut stream.phase else {
                return self.fail(key, E2eErrorCode::HandshakeFailed, events);
            };
            let opened = opener.open(&params).and_then(|plaintext| {
                let Some(plaintext) = plaintext else {
                    return Ok(None);
                };
                match serde_json::from_slice(&plaintext)? {
                    Value::Object(message) => Ok(Some(message)),
                    _ => anyhow::bail!("not a JSON-RPC message"),
                }
            });
            return match opened {
                Ok(message) => message,
                Err(error) => {
                    tracing::warn!(
                        "remote-control: rejected an encrypted frame from remote client {} ({error})",
                        key.0
                    );
                    self.fail(key, E2eErrorCode::HandshakeFailed, events)
                }
            };
        }
        tracing::warn!(
            "remote-control: rejected a plaintext message from remote client {}: end-to-end encryption is required",
            key.0
        );
        self.fail(key, E2eErrorCode::HandshakeFailed, events)
    }

    fn set_phase(&mut self, key: &StreamKey, phase: Phase) {
        if let Some(stream) = self.streams.get_mut(key) {
            stream.phase = Some(phase);
        }
    }

    /// 告诉手机为什么失败（明文错误码）并关掉这条流，之后这条流上的任何东西都不再信。
    fn fail(
        &mut self,
        key: &StreamKey,
        code: E2eErrorCode,
        events: &mut Vec<ClientEvent>,
    ) -> Option<JsonRpcMessage> {
        if self.streams.contains_key(key) {
            self.emit(key, Body::Plain(error_frame(code)), events);
        }
        self.close_stream(key, events);
        None
    }

    fn emit(&mut self, key: &StreamKey, body: Body, events: &mut Vec<ClientEvent>) {
        let encrypted = self.security.is_some();
        let stream = self
            .streams
            .get_mut(key)
            .expect("emitting on a known stream");
        let body = match body {
            // 加密模式下业务消息只能经就绪的通道发出；没有通道（不该出现）就丢掉，绝不明文发
            Body::Message(message) if encrypted => {
                let Some(Phase::Ready { sealer, .. }) = &mut stream.phase else {
                    tracing::warn!(
                        "remote-control: dropped a message to remote client {}: the encrypted channel is not ready",
                        key.0
                    );
                    return;
                };
                match sealer.seal(Value::Object(message).to_string().as_bytes()) {
                    Ok(frame) => Body::Plain(notification(E2E_MSG, json!(frame))),
                    Err(error) => {
                        // 加密失败（计数器用尽）时这条通道已不可用：明文告诉手机并关掉这条流，不能只丢掉这条消息让手机干等。
                        // 配对批准后的 ready 发不出去时同样如此，名单已经落盘、不回滚，手机下次连上来按已受信任握手
                        tracing::warn!(
                            "remote-control: closing remote client {}: could not encrypt a message ({error})",
                            key.0
                        );
                        self.fail(key, E2eErrorCode::HandshakeFailed, events);
                        return;
                    }
                }
            }
            body => body,
        };
        stream.seq += 1;
        let head = Head {
            client_id: key.0.clone(),
            stream_id: key.1.clone(),
            seq_id: stream.seq,
        };
        let envelopes = match body {
            Body::Pong(status) => vec![ServerEnvelope::new(&head, ServerBody::Pong { status })],
            Body::Message(message) | Body::Plain(message) => {
                server_message_envelopes(&head, message)
            }
        };
        if envelopes.is_empty() {
            tracing::warn!(
                "remote-control: dropped a message to remote client {}: it exceeds the reassembly limit",
                key.0
            );
            // 加密模式下 sealer 的计数器已经前进了，若仅静默丢弃会导致后续所有帧跳号（frame sequence gap）；
            // 明确发 handshakeFailed 结束这条流，让对端重建通道。
            if encrypted {
                self.fail(key, E2eErrorCode::HandshakeFailed, events);
            }
            return;
        }
        stream.unacked.extend(envelopes.iter().cloned());
        if stream.unacked.len() > UNACKED_MAX {
            tracing::warn!(
                "remote-control: closing remote client {}: the server has not acknowledged {UNACKED_MAX} frames",
                key.0
            );
            // 加密模式下先经 sink 直发一条明文 handshakeFailed（不再入 unacked 也不递归进 emit），
            // 让仍然在线的对端立刻感知断连重连，而不是静默删流造成假在线。
            if encrypted && stream.phase.is_some() {
                let notice = ServerEnvelope::new(
                    &head,
                    ServerBody::ServerMessage {
                        message: error_frame(E2eErrorCode::HandshakeFailed),
                    },
                );
                (self.sink)(&notice);
            }
            self.close_stream(key, events);
            return;
        }
        for envelope in &envelopes {
            (self.sink)(envelope);
        }
    }

    fn close_stream(&mut self, key: &StreamKey, events: &mut Vec<ClientEvent>) {
        let Some(stream) = self.streams.remove(key) else {
            return;
        };
        self.chunks.forget(&key.0);
        if self.legacy.get(&key.0) == Some(&key.1) {
            self.legacy.remove(&key.0);
        }
        // 还在等本机确认：撤销请求，界面的确认框随之消失
        if let Some(Phase::AwaitingApproval { cancel, .. }) = &stream.phase {
            cancel.cancel();
        }
        if let Some(conn) = stream.conn {
            self.conns.remove(&conn);
            tracing::info!("remote-control: remote client {} disconnected", key.0);
            events.push(ClientEvent::Closed(conn));
        }
    }
}

enum Body {
    /// 发给 JSON-RPC 连接的消息：加密模式下加密后发出。
    Message(JsonRpcMessage),
    /// 原样发出：握手报文、错误码与已经加密好的帧。
    Plain(JsonRpcMessage),
    Pong(PongStatus),
}

/// 确认到 `(seq, segment)` 为止（含）的帧；不带 segment 的确认整条消息。
fn acknowledge(stream: &mut Stream, seq: u64, segment: Option<u64>) {
    stream.unacked.retain(|envelope| {
        if envelope.seq_id != seq {
            return envelope.seq_id > seq;
        }
        match (segment, &envelope.body) {
            (None, _) => false,
            (Some(segment), ServerBody::ServerMessageChunk { chunk }) => chunk.segment_id > segment,
            (Some(_), _) => false,
        }
    });
}

#[cfg(test)]
mod tests {
    //! 发给手机的消息加密失败，照 0.12 secure-clients.test.ts 的「encryption failures」：只关掉出错的那条流并明文告诉手机
    //! handshakeFailed，其他流照常。Rust 的加密只在计数器用尽时失败，实际碰不到，这里直接构造就绪的流。

    use std::sync::Mutex;

    use super::*;
    use crate::e2e::Direction;

    const KEY: Key = [7; 32];

    /// 流都是直接构造的，加密依赖只用来打开加密模式。
    struct Unused;

    impl StreamSecurity for Unused {
        fn identity(&self) -> Option<Key> {
            None
        }

        fn is_trusted(&self, _public_key: &str) -> bool {
            false
        }

        fn pairing_required(&self) -> bool {
            true
        }

        fn seen(&self, _public_key: &str) {}

        fn take_revocation(&self, _public_key: &str) -> bool {
            false
        }

        fn request_pairing(
            &self,
            _candidate: PairingCandidate,
            _cancel: CancellationToken,
        ) -> BoxFuture<'static, PairingOutcome> {
            unreachable!("no handshake in these tests")
        }
    }

    fn harness() -> (RemoteClients, Arc<Mutex<Vec<ServerEnvelope>>>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink = sent.clone();
        let clients = RemoteClients::new(Some(Arc::new(Unused)), move |envelope| {
            sink.lock().unwrap().push(envelope.clone())
        });
        (clients, sent)
    }

    fn sealer(exhausted: bool) -> FrameSealer {
        if exhausted {
            FrameSealer::exhausted(&KEY, Direction::DesktopToClient)
        } else {
            FrameSealer::new(&KEY, Direction::DesktopToClient)
        }
    }

    fn insert(clients: &mut RemoteClients, client_id: &str, conn: Option<ConnId>, phase: Phase) {
        let key = (client_id.to_owned(), "s1".to_owned());
        if let Some(conn) = conn {
            clients.conns.insert(conn, key.clone());
        }
        clients.streams.insert(
            key,
            Stream {
                conn,
                seq: 0,
                delivered: 0,
                unacked: Vec::new(),
                active_at: 0,
                phase: Some(phase),
            },
        );
    }

    fn ready(public_key: &str, exhausted: bool) -> Phase {
        Phase::Ready {
            public_key: public_key.into(),
            device_id: public_key.into(),
            device_name: public_key.into(),
            opener: FrameOpener::new(&KEY, Direction::ClientToDesktop),
            sealer: sealer(exhausted),
        }
    }

    fn messages_to(sent: &Mutex<Vec<ServerEnvelope>>, client_id: &str) -> Vec<Value> {
        sent.lock()
            .unwrap()
            .iter()
            .filter(|envelope| envelope.client_id == client_id)
            .filter_map(|envelope| match &envelope.body {
                ServerBody::ServerMessage { message } => Some(Value::Object(message.clone())),
                _ => None,
            })
            .collect()
    }

    fn reply() -> JsonRpcMessage {
        json!({ "id": 1, "result": {} })
            .as_object()
            .unwrap()
            .clone()
    }

    fn handshake_failed() -> Value {
        json!({ "method": "e2e/error", "params": { "code": "handshakeFailed" } })
    }

    #[test]
    fn a_reply_that_cannot_be_sealed_closes_only_its_stream() {
        let (mut clients, sent) = harness();
        insert(&mut clients, "c1", Some(1), ready("phone-1", true));
        insert(&mut clients, "c2", Some(2), ready("phone-2", false));

        let events = clients.send(1, reply());
        assert!(matches!(events[..], [ClientEvent::Closed(1)]), "{events:?}");
        assert_eq!(messages_to(&sent, "c1"), [handshake_failed()]);
        assert!(!clients.has_device("phone-1"));

        assert!(clients.send(2, reply()).is_empty());
        let to_other = messages_to(&sent, "c2");
        assert_eq!(to_other.len(), 1);
        assert_eq!(to_other[0]["method"], E2E_MSG);
        assert_eq!(clients.size(), 1);
    }

    #[test]
    fn a_ready_frame_that_cannot_be_sealed_after_approval_closes_the_stream() {
        let (mut clients, sent) = harness();
        insert(
            &mut clients,
            "c1",
            None,
            Phase::AwaitingApproval {
                public_key: "phone-1".into(),
                device_id: "phone-1".into(),
                device_name: "Phone 1".into(),
                opener: FrameOpener::new(&KEY, Direction::ClientToDesktop),
                sealer: sealer(true),
                ticket: 7,
                cancel: CancellationToken::new(),
                accepts_mismatch: false,
            },
        );

        assert!(
            clients
                .pairing_settled(7, PairingOutcome::Approved)
                .is_empty()
        );
        assert_eq!(messages_to(&sent, "c1"), [handshake_failed()]);
        assert!(!clients.has_device("phone-1"));
    }
}
