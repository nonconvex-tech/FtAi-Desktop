//! 集线器：长连接上的虚拟客户端、每个客户端的 JSON-RPC 连接、被手机端看着的会话，以及发给手机的审批与提问，
//! 对应 0.12 的 clients.ts、rpc.ts 的连接部分、desktop.ts 的 watched 与 index.ts 的审批提问接线。
//!
//! 并发：这些状态都在一把锁里，锁里只做同步的协议处理，发帧是把帧推给长连接的发送队列（不阻塞）。手机端的请求要等宿主的
//! 操作，在锁外的任务里执行（[`Desktop::spawn`]），完成后再取锁回复；交给核心的答复也在锁外。锁里只回调
//! [`Desktop::watch_seed`] 与 [`StreamSecurity`] 的同步方法，它们不回头调用这里。
//!
//! 配对（端到端加密见 [`crate::clients`]）：没配对的设备握手完成后，在锁外经 [`StreamSecurity::request_pairing`] 请本机确认，
//! 等结论的任务同样随插件撤销；结论回来时再取锁交给虚拟客户端，流已关掉或重新握手时作废。
//!
//! 审批与提问（同 0.12「手机与桌面同时问，先答为准」）：
//! - 核心的 `interactions.watch` 推来审批或提问时，会话正被手机看着、在一轮之中，就同时发给看着它的每台手机。
//! - 手机答了就交给核心（[`Desktop::respond`] / [`Desktop::answer`]）；核心的挂起表先到先得，后答的被忽略。
//!   一台手机答了就撤回其余手机的（它们收到 `serverRequest/resolved`）。
//! - 核心撤回（轮次取消等，`resolved`）或会话日志里这次调用已有结论（界面先答了：`approval/decided`、`tool/result`）时，
//!   撤回所有手机的。
//! - 手机断开或回了错误只是这台手机退出，不算结论。
//!
//! 虚拟的宿主协议连接（`host/open`、`host/frame`，见 [`crate::rpc`]）：每条 JSON-RPC 连接至多一条，由宿主协议的分发器
//! 按控制端服务（`ftai_remote::serve`，只能调放开的方法）。手机发来的帧在锁里交给它的发送队列（不阻塞）；它的回帧由一个
//! 转发任务取锁发回这条连接。JSON-RPC 连接关掉时发送队列随之丢掉，分发器结束、进行中的调用与流都中止。再开一条时换代，
//! 旧连接晚到的回帧按代号丢掉，不会和新连接的请求 id 混在一起。
//!
//! 控制端打开着的会话（界面上「打开着」的标记，项目规格文档「状态优先级与宿主已读算法」）：旧协议是 `thread/start`、
//! `thread/resume` 过的会话（`watching`，旧协议没有离开会话的帧，连接断开才移除）；虚拟宿主协议连接上是订阅着
//! `session.follow` 的会话。后者在搬帧时认出来：请求发出时登记，回帧里这个请求的结果或错误（流结束）、控制端的取消、
//! 虚拟连接换代或连接关掉时移除。只看帧的外形，不解释别的方法。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use futures::future::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::{Notify, mpsc, oneshot, watch};

use ftai_agent::interactions::{Answer, InteractionItem, Outcome, Question};
use serde::Serialize;
use serde_json::{Map, Value, json};
use ts_rs::TS;

use crate::clients::{
    ClientEvent, ConnId, PairingTicket, RemoteClients, StreamSecurity, UNACKED_MAX,
};
use crate::envelope::{
    ClientBody, ClientEnvelope, JsonRpcMessage, SEGMENT_TARGET_BYTES, ServerEnvelope,
};
use crate::interactions::{
    PhoneRequest, approval_outcome_of, approval_request_of, question_answer_of, question_request_of,
};
use crate::pairing::PairingOutcome;
use crate::peer::consumer::{Disconnected, PeerChannel, PeerConsumer};
use crate::peer::wire;
use crate::rpc::{
    Desktop, PostDispatch, RPC_INTERNAL_ERROR, RPC_INVALID_REQUEST, RPC_METHOD_NOT_FOUND, RpcError,
    dispatch_rpc,
};
use crate::service::now_millis;
use crate::translate::{SessionNotifier, ToolCall};

/// 此刻正连在本机上的一条控制端连接（手机小程序或另一台桌面端）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteActiveConnection")]
pub struct ActiveConnection {
    /// 本次连接标识（`ftaiRemoteControl.disconnectConnection` 用）。
    pub connection_id: u64,
    pub device_id: String,
    pub device_name: String,
    /// 对端在 `initialize` 里报的客户端名称（如 `FtAi Desktop`、小程序名）。
    pub client_name: Option<String>,
    /// 对端在 `initialize` 里报的客户端版本。
    pub client_version: Option<String>,
    /// 此刻是否在已配对名单内；关掉配对确认时临时连入的设备为 false。
    pub trusted: bool,
    /// 建立连接的毫秒时间戳。
    pub connected_at: u64,
    /// 最近一次收到消息的毫秒时间戳。
    pub last_active_at: u64,
    /// 这条连接当前正在查看或订阅的会话数。
    pub active_session_count: u32,
}

