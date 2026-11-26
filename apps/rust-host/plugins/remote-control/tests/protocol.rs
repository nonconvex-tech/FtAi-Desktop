//! 信封协议 v3 与虚拟客户端，照 0.12 的 protocol.test.ts（用例对照旧版 Rust 的 segment_tests.rs 与 tests.rs）：切片与重组、
//! 只有 initialize 打开客户端、每帧的序号、确认与重连后重发、重复消息去重、代手机探活、断开与空闲关闭。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use ftai_plugin_remote_control::clients::{
    CLIENT_IDLE_MS, ClientEvent, ConnId, RemoteClients, UNACKED_MAX,
};
use ftai_plugin_remote_control::envelope::{
    Assembled, ChunkAssembler, ClientBody, Head, JsonRpcMessage, SEGMENT_MAX_BYTES, ServerBody,
    ServerEnvelope, parse_client_envelope, server_message_envelopes,
};
use serde_json::{Value, json};

fn head() -> Head {
    Head {
        client_id: "c1".into(),
        stream_id: "s1".into(),
        seq_id: 7,
    }
}

fn message(value: Value) -> JsonRpcMessage {
    value.as_object().unwrap().clone()
}

fn chunks_of(envelopes: &[ServerEnvelope]) -> Vec<ftai_plugin_remote_control::envelope::Chunk> {
    envelopes
        .iter()
        .map(|envelope| match &envelope.body {
            ServerBody::ServerMessageChunk { chunk } => chunk.clone(),
            other => panic!("not a chunk: {other:?}"),
        })
        .collect()
}

#[test]
fn small_messages_go_in_one_frame_and_large_ones_split_within_the_frame_limit_and_reassemble() {
    let small = server_message_envelopes(&head(), message(json!({ "id": 1, "result": {} })));
    assert_eq!(small.len(), 1);
    assert_eq!(
        serde_json::to_value(&small[0]).unwrap(),
        json!({ "type": "server_message", "client_id": "c1", "stream_id": "s1", "seq_id": 7, "message": { "id": 1, "result": {} } })
    );

    let large = message(
        json!({ "method": "item/completed", "params": { "output": "x".repeat(400 * 1024) } }),
    );
    let envelopes = server_message_envelopes(&head(), large.clone());
    assert!(envelopes.len() >= 4);
    for envelope in &envelopes {
        assert!(envelope.to_text().len() <= SEGMENT_MAX_BYTES);
        let value = serde_json::to_value(envelope).unwrap();
        assert_eq!(value["type"], "server_message_chunk");
        assert_eq!(value["seq_id"], 7);
        assert_eq!(value["segment_count"], envelopes.len());
    }
    let mut assembler = ChunkAssembler::default();
    let results: Vec<Assembled> = chunks_of(&envelopes)
        .iter()
        .map(|chunk| assembler.accept("c1", 7, chunk))
        .collect();
    assert!(
        results[..results.len() - 1]
            .iter()
            .all(|result| *result == Assembled::Pending)
    );
    assert_eq!(results.last(), Some(&Assembled::Message(large)));
}

#[test]
fn repeated_segments_are_ignored_and_out_of_order_or_changed_metadata_drop_the_whole_message() {
    let chunks = chunks_of(&server_message_envelopes(
        &head(),
        message(json!({ "params": "y".repeat(300 * 1024) })),
    ));
    let mut assembler = ChunkAssembler::default();
    assert_eq!(assembler.accept("c1", 7, &chunks[0]), Assembled::Pending);
    assert_eq!(assembler.accept("c1", 7, &chunks[0]), Assembled::Pending);
    assert_eq!(assembler.accept("c1", 7, &chunks[2]), Assembled::Dropped);
    // 丢掉之后从中间来的片也不认
    assert_eq!(assembler.accept("c1", 7, &chunks[1]), Assembled::Dropped);
    assert_eq!(assembler.accept("c1", 7, &chunks[0]), Assembled::Pending);
    let mut changed = chunks[1].clone();
    changed.message_size_bytes = 1;
    assert_eq!(assembler.accept("c1", 7, &changed), Assembled::Dropped);
}