/// 一个打开了的客户端的 JSON-RPC 连接。
#[derive(Default)]
struct Connection {
    /// 这条连接看着的会话（`thread/start`、`thread/resume` 过的）。
    watching: HashSet<String>,
    /// 发给对方、还在等答复的请求。审批、提问与跨端工具的调用共用一套请求 id。
    pending: HashMap<u64, Waiting>,
    next_request: u64,
    /// 虚拟的宿主协议连接：代号与它的发送队列（`host/open` 开出）。
    host: Option<(u64, mpsc::UnboundedSender<String>)>,
    /// 虚拟连接上进行中的 `session.follow`：请求 id（JSON 原文）→ 会话。随虚拟连接换代清空。
    following: HashMap<String, String>,
    /// 在答的那次 `initialize`：答完（发出应答，或这次请求没了）时发送端丢掉。
    initializing: Option<watch::Receiver<()>>,
    /// `initialize` 里对方报的客户端名与版本。
    client_name: Option<String>,
    client_version: Option<String>,
    /// 建立连接与最近活跃的墙钟毫秒时间戳。
    connected_at: u64,
    last_active_at: u64,
}

/// 一个还在等对方答复的请求。
enum Waiting {
    /// 核心的审批或提问 id。
    Interaction(String),
    /// 跨端工具的一次调用：把应答交给它；连接关掉时随连接丢掉，调用方据此知道断了。
    PeerCall(oneshot::Sender<Value>),
}

/// 控制端订阅会话事件流的方法：订阅着就算打开着这个会话。
const FOLLOW: &str = "session.follow";

const INITIALIZE: &str = "initialize";

/// 手机与桌面之间搬宿主协议帧的通知。
const HOST_FRAME: &str = "host/frame";

/// 控制端空闲保活通知：刷新传输层 `active_at` 避免 10 分钟空闲清理，但不计入界面展示的「最近活跃」时间。
pub(crate) const HOST_KEEPALIVE: &str = "host/keepalive";

/// 虚拟宿主连接发帧的高水位：未确认帧达到它时暂停从 `replies` 拉取，等中转 `ack` 把水位降下来再继续，
/// 避免 `session.follow` 补放长会话等突发流量在几毫秒内撞穿 `UNACKED_MAX` 被误杀。
const HOST_UNACKED_HIGH_WATER: usize = UNACKED_MAX / 2;

/// 一个被手机端看着的会话。
struct Watched {
    notifier: SessionNotifier,
    connections: BTreeSet<ConnId>,
    /// 已经过了一遍的最后一个事件的 seq：会话事件经分发任务排队到达，开始看之前已落盘的可能晚到，按 seq 跳过。
    through: i64,
}

enum AskedKind {
    Approval,
    Question(Vec<Question>),
}

/// 一次发给了手机的审批或提问。
struct Asked {
    session_id: String,
    call_id: String,
    kind: AskedKind,
    request: PhoneRequest,
    /// 还在等的手机：连接与发给它的请求 id。
    phones: Vec<(ConnId, u64)>,
}

/// 交给核心的答复。
enum CoreAnswer {
    Respond(String, Outcome),
    Answer(String, Option<Vec<Answer>>),
}

/// 手机端的一个请求。
struct Request {
    conn: ConnId,
    id: Value,
    method: String,
    params: Map<String, Value>,
    /// 是 `initialize` 时：答完之前一直拿着，见 [`Hub::initialized`]。
    initializing: Option<watch::Sender<()>>,
}

/// 放开锁之后要做的事。
#[derive(Default)]
struct After {
    requests: Vec<Request>,
    answers: Vec<CoreAnswer>,
    /// 要请本机确认的设备。
    pairings: Vec<PairingTicket>,
    watched_changed: bool,
    /// 未确认帧水位下降或连接关闭时唤醒等待背压的虚拟宿主转发任务。
    notify_unacked: bool,
}

struct State {
    clients: RemoteClients,
    connections: HashMap<ConnId, Connection>,
    watched: HashMap<String, Watched>,
    asked: HashMap<String, Asked>,
    /// 虚拟宿主协议连接的上一个代号。
    host_generation: u64,
    /// 控制端共享来的工具；只在锁里通知它，免得同步与断开、解除配对交错。
    peer: Option<Arc<PeerConsumer>>,
}

pub struct Hub<D: Desktop> {
    desktop: Arc<D>,
    security: Option<Arc<dyn StreamSecurity>>,
    started: tokio::time::Instant,
    started_wall_ms: u64,
    state: Mutex<State>,
    /// 中转 `ack` 释放未确认窗口或连接关闭/换代时通知背压中的虚拟宿主转发任务。
    unacked_notify: Arc<Notify>,
}

impl<D: Desktop> Drop for Hub<D> {
    fn drop(&mut self) {
        // 集线器撤销时唤醒可能停在背压等待里的转发任务，让它们看到 Weak 失效并尽快退出。
        self.unacked_notify.notify_waiters();
    }
}

fn notification(method: &str, params: Value) -> JsonRpcMessage {
    let Value::Object(message) = json!({ "method": method, "params": params }) else {
        unreachable!()
    };
    message
}

impl State {
    fn apply(&mut self, events: Vec<ClientEvent>, after: &mut After) {
        for event in events {
            match event {
                ClientEvent::Opened(conn) => {
                    let now = now_millis();
                    self.connections.insert(
                        conn,
                        Connection {
                            connected_at: now,
                            last_active_at: now,
                            ..Connection::default()
                        },
                    );
                    after.watched_changed = true;
                }
                ClientEvent::Received(conn, message) => {
                    let is_keepalive = message.get("method").and_then(Value::as_str)
                        == Some(HOST_KEEPALIVE)
                        && !message.contains_key("id");
                    if !is_keepalive && let Some(connection) = self.connections.get_mut(&conn) {
                        connection.last_active_at = now_millis();
                    }
                    self.receive(conn, message, after);
                }
                ClientEvent::Closed(conn) => self.close(conn, after),
                ClientEvent::PairingRequested(ticket) => after.pairings.push(ticket),
            }
        }
    }

    fn send(&mut self, conn: ConnId, message: JsonRpcMessage, after: &mut After) {
        let events = self.clients.send(conn, message);
        self.apply(events, after);
    }

    fn receive(&mut self, conn: ConnId, message: JsonRpcMessage, after: &mut After) {
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            // 没有 id 的是通知：宿主协议的帧交给虚拟连接，其余（`initialized` 等）桌面端不需要处理
            if let Some(id) = message.get("id") {
                let params = match message.get("params") {
                    Some(Value::Object(params)) => params.clone(),
                    _ => Map::new(),
                };
                // 各请求各起任务，先收到的不一定先答完：收到时就登记，后到的请求才等得到它
                let initializing = (method == INITIALIZE).then(|| {
                    let (answering, answered) = watch::channel(());
                    if let Some(connection) = self.connections.get_mut(&conn) {
                        connection.initializing = Some(answered);
                    }
                    answering
                });
                after.requests.push(Request {
                    conn,
                    id: id.clone(),
                    method: method.to_owned(),
                    params,
                    initializing,
                });
            } else if method == HOST_FRAME {
                self.host_frame(conn, &message, after);
            } else if method == wire::SYNC {
                self.peer_sync(conn, message);
            }
            return;
        }
        if let Some(request) = message.get("id").and_then(Value::as_u64) {
            self.settle(conn, request, &message, after);
        }
    }

    /// 控制端此刻共享的能力。对方的身份取握手验证过的，不信消息里自报的。
    fn peer_sync(&self, conn: ConnId, mut message: JsonRpcMessage) {
        let (Some(consumer), Some(peer)) = (&self.peer, self.clients.peer_of(conn)) else {
            return;
        };
        let params = message.remove("params").unwrap_or_default();
        match serde_json::from_value::<wire::Sync>(params) {
            Ok(sync) => consumer.sync(&peer, conn, sync.capabilities),
            Err(error) => {
                tracing::warn!("remote-control: ignored malformed shared capabilities: {error}")
            }
        }
    }

    /// 手机发来的一帧宿主协议，交给这条连接的虚拟连接；还没 `host/open` 时丢掉。顺带登记、移除它订阅着的会话。
    fn host_frame(&mut self, conn: ConnId, message: &JsonRpcMessage, after: &mut After) {
        let connection = self.connections.get_mut(&conn);
        match (
            connection,
            message.get("params").and_then(|params| params.get("frame")),
        ) {
            (Some(connection), Some(frame)) if connection.host.is_some() => {
                if let Some((_, host)) = &connection.host {
                    let _ = host.send(frame.to_string());
                }
                if let Some(id) = frame.get("cancel") {
                    after.watched_changed |= connection.following.remove(&id.to_string()).is_some();
                } else if frame.get("method").and_then(Value::as_str) == Some(FOLLOW) {
                    let session = frame
                        .get("params")
                        .and_then(|params| params.get("sessionId"))
                        .and_then(Value::as_str);
                    if let (Some(id), Some(session)) = (frame.get("id"), session) {
                        connection
                            .following
                            .insert(id.to_string(), session.to_owned());
                        after.watched_changed = true;
                    }
                }
            }
            _ => tracing::warn!(
                "remote-control: dropped a host frame outside an open host connection"
            ),
        }
    }

    /// 虚拟连接的一帧回帧：某个请求有了结果或错误就结束了，它若是 `session.follow` 就不再算订阅着。
    fn host_reply(&mut self, conn: ConnId, frame: &Value, after: &mut After) {
        if frame.get("result").is_none() && frame.get("error").is_none() {
            return;
        }
        let (Some(connection), Some(id)) = (self.connections.get_mut(&conn), frame.get("id"))
        else {
            return;
        };
        after.watched_changed |= connection.following.remove(&id.to_string()).is_some();
    }

    /// 手机答复了桌面端的请求。
    fn settle(&mut self, conn: ConnId, request: u64, message: &JsonRpcMessage, after: &mut After) {
        let id = match self
            .connections
            .get_mut(&conn)
            .and_then(|connection| connection.pending.remove(&request))
        {
            Some(Waiting::Interaction(id)) => id,
            Some(Waiting::PeerCall(reply)) => {
                let _ = reply.send(Value::Object(message.clone()));
                return;
            }
            None => return,
        };
        let Some(asked) = self.asked.get_mut(&id) else {
            return;
        };
        asked.phones.retain(|phone| *phone != (conn, request));
        if message.contains_key("error") {
            tracing::warn!(
                "remote-control: remote client answered with an error: {}",
                message["error"]
            );
            return;
        }
        let result = message.get("result").unwrap_or(&Value::Null);
        after.answers.push(match &asked.kind {
            AskedKind::Approval => CoreAnswer::Respond(id.clone(), approval_outcome_of(result)),
            AskedKind::Question(questions) => {
                CoreAnswer::Answer(id.clone(), question_answer_of(questions, result))
            }
        });
        self.withdraw(&id, after);
    }

    /// 撤回还在等的手机端请求。
    fn withdraw(&mut self, id: &str, after: &mut After) {
        let Some(asked) = self.asked.remove(id) else {
            return;
        };
        for (conn, request) in asked.phones {
            let waiting = self
                .connections
                .get_mut(&conn)
                .is_some_and(|connection| connection.pending.remove(&request).is_some());
            if waiting {
                let params = json!({ "threadId": asked.session_id, "requestId": request });
                self.send(conn, notification("serverRequest/resolved", params), after);
            }
        }
    }

    fn close(&mut self, conn: ConnId, after: &mut After) {
        let Some(connection) = self.connections.remove(&conn) else {
            return;
        };
        if let Some(consumer) = &self.peer {
            consumer.offline(conn);
        }
        // 活跃连接列表减少，通知界面刷新状态快照，并唤醒可能停在背压等待里的转发任务。
        after.watched_changed = true;
        after.notify_unacked = true;
        for session_id in connection.watching {
            if let Some(watched) = self.watched.get_mut(&session_id) {
                watched.connections.remove(&conn);
                if watched.connections.is_empty() {
                    self.watched.remove(&session_id);
                    // 已无任何远程端监听该会话：清理其挂起审批/提问记录，避免退订期间桌面处理完后
                    // 下次重连被 Hub::watch 误当成未解决请求幽灵重放（重连时会从核心实时拉取）。
                    self.asked.retain(|_, asked| asked.session_id != session_id);
                }
            }
            after.watched_changed = true;
        }
        for (request, waiting) in connection.pending {
            if let Waiting::Interaction(id) = waiting
                && let Some(asked) = self.asked.get_mut(&id)
            {
                asked.phones.retain(|phone| *phone != (conn, request));
            }
        }
    }

    /// 控制端主动解绑之后关掉它的流，也不再留着它共享来的工具。
    fn close_after_unpair(&mut self, caller: ConnId, public_key: Option<&str>, after: &mut After) {
        let events = self.clients.close_after_unpair(caller, public_key);
        self.apply(events, after);
        if let (Some(consumer), Some(public_key)) = (&self.peer, public_key) {
            consumer.forget(public_key);
        }
    }

    /// 把一条审批或提问请求发给指定的一台连接（已发过则跳过）。
    fn deliver_asked(&mut self, conn: ConnId, id: &str, after: &mut After) {
        let Some(asked) = self.asked.get(id) else {
            return;
        };
        if asked.phones.iter().any(|(c, _)| *c == conn) {
            return;
        }
        let Some(connection) = self.connections.get_mut(&conn) else {
            return;
        };
        connection.next_request += 1;
        let request_id = connection.next_request;
        connection
            .pending
            .insert(request_id, Waiting::Interaction(id.to_owned()));
        let Some(asked) = self.asked.get_mut(id) else {
            return;
        };
        asked.phones.push((conn, request_id));
        let Value::Object(message) = json!({
            "id": request_id,
            "method": asked.request.method,
            "params": asked.request.params,
        }) else {
            unreachable!()
        };
        self.send(conn, message, after);
    }

    /// 登记一次审批或提问并推给看着这个会话的每台手机。
    fn ask(
        &mut self,
        id: &str,
        session_id: &str,
        call_id: &str,
        kind: AskedKind,
        request: PhoneRequest,
        after: &mut After,
    ) {
        let conns: Vec<ConnId> = self
            .watched
            .get(session_id)
            .map(|watched| watched.connections.iter().copied().collect())
            .unwrap_or_default();
        self.asked.entry(id.to_owned()).or_insert_with(|| Asked {
            session_id: session_id.to_owned(),
            call_id: call_id.to_owned(),
            kind,
            request,
            phones: Vec::new(),
        });
        for conn in conns {
            self.deliver_asked(conn, id, after);
        }
    }
}