#[test]
fn parsing_rejects_unknown_types_and_frames_with_missing_or_malformed_fields() {
    let ping = parse_client_envelope(r#"{"type":"ping","client_id":"c","stream_id":"s"}"#).unwrap();
    assert_eq!(
        (ping.client_id.as_str(), ping.stream_id.as_deref()),
        ("c", Some("s"))
    );
    assert_eq!(ping.body, ClientBody::Ping);
    for text in [
        r#"{"type":"ping"}"#,
        r#"{"type":"client_message","client_id":"c"}"#,
        r#"{"type":"surprise","client_id":"c"}"#,
        r#"{"type":"ping","client_id":"c","stream_id":null}"#,
        r#"{"type":"ping","client_id":"c","seq_id":-1}"#,
        r#"{"type":"client_message_chunk","client_id":"c","segment_id":0,"segment_count":1,"message_size_bytes":2,"message_chunk_base64":"e30="}"#,
        "not json",
    ] {
        assert_eq!(parse_client_envelope(text), None, "{text}");
    }
}

/// 虚拟客户端与它发出的帧、交回的客户端变化。
struct Harness {
    clients: RemoteClients,
    sent: Arc<Mutex<Vec<ServerEnvelope>>>,
    opened: Vec<ConnId>,
    received: HashMap<ConnId, Vec<Value>>,
    closed: HashSet<ConnId>,
    now: u64,
}

impl Harness {
    fn new() -> Harness {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink = sent.clone();
        Harness {
            clients: RemoteClients::new(None, move |envelope| {
                sink.lock().unwrap().push(envelope.clone())
            }),
            sent,
            opened: Vec::new(),
            received: HashMap::new(),
            closed: HashSet::new(),
            now: 1_000,
        }
    }

    fn apply(&mut self, events: Vec<ClientEvent>) {
        for event in events {
            match event {
                ClientEvent::Opened(conn) => self.opened.push(conn),
                ClientEvent::Received(conn, message) => self
                    .received
                    .entry(conn)
                    .or_default()
                    .push(Value::Object(message)),
                ClientEvent::Closed(conn) => {
                    self.closed.insert(conn);
                }
                // 不加密的传输层不会请本机确认
                ClientEvent::PairingRequested(_) => unreachable!(),
            }
        }
    }

    /// 服务端转来一帧（默认来自 phone 的 stream 流）。
    fn envelope(&mut self, fields: Value) {
        let mut frame = json!({ "client_id": "phone", "stream_id": "stream" });
        frame
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let envelope = parse_client_envelope(&frame.to_string()).expect("a valid frame");
        let events = self.clients.handle(envelope, self.now);
        self.apply(events);
    }

    fn send(&mut self, conn: ConnId, value: Value) {
        let events = self.clients.send(conn, message(value));
        self.apply(events);
    }

    fn sent(&self) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .map(|envelope| serde_json::to_value(envelope).unwrap())
            .collect()
    }
}

fn initialize() -> Value {
    json!({ "id": 1, "method": "initialize", "params": {} })
}

#[test]
fn only_initialize_opens_a_client_and_later_messages_are_delivered_once_in_order() {
    let mut h = Harness::new();
    h.envelope(json!({ "type": "client_message", "seq_id": 1, "message": { "id": 0, "method": "thread/start" } }));
    assert!(h.opened.is_empty());
    h.envelope(json!({ "type": "client_message", "seq_id": 2, "message": initialize() }));
    h.envelope(
        json!({ "type": "client_message", "seq_id": 3, "message": { "method": "initialized" } }),
    );
    h.envelope(
        json!({ "type": "client_message", "seq_id": 3, "message": { "method": "initialized" } }),
    );
    assert_eq!(h.opened.len(), 1);
    assert_eq!(
        h.received[&h.opened[0]],
        [initialize(), json!({ "method": "initialized" })]
    );
}

#[test]
fn frames_carry_increasing_seqs_and_unacknowledged_ones_are_resent_in_order_after_reconnecting() {
    let mut h = Harness::new();
    h.envelope(json!({ "type": "client_message", "seq_id": 1, "message": initialize() }));
    let conn = h.opened[0];
    h.send(conn, json!({ "id": 1, "result": {} }));
    h.send(conn, json!({ "method": "turn/started", "params": {} }));
    h.send(conn, json!({ "method": "turn/completed", "params": {} }));
    let sent = h.sent();
    assert_eq!(
        sent.iter()
            .map(|frame| frame["seq_id"].clone())
            .collect::<Vec<_>>(),
        [1, 2, 3]
    );
    assert_eq!(sent[0]["type"], "server_message");
    assert_eq!(
        (sent[0]["client_id"].as_str(), sent[0]["stream_id"].as_str()),
        (Some("phone"), Some("stream"))
    );

    h.envelope(json!({ "type": "ack", "seq_id": 2 }));
    h.sent.lock().unwrap().clear();
    h.clients.resend();
    assert_eq!(
        h.sent()
            .iter()
            .map(|frame| frame["seq_id"].clone())
            .collect::<Vec<_>>(),
        [3]
    );
}