impl<D: Desktop> Hub<D> {
    /// `security` 是端到端加密的身份与配对（插件里总是给出；为 None 时手机端收发明文，只给测试协议之上的部分用）。
    /// `sink` 把一帧交给长连接（不阻塞，不回头调用这里）。
    pub fn new(
        desktop: Arc<D>,
        security: Option<Arc<dyn StreamSecurity>>,
        sink: impl Fn(&ServerEnvelope) + Send + 'static,
    ) -> Arc<Hub<D>> {
        let peer = desktop.peer_tools();
        Arc::new(Hub {
            desktop,
            security: security.clone(),
            started: tokio::time::Instant::now(),
            started_wall_ms: now_millis(),
            state: Mutex::new(State {
                clients: RemoteClients::new(security, sink),
                connections: HashMap::new(),
                watched: HashMap::new(),
                asked: HashMap::new(),
                host_generation: 0,
                peer,
            }),
            unacked_notify: Arc::new(Notify::new()),
        })
    }

    pub fn desktop(&self) -> &D {
        &self.desktop
    }

    fn now(&self) -> u64 {
        // macOS 上 Instant 走 CLOCK_UPTIME_RAW，合盖休眠期间会暂停；
        // 与墙钟经过时间取较大值，既兼容测试里的 tokio::time::advance，
        // 也能在电脑休眠唤醒后立刻清理已过期的僵尸连接。
        let monotonic = self.started.elapsed().as_millis() as u64;
        let wall = now_millis().saturating_sub(self.started_wall_ms);
        monotonic.max(wall)
    }

    fn with_state(self: &Arc<Self>, work: impl FnOnce(&mut State, &mut After)) {
        let mut after = After::default();
        work(&mut self.state.lock(), &mut after);
        self.finish(after);
    }

    fn finish(self: &Arc<Self>, after: After) {
        for request in after.requests {
            let hub = self.clone();
            self.desktop
                .spawn(Box::pin(async move { hub.answer(request).await }));
        }
        for answer in after.answers {
            match answer {
                CoreAnswer::Respond(id, outcome) => self.desktop.respond(&id, outcome),
                CoreAnswer::Answer(id, answers) => self.desktop.answer(&id, answers),
            };
        }
        if after.notify_unacked {
            self.unacked_notify.notify_waiters();
        }
        if after.watched_changed {
            self.desktop.watched_changed();
        }
        for ticket in after.pairings {
            let Some(security) = &self.security else {
                continue;
            };
            // 请求在这里就登记（界面随即看到），等结论的任务不让集线器多活：插件撤销后结论无处可交
            let asking = security.request_pairing(ticket.candidate, ticket.cancel);
            let hub = Arc::downgrade(self);
            self.desktop.spawn(Box::pin(async move {
                let outcome = asking.await;
                if let Some(hub) = hub.upgrade() {
                    hub.with_state(|state, after| {
                        let mut events = state.clients.pairing_settled(ticket.id, outcome);
                        // 用添加码接进来的设备若是换了密钥重新添加的，旧密钥已不在名单里：断开还用着旧密钥的流
                        if matches!(outcome, PairingOutcome::Joined(_))
                            && let Some(security) = &hub.security
                            && security.pairing_required()
                        {
                            events.extend(
                                state
                                    .clients
                                    .close_unpaired(|public_key| security.is_trusted(public_key)),
                            );
                        }
                        state.apply(events, after);
                    });
                }
            }));
        }
    }

    /// 执行手机端的一个请求并回复；连接已经关掉时不回。
    /// 对 `thread/start` / `thread/resume` 先发回包再在同一把锁内登记监听并重放挂起交互，
    /// 保证客户端一定先收到成功响应、再收到重放的审批/提问请求，避免因帧序倒置再次回 `-32601`。
    async fn answer(
        self: Arc<Self>,
        Request {
            conn,
            id,
            method,
            params,
            // 应答发出之后（函数结束时）才丢掉
            initializing: _initializing,
        }: Request,
    ) {
        let (reply, post) = match dispatch_rpc(&self, conn, &method, &params).await {
            Ok((result, post)) => (json!({ "id": id, "result": result }), post),
            Err(error) => {
                if error.code == RPC_INTERNAL_ERROR {
                    tracing::warn!("remote-control: {method} failed: {}", error.message);
                }
                (
                    json!({ "id": id, "error": { "code": error.code, "message": error.message } }),
                    None,
                )
            }
        };
        let Value::Object(reply) = reply else {
            unreachable!()
        };
        self.with_state(|state, after| {
            let connected = state.connections.contains_key(&conn);
            if connected {
                state.send(conn, reply, after);
            }
            match post {
                Some(PostDispatch::WatchSession(session_id)) if connected => {
                    self.watch_locked(state, after, conn, &session_id);
                }
                // 对方可能发完解绑就断开：连接不在了也要照样收尾
                Some(PostDispatch::CloseUnpaired(public_key)) => {
                    state.close_after_unpair(conn, public_key.as_deref(), after);
                }
                _ => {}
            }
        });
    }

    /// 服务端转来的一帧。
    pub fn envelope(self: &Arc<Self>, envelope: ClientEnvelope) {
        let now = self.now();
        let is_ack = matches!(envelope.body, ClientBody::Ack { .. });
        self.with_state(|state, after| {
            let events = state.clients.handle(envelope, now);
            if is_ack {
                after.notify_unacked = true;
            }
            state.apply(events, after);
        });
    }

    /// 长连接（重新）连上：重发没确认的帧。
    pub fn resend(&self) {
        self.state.lock().clients.resend();
    }

    /// 关掉空闲的客户端。
    pub fn sweep(self: &Arc<Self>) {
        let now = self.now();
        self.with_state(|state, after| {
            let events = state.clients.sweep(now);
            state.apply(events, after);
        });
    }

    /// 断开某台设备（长期公钥的 base64）的所有流：本机移除了它，或同一设备换了密钥。
    pub fn disconnect_device(self: &Arc<Self>, public_key: &str) {
        self.with_state(|state, after| {
            let events = state.clients.disconnect_device(public_key);
            state.apply(events, after);
            if let Some(consumer) = &state.peer {
                consumer.forget(public_key);
            }
        });
    }

    /// 主动断开某条活跃连接（不撤销永久配对）；返回是否命中了当前在线连接。
    pub fn disconnect_connection(self: &Arc<Self>, conn: ConnId) -> bool {
        let mut closed = false;
        self.with_state(|state, after| {
            let events = state.clients.disconnect_connection(conn);
            closed = !events.is_empty();
            state.apply(events, after);
        });
        closed
    }

    /// 控制端主动解绑后关闭连接（供 `rpc::dispatch` 单测入口使用）。
    pub fn close_after_unpair(self: &Arc<Self>, caller: ConnId, public_key: Option<&str>) {
        self.with_state(|state, after| state.close_after_unpair(caller, public_key, after));
    }

    /// 控制端主动删除这台被控端：解除该连接所属长期公钥的配对登记，返回该公钥供发完回包后断流。
    pub async fn unpair_caller(self: &Arc<Self>, conn: ConnId) -> Result<Option<String>, RpcError> {
        let public_key = self.state.lock().clients.device_of(conn);
        if let (Some(security), Some(public_key)) = (&self.security, &public_key) {
            security
                .unpair_device(public_key)
                .await
                .map_err(|error| RpcError::internal(error.to_string()))?;
        }
        Ok(public_key)
    }

    /// 等这条连接在答的 `initialize` 答完；没有时立即返回。
    pub(crate) async fn initialized(&self, conn: ConnId) {
        let answered = {
            let state = self.state.lock();
            let connection = state.connections.get(&conn);
            connection.and_then(|connection| connection.initializing.clone())
        };
        if let Some(mut answered) = answered {
            // 从不发送：等到的总是发送端丢掉
            let _ = answered.changed().await;
        }
    }

    /// 记录对端在 `initialize` 里报的客户端名称与版本，并触发状态快照刷新。
    pub fn set_client_info(
        self: &Arc<Self>,
        conn: ConnId,
        client_name: Option<String>,
        client_version: Option<String>,
    ) {
        self.with_state(|state, after| {
            if let Some(connection) = state.connections.get_mut(&conn) {
                if connection.client_name != client_name
                    || connection.client_version != client_version
                {
                    connection.client_name = client_name;
                    connection.client_version = client_version;
                    after.watched_changed = true;
                }
            }
        });
    }