#[test]
fn pings_are_answered_active_for_open_clients_and_unknown_otherwise_and_pongs_take_a_seq() {
    let mut h = Harness::new();
    h.envelope(json!({ "type": "ping", "client_id": "stranger", "stream_id": "x" }));
    assert_eq!(
        h.sent().last().unwrap(),
        &json!({ "type": "pong", "status": "unknown", "client_id": "stranger", "stream_id": "x", "seq_id": 1 })
    );
    h.envelope(json!({ "type": "client_message", "seq_id": 1, "message": initialize() }));
    h.envelope(json!({ "type": "ping" }));
    assert_eq!(
        h.sent().last().unwrap(),
        &json!({ "type": "pong", "status": "active", "client_id": "phone", "stream_id": "stream", "seq_id": 1 })
    );
}

#[test]
fn initializing_again_closes_the_old_connection_and_its_later_messages_are_not_sent() {
    let mut h = Harness::new();
    h.envelope(json!({ "type": "client_message", "seq_id": 1, "message": initialize() }));
    h.envelope(json!({ "type": "client_message", "seq_id": 2, "message": initialize() }));
    let (old, new) = (h.opened[0], h.opened[1]);
    assert!(h.closed.contains(&old) && !h.closed.contains(&new));
    h.send(old, json!({ "method": "stale", "params": {} }));
    assert!(h.sent().is_empty());
    h.send(new, json!({ "method": "fresh", "params": {} }));
    assert_eq!(h.sent().len(), 1);
}

#[test]
fn a_client_closes_on_client_closed_or_after_ten_minutes_without_frames() {
    let mut h = Harness::new();
    h.envelope(json!({ "type": "client_message", "seq_id": 1, "message": initialize() }));
    h.envelope(json!({ "type": "client_message", "client_id": "other", "stream_id": "o", "seq_id": 1, "message": initialize() }));
    h.envelope(json!({ "type": "client_closed" }));
    let (phone, other) = (h.opened[0], h.opened[1]);
    assert!(h.closed.contains(&phone) && !h.closed.contains(&other));

    h.now += CLIENT_IDLE_MS - 1;
    let events = h.clients.sweep(h.now);
    h.apply(events);
    assert!(!h.closed.contains(&other));
    h.now += 2;
    let events = h.clients.sweep(h.now);
    h.apply(events);
    assert!(h.closed.contains(&other));
    assert_eq!(h.clients.size(), 0);
}

#[test]
fn a_chunked_initialize_opens_a_client_and_the_latest_cursor_is_kept() {
    let mut h = Harness::new();
    let head = Head {
        client_id: "phone".into(),
        stream_id: "stream".into(),
        seq_id: 1,
    };
    let initialize = message(
        json!({ "id": 1, "method": "initialize", "params": { "pad": "z".repeat(200 * 1024) } }),
    );
    for envelope in server_message_envelopes(&head, initialize) {
        let mut frame = serde_json::to_value(&envelope).unwrap();
        frame["type"] = "client_message_chunk".into();
        frame["cursor"] = "c-1".into();
        let events = h
            .clients
            .handle(parse_client_envelope(&frame.to_string()).unwrap(), h.now);
        h.apply(events);
    }
    assert_eq!(h.opened.len(), 1);
    assert_eq!(h.clients.cursor(), Some("c-1"));
}

#[test]
fn a_client_whose_frames_the_server_never_acknowledges_is_closed() {
    let mut h = Harness::new();
    h.envelope(json!({ "type": "client_message", "seq_id": 1, "message": initialize() }));
    let conn = h.opened[0];
    for index in 0..UNACKED_MAX {
        h.send(
            conn,
            json!({ "method": "tick", "params": { "index": index } }),
        );
    }
    assert!(!h.closed.contains(&conn));
    h.send(conn, json!({ "method": "tick", "params": {} }));
    assert!(h.closed.contains(&conn));
    assert_eq!(h.sent().len(), UNACKED_MAX);
}