    /// 汇总此刻所有活跃的控制端连接（按连接建立顺序排列），供本机界面展示与管理。
    pub fn active_connections(&self, is_trusted: impl Fn(&str) -> bool) -> Vec<ActiveConnection> {
        let state = self.state.lock();
        let mut list: Vec<ActiveConnection> = state
            .connections
            .iter()
            .map(|(&conn, connection)| {
                let peer = state.clients.peer_of(conn);
                let sessions: HashSet<&str> = connection
                    .watching
                    .iter()
                    .map(String::as_str)
                    .chain(connection.following.values().map(String::as_str))
                    .collect();
                let (device_id, device_name, trusted) = match peer {
                    Some(peer) => {
                        let trusted = is_trusted(&peer.public_key);
                        (peer.device_id, peer.device_name, trusted)
                    }
                    None => (String::new(), String::new(), false),
                };
                ActiveConnection {
                    connection_id: conn,
                    device_id,
                    device_name,
                    client_name: connection.client_name.clone(),
                    client_version: connection.client_version.clone(),
                    trusted,
                    connected_at: connection.connected_at,
                    last_active_at: connection.last_active_at,
                    active_session_count: sessions.len() as u32,
                }
            })
            .collect();
        list.sort_by_key(|item| item.connection_id);
        list
    }

    /// 断开已就绪、却不在已配对名单里的设备（本机改成了要配对，见 [`RemoteClients::close_unpaired`]）。`is_paired` 在锁里调用。
    pub fn close_unpaired(self: &Arc<Self>, is_paired: impl Fn(&str) -> bool) {
        self.with_state(|state, after| {
            let events = state.clients.close_unpaired(&is_paired);
            state.apply(events, after);
            if let Some(consumer) = &state.peer {
                consumer.retain(&is_paired);
            }
        });
    }

    /// 这台设备（长期公钥的 base64）此刻有没有连着。
    pub fn has_device(&self, public_key: &str) -> bool {
        self.state.lock().clients.has_device(public_key)
    }

    /// 关掉全部客户端（关闭远程控制、换账号）。
    pub fn close_all(self: &Arc<Self>) {
        self.with_state(|state, after| {
            let events = state.clients.close_all();
            state.apply(events, after);
            if let Some(consumer) = &state.peer {
                consumer.clear();
            }
        });
    }

    /// 服务端最近给的订阅游标。
    pub fn cursor(&self) -> Option<String> {
        self.state.lock().clients.cursor().map(str::to_owned)
    }

    /// 打开着的客户端数。
    pub fn size(&self) -> usize {
        self.state.lock().clients.size()
    }

    /// 用添加码接进来的设备说明要不要共享附加凭据（`join/complete`，见 [`crate::join`]）；不是刚接进来的那台时
    /// 为 None。
    pub async fn complete_join(
        self: &Arc<Self>,
        conn: ConnId,
        params: Value,
    ) -> Option<serde_json::Map<String, Value>> {
        let public_key = self.state.lock().clients.device_of(conn)?;
        self.security
            .as_ref()?
            .complete_join(&public_key, params)
            .await
    }

    /// 给这条连接开一条虚拟的宿主协议连接（`host/open`），换掉之前的那条；返回对控制端放开的方法。
    pub fn open_host(
        self: &Arc<Self>,
        conn: ConnId,
    ) -> Result<Vec<ftai_remote::MethodInfo>, RpcError> {
        let remote = self.desktop.host_protocol().ok_or_else(|| {
            RpcError::new(
                RPC_METHOD_NOT_FOUND,
                "host/open is not available to remote clients",
            )
        })?;
        let (to_host, frames) = mpsc::unbounded_channel::<String>();
        let (outgoing, mut replies) = mpsc::unbounded_channel::<String>();
        let (generation, dropped) = {
            let mut state = self.state.lock();
            state.host_generation += 1;
            let generation = state.host_generation;
            let Some(connection) = state.connections.get_mut(&conn) else {
                return Err(RpcError::new(
                    RPC_INVALID_REQUEST,
                    "the connection is closed",
                ));
            };
            // 换掉旧的发送队列：旧连接的分发器随之结束，它上面的订阅一起作废
            connection.host = Some((generation, to_host));
            let dropped = !connection.following.is_empty();
            connection.following.clear();
            (generation, dropped)
        };
        if dropped {
            self.desktop.watched_changed();
        }
        // 换代时唤醒旧转发任务（如果正停在背压等待里），使其立即退出。
        self.unacked_notify.notify_waiters();
        let incoming = Box::pin(futures::stream::unfold(frames, |mut frames| async move {
            frames.recv().await.map(|frame| (frame, frames))
        }));
        self.desktop.spawn(Box::pin(ftai_remote::serve(
            remote.clone(),
            ftai_remote::Caller::Controller,
            incoming,
            outgoing,
        )));
        // 回帧发回这条连接；连接关掉或换了代就丢掉。不让集线器多活：插件撤销后无处可发
        let hub = Arc::downgrade(self);
        let unacked_notify = self.unacked_notify.clone();
        self.desktop.spawn(Box::pin(async move {
            while let Some(reply) = replies.recv().await {
                let Ok(frame) = serde_json::from_str::<Value>(&reply) else {
                    continue;
                };
                // 估算这条回复经加密与 base64 后最多占用的分片数（按 50 KiB 一片保守估算），
                // 避免单条大消息（如长会话的 session.events）叠在未确认帧上撞穿 UNACKED_MAX。
                let estimated_frames = (reply.len() / (SEGMENT_TARGET_BYTES / 2)).max(1);
                // 未确认帧达到高水位或加上本条可能超出 UNACKED_MAX 时等待中转 ack 释放窗口；
                // 先注册 notified 再拿锁检查，防止 check-then-wait 丢失唤醒；await 前释放 Arc 避免拖住 Hub 销毁。
                loop {
                    let notified = unacked_notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let Some(hub) = hub.upgrade() else {
                        return;
                    };
                    let ready = {
                        let state = hub.state.lock();
                        let current = state
                            .connections
                            .get(&conn)
                            .and_then(|connection| connection.host.as_ref())
                            .is_some_and(|(open, _)| *open == generation);
                        if !current {
                            return;
                        }
                        match state.clients.unacked_len(conn) {
                            None => return,
                            Some(unacked) => {
                                unacked == 0
                                    || (unacked < HOST_UNACKED_HIGH_WATER
                                        && unacked + estimated_frames <= UNACKED_MAX)
                            }
                        }
                    };
                    drop(hub);
                    if ready {
                        break;
                    }
                    notified.await;
                }
                let Some(hub) = hub.upgrade() else {
                    return;
                };
                hub.with_state(|state, after| {
                    let current = state
                        .connections
                        .get(&conn)
                        .and_then(|connection| connection.host.as_ref())
                        .is_some_and(|(open, _)| *open == generation);
                    if current {
                        state.host_reply(conn, &frame, after);
                        state.send(
                            conn,
                            notification(HOST_FRAME, json!({ "frame": frame })),
                            after,
                        );
                    }
                });
            }
        }));
        Ok(remote.controller_methods())
    }

    /// 控制端打开着的会话：旧协议看着的，与虚拟宿主协议连接上订阅着事件流的。
    pub fn watched_session_ids(&self) -> Vec<String> {
        let state = self.state.lock();
        let ids: BTreeSet<String> = state
            .watched
            .keys()
            .cloned()
            .chain(
                state
                    .connections
                    .values()
                    .flat_map(|connection| connection.following.values().cloned()),
            )
            .collect();
        ids.into_iter().collect()
    }

    /// 让这条连接看着会话：之后的通知经它发出。首次看着时先读最近一轮，知道进行中的那一轮、还在跑的工具调用、
    /// 未落盘的流式增量；无论首次还是同一连接再次进入会话，都会把此刻仍在等待答复且这台手机尚未作答的审批/提问同步给它
    /// （例如之前因不在当前视图回过 `-32601` 被移出等待名单的请求，返回会话时重放；尚未回复的由 [`State::deliver_asked`] 去重）。
    pub fn watch(self: &Arc<Self>, conn: ConnId, session_id: &str) {
        self.with_state(|state, after| {
            self.watch_locked(state, after, conn, session_id);
        });
    }

    fn watch_locked(&self, state: &mut State, after: &mut After, conn: ConnId, session_id: &str) {
        let Some(connection) = state.connections.get_mut(&conn) else {
            return;
        };
        let first_watch = connection.watching.insert(session_id.to_owned());
        if first_watch {
            let watched = state
                .watched
                .entry(session_id.to_owned())
                .or_insert_with(|| {
                    let seed = self.desktop.watch_seed(session_id);
                    let cwd = seed.as_ref().map_or("", |seed| seed.cwd.as_str());
                    let mut notifier = SessionNotifier::new(session_id, cwd);
                    let mut through = -1;
                    if let Some(seed) = &seed {
                        notifier.seed(&seed.events);
                        notifier.seed_streaming(&seed.streaming);
                        through = seed.through;
                    }
                    Watched {
                        notifier,
                        connections: BTreeSet::new(),
                        through,
                    }
                });
            watched.connections.insert(conn);
            after.watched_changed = true;
        }

        let turn_cwd = state.watched.get(session_id).and_then(|watched| {
            watched
                .notifier
                .turn_id()
                .map(|turn_id| (turn_id, watched.notifier.cwd().to_owned()))
        });
        if let Some((turn_id, cwd)) = turn_cwd {
            for item in self.desktop.pending_interactions(session_id) {
                if let Some((id, _, call_id, kind, request)) =
                    interaction_entry(&item, &turn_id, &cwd)
                {
                    state.asked.entry(id.to_owned()).or_insert_with(|| Asked {
                        session_id: session_id.to_owned(),
                        call_id: call_id.to_owned(),
                        kind,
                        request,
                        phones: Vec::new(),
                    });
                }
            }
        }

        let pending_ids: Vec<String> = state
            .asked
            .iter()
            .filter(|(_, asked)| asked.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in pending_ids {
            state.deliver_asked(conn, &id, after);
        }
    }

    pub fn is_watching(&self, conn: ConnId, session_id: &str) -> bool {
        self.state
            .lock()
            .connections
            .get(&conn)
            .is_some_and(|connection| connection.watching.contains(session_id))
    }

    /// 推给所有手机端的通知。
    pub fn broadcast(self: &Arc<Self>, method: &str, params: Value) {
        self.with_state(|state, after| {
            let conns: Vec<ConnId> = state.connections.keys().copied().collect();
            for conn in conns {
                state.send(conn, notification(method, params.clone()), after);
            }
        });
    }

    /// 一条刚落盘的会话事件（日志的行）。
    pub fn session_event(self: &Arc<Self>, session_id: &str, event: &Value) {
        self.with_state(|state, after| {
            let Some(watched) = state.watched.get_mut(session_id) else {
                return;
            };
            if let Some(seq) = event["seq"].as_i64() {
                if seq <= watched.through {
                    return;
                }
                watched.through = seq;
            }
            let settled = watched.notifier.settled_call(event);
            let notifications = watched.notifier.event(event);
            let turn_ended = event["type"] == "turn/end" && watched.notifier.turn_id().is_none();
            let conns: Vec<ConnId> = watched.connections.iter().copied().collect();
            for (method, params) in notifications {
                for conn in &conns {
                    state.send(*conn, notification(method, params.clone()), after);
                }
            }
            if let Some(call_id) = settled {
                let ids: Vec<String> = state
                    .asked
                    .iter()
                    .filter(|(_, asked)| asked.session_id == session_id && asked.call_id == call_id)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in ids {
                    state.withdraw(&id, after);
                }
            }
            if turn_ended {
                // 兜底：若当前轮已结束但因 route_interactions 异步订阅窗口漏收了 Resolved，
                // 撤回该会话残留的挂起交互，避免滞留到后续重入。
                let ids: Vec<String> = state
                    .asked
                    .iter()
                    .filter(|(_, asked)| asked.session_id == session_id)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in ids {
                    state.withdraw(&id, after);
                }
            }
        });
    }

    /// 助手流的一帧。
    pub fn stream_frame(
        self: &Arc<Self>,
        session_id: &str,
        attempt_id: &str,
        index: Option<u64>,
        turn: u64,
        step: u64,
        chunk: &Value,
    ) {
        self.with_state(|state, after| {
            let Some(watched) = state.watched.get_mut(session_id) else {
                return;
            };
            let notifications = watched
                .notifier
                .frame_indexed(attempt_id, index, turn, step, chunk);
            let conns: Vec<ConnId> = watched.connections.iter().copied().collect();
            for (method, params) in notifications {
                for conn in &conns {
                    state.send(*conn, notification(method, params.clone()), after);
                }
            }
        });
    }

    /// 核心推来的审批、提问或撤回。
    pub fn interaction(self: &Arc<Self>, item: &InteractionItem) {
        self.with_state(|state, after| match item {
            InteractionItem::Resolved { id } => state.withdraw(id, after),
            InteractionItem::Approval { session_id, .. }
            | InteractionItem::Question { session_id, .. } => {
                let Some(watched) = state.watched.get(session_id) else {
                    return;
                };
                let Some(turn_id) = watched.notifier.turn_id() else {
                    return;
                };
                if let Some((id, session_id, call_id, kind, request)) =
                    interaction_entry(item, &turn_id, watched.notifier.cwd())
                {
                    state.ask(id, session_id, call_id, kind, request, after);
                }
            }
        });
    }
}

/// 调用方不再等一次跨端调用（轮次取消、超时）：不再等应答，并告诉控制端停下。
struct CancelPeerCall<D: Desktop> {
    hub: std::sync::Weak<Hub<D>>,
    conn: ConnId,
    request: u64,
}

impl<D: Desktop> Drop for CancelPeerCall<D> {
    fn drop(&mut self) {
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        hub.with_state(|state, after| {
            // 已经有了应答，或连接已经关掉时没有登记，不用说
            let waiting = state
                .connections
                .get_mut(&self.conn)
                .is_some_and(|connection| connection.pending.remove(&self.request).is_some());
            if waiting {
                let params = json!({ "id": self.request });
                state.send(self.conn, notification(wire::CANCEL, params), after);
            }
        });
    }
}

impl<D: Desktop> PeerChannel for Hub<D> {
    fn call(
        self: Arc<Self>,
        conn: ConnId,
        call: wire::Call,
    ) -> BoxFuture<'static, Result<Value, Disconnected>> {
        let hub = Arc::downgrade(&self);
        // 发出与登记放进 future 里：没被轮询过就丢掉的调用不会留下登记
        Box::pin(async move {
            let (reply, waiting) = oneshot::channel();
            let mut sent = None;
            self.with_state(|state, after| {
                let Some(connection) = state.connections.get_mut(&conn) else {
                    return;
                };
                connection.next_request += 1;
                let request = connection.next_request;
                connection.pending.insert(request, Waiting::PeerCall(reply));
                sent = Some(request);
                let Value::Object(message) =
                    json!({ "id": request, "method": wire::CALL, "params": call })
                else {
                    unreachable!()
                };
                state.send(conn, message, after);
            });
            drop(self);
            let _cancel = CancelPeerCall {
                hub,
                conn,
                request: sent.ok_or(Disconnected)?,
            };
            waiting.await.map_err(|_| Disconnected)
        })
    }
}

fn interaction_entry<'a>(
    item: &'a InteractionItem,
    turn_id: &str,
    cwd: &str,
) -> Option<(&'a str, &'a str, &'a str, AskedKind, PhoneRequest)> {
    match item {
        InteractionItem::Approval {
            id,
            session_id,
            tool_name,
            call_id,
            arguments,
            reason,
            display_reason,
            display_title,
            // 手机上的审批卡不变：插件的建议与授权只在桌面端（docs/plugins/capabilities.md）；显式确认始终由用户本人作答
            suggested_by: _,
            explicit_user_consent: _,
        } => {
            let call_id = call_id.as_deref()?;
            let call = ToolCall {
                name: tool_name.clone(),
                args: arguments.clone().unwrap_or_default(),
                title: display_title.as_ref().map(|title| title.zh.clone()),
            };
            // 申请方带了中文说明时用它（提权的申请带中英两份），否则用原文，同界面
            let reason = display_reason
                .as_ref()
                .and_then(|reason| reason["zh"].as_str())
                .or(reason.as_deref());
            let request = approval_request_of(session_id, turn_id, call_id, &call, cwd, reason)?;
            Some((id, session_id, call_id, AskedKind::Approval, request))
        }
        InteractionItem::Question {
            id,
            session_id,
            call_id,
            questions,
            ..
        } => {
            let request = question_request_of(session_id, turn_id, call_id, questions);
            let kind = AskedKind::Question(questions.clone());
            Some((id, session_id, call_id, kind, request))
        }
        InteractionItem::Resolved { .. } => None,
    }
}
