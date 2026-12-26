//! 会话引擎：宿主上活着的会话（事件、写句柄、运行状态、跟随者）；会话目录的索引在 catalog.rs。
//!
//! 每个会话的事件在内存里一份、落盘一份：记一条事件就是分配 seq、追加到文件、推给跟随者，三步在会话的锁里完成，
//! 顺序因此与 seq 一致。流式增量不落盘（落盘的是这次模型调用结束时的 `assistant/message`），推给跟随者，并留到这次
//! 调用落盘：中途开始的跟随先补放它们。
//! 开发期与 0.12 宿主并存：同一个会话由谁写由会话写锁保证，0.12 正开着的会话这里打不开写句柄，发送时报错。
//!
//! 会话用到时读进内存，空闲了再卸下（[`Engine::unload_idle`]）：卸下放掉写锁，0.12 就能接着打开它。进出内存各发一次
//! `session/created`、`session/disposed`，插件据此建立、回收按会话留的缓存。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ftai_ext::{
    AgentCommandEnv, AgentCreated, AgentCreatedPoint, AgentDisposed, AgentDisposedPoint,
    AgentInboxChange, AgentInboxClaimed, AgentInboxClaimedPoint, AgentInboxDiscarded,
    AgentInboxInserted, AgentRef, AgentSource, AgentStatus, AgentStatusChange, AgentStatusPoint,
    ApiError, PreparedSession, SESSION_WORKSPACES, SessionActivityRequest, SessionCreated,
    SessionCreatedPoint, SessionDeleted, SessionDeletedPoint, SessionDisposed,
    SessionDisposedPoint, SessionEventNotice, SessionEventPoint, SessionFlushPoint,
    SessionLifecycle, ToolExecution, WorkspaceSessionActivity, WorkspaceSessionStop,
};
use ftai_framework::Context;
use ftai_llm::routes::ModelRoutes;
use ftai_profile::ProfilePatch;
use ftai_remote::RemoteError;
use ftai_session::{Event, Header, SessionStore, Stamp, Writer, now_millis};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::approval::Approvals;
use crate::attachments::FileRef;
use crate::catalog::{Catalog, CatalogRow};
use crate::inbox::{Inbox, Target};
use crate::instructions::{Homes, Preparation};
use crate::interactions::Interactions;
use crate::permissions::{Permissions, SandboxMode};
use crate::projection::{MessageProjections, Projected};
use crate::registry::ToolRegistry;
use crate::session_search::SessionSearchResult;

/// `session.follow` 的推送。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum FollowItem {
    Event {
        event: Value,
    },
    #[serde(rename_all = "camelCase")]
    Chunk {
        attempt_id: String,
        turn: u64,
        step: u64,
        time: u64,
        chunk: Value,
    },
    Status {
        running: bool,
    },
    /// 驱动这一轮遇到无法落盘的致命错误（如磁盘满、目录缺失）时推给正在跟随的界面，免得界面等不到 `turn/end` 一直卡在运行中。
    #[serde(rename_all = "camelCase")]
    Error {
        code: String,
        message: String,
    },
}

/// 事件交给界面的形状：就是会话文件里的行，只是 `sourceEventSeqs` 展开成普通数组（同 0.12 客户端拿到的）。
pub fn event_json(event: &Event) -> Value {
    let mut row = Map::new();
    row.insert("type".into(), event.kind.clone().into());
    row.insert("seq".into(), event.seq.into());
    row.insert("time".into(), event.time.into());
    row.insert("data".into(), event.data.clone());
    if event.ignorable {
        row.insert("ignorable".into(), true.into());
    }
    if !event.source_event_seqs.is_empty() {
        row.insert(
            "sourceEventSeqs".into(),
            event.source_event_seqs.clone().into(),
        );
    }
    if let Some(op) = &event.surface_op {
        row.insert(
            "surfaceOp".into(),
            match op {
                ftai_session::SurfaceOp::Append => "append".into(),
                ftai_session::SurfaceOp::Replace { start_seq, end_seq } => {
                    json!({ "op": "replace", "startSeq": start_seq, "endSeq": end_seq })
                }
            },
        );
    }
    Value::Object(row)
}

/// 会话自动唤醒闸门：防止子 Agent 回报或后台命令结束通知在用户主动停止或额度耗尽后自动开启新一轮。
/// 仅影响后台通知的自动唤醒，不影响用户主动发送、队列转插话、`schedule`、`goal` 与 `network_retry`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AutoWakeGate {
    #[default]
    Open,
    PausedByUser,
    PausedByQuota,
}

impl AutoWakeGate {
    pub fn as_str(self) -> Option<&'static str> {
        match self {
            AutoWakeGate::Open => None,
            AutoWakeGate::PausedByUser => Some("user"),
            AutoWakeGate::PausedByQuota => Some("quota"),
        }
    }
}

pub(crate) struct SessionState {
    pub header: Header,
    pub events: Vec<Event>,
    /// 写句柄（持有会话写锁）；第一次发送时才取。
    pub writer: Option<Writer>,
    /// 还没落盘：内存里的会话头与事件就是这个会话的全部（新建的会话，与还没交出的分叉）。第一次取写句柄时连同这些事件
    /// 一起写下（[`Engine::open_for_writing`]）。
    pub fresh: bool,
    /// 交出之前被 `agent/created` 拒绝、已经撤下（[`Engine::discard`]）：并发建同一个会话的调用方据此按新会话重来。
    pub discarded: bool,
    /// 驱动在跑（0.12 的 running 阶段：一轮接一轮，直到队列空了或这一轮没有正常结束）。
    pub running: bool,
    /// 占着会话的是手动压缩（0.12 的 maintenance 阶段，`running` 同时为 true）：期间的发送排进队列，结束后接着跑。
    pub maintenance: bool,
    /// 取消当前这一轮。
    pub cancel: Option<watch::Sender<bool>>,
    /// 这一轮取消的原因（`turn/end` 里 aborted 的 `reason`）：用户停止是 `{kind: user}`，父 agent 打断子 agent 是
    /// `{kind: parent}`，插件停下这一轮是 `{kind: hook, reason}`（如 Guardian 的熔断）。
    pub cancel_reason: Value,
    /// 待处理的输入，从日志折叠出来，随 `agent/inbox/spliced` 更新。
    pub inbox: Inbox,
    /// 只有宿主认可的输入才携带本次任务的订阅授权；历史、插件传来的 source 和 requestId 都不能恢复它。
    /// 轮次内固定来源，排队的下一轮按自己的输入认领。令牌不进事件或投影。
    pub(crate) subscription: Option<Arc<ftai_llm::routes::Resolved>>,
    pub(crate) queued_subscriptions: HashMap<String, Arc<ftai_llm::routes::Resolved>>,
    /// 取消之后、驱动退出之前又来了发送：驱动退出时接着跑（0.12 的 wakeRequested）。
    pub wake_requested: bool,
    /// 这个宿主进程里已经向模型发过请求（决定 request/header 写 initial / resume 还是 change）。
    pub requested: bool,
    /// 上一次请求时表层被替换过的次数（0.12 的 requestSurfaceGeneration）：之后有替换（压缩、换系统提示），下一次的
    /// 请求头标明开始新的请求系列。
    pub request_generation: usize,
    /// 已经发过 `agent/created`。
    pub announced: bool,
    /// 这个会话是本进程刚建出的子 agent：第一次运行时以 startup 发 `agent/created`（日志里已有继承的前缀与建立时的记录）。
    /// 别的新会话在交出之前就发过了（[`Engine::introduce`]）。
    pub startup: bool,
    /// 这个宿主进程里算过的工作区说明基线（见 crate::instructions）。
    pub instructions: Option<Preparation>,
    /// 上传好、还没随发送交给会话的文件：收据 → 存下的引用（见 crate::uploads）。
    pub staged_files: HashMap<String, FileRef>,
    /// 插件给这个 agent 定的输出上限（0.12 的 `AgentOptions.maxTokens`）：只在这个宿主进程里生效，不落盘。
    pub max_tokens: Option<u32>,
    /// 插件的消息投影算出的改写（crate::projection）：只在内存里，日志不变。
    pub(crate) projected: Projected,
    /// 这次进内存时带来的事件数（0.12 的 `firstLiveSeq`）。
    first_live_seq: u64,
    /// 这次进内存之后产生的第一个事件（0.12 的 `firstLifecycleSeq`）。
    first_lifecycle_seq: u64,
    /// 对外报告的状态（`agent/status`）：手动压缩不算运行，驱动退出后马上接着跑时不报空闲。
    reported_running: bool,
    /// 驱动刚退出、队列里还有等它接着跑的（[`LiveSession::stop_running`]）：`whenIdle` 不把这个空档当成空闲。
    restarting: bool,
    /// 正在记分叉或子 agent 继承来的事件（[`Engine::create_child`]、交出的分叉）：`session/event` 照发，收件箱不发通知，这些消息
    /// 不是这个 agent 收到的。
    seeding: bool,
    /// 这一轮取消时待处理的输入一并丢掉（[`crate::turn::cancel_dropping_queue`]）：还没写进对话的认领也不放回队列。
    drop_claimed: bool,
    followers: Vec<mpsc::UnboundedSender<FollowItem>>,
    /// 当前这次模型调用已经推出的增量（见 [`LiveSession::chunk`]）：中途开始的跟随先补放它们，拼出的正文与这次调用
    /// 落盘的一致。
    streaming: Vec<FollowItem>,
    /// 当前这次未落盘流式缓冲中已收到的最后一条 chunk 序号 `(attempt_id, index)`，用于去重在途流帧。
    streaming_through: Option<(String, u64)>,
    /// 由操作系统网络变化触发的自动重试：在 `open_turn` 时与 `turn/start` 原子落盘标记并允许无新增输入续跑。
    pending_network_retry: Option<crate::network_retry::RetryableNetworkFailure>,
    /// 自动唤醒闸门（纯内存态，不写无关日志事件，避免破坏 `network_retry` 等基于事件尾部的判定）。
    pub(crate) auto_wake_gate: AutoWakeGate,
}

impl SessionState {
    /// 会话自己还占着、不能卸下：在运行（含手动压缩）、有上传好还没发送的文件、有人在跟随。顺带清掉已经断开的跟随者。
    fn busy(&mut self) -> bool {
        self.followers.retain(|follower| !follower.is_closed());
        self.running || !self.staged_files.is_empty() || !self.followers.is_empty()
    }
}

/// 顶层会话空闲多久卸下。
pub const IDLE_UNLOAD: Duration = Duration::from_secs(5 * 60);
/// 多久核对一次能不能卸下：会话实际在空闲之后的 5 到 6 分钟之间卸下。
const UNLOAD_SWEEP: Duration = Duration::from_secs(60);

/// 每个会话进出内存的通知排的队（见 [`Engine::insert`]）：卸下后又读进来时，新一次的 `session/created` 等上一次的
/// `session/disposed` 发完。没有下一次在等时由发完的一方摘掉。
type Lifecycles = Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>;

/// 交给会话分发任务的通知，按发生的顺序分发（异步，不在会话锁里等监听者）。
enum Notice {
    /// 落盘的事件：`session/event`，以及由它派生的 `agent/inbox/*`（`seeding` 时只折叠，不发）。
    Event { event: Event, seeding: bool },
    /// `agent/status`。
    Status(AgentStatus),
    /// 一批事件写完：`session/flush`，排在这批的 `session/event` 之后。
    Flush,
    /// 排在它前面的通知都发完了（见 [`LiveSession::notices_delivered`]）。
    Barrier(oneshot::Sender<()>),
}

/// 一条 `agent/inbox/spliced` 派生的通知（0.12 的 ReactLoopInbox 发的三种）：记作取消的删除是丢弃，没有插入的删除是认领；
/// 带插入的删除是原地替换，只算插入。
fn inbox_notices(inbox: &mut Inbox, data: &Value) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    let list = match data["target"].as_str() {
        Some("next-step") => Target::NextStep,
        _ => Target::NextTurn,
    };
    let start = data["start"].as_u64().unwrap_or(0) as usize;
    let count = data["removedCount"].as_u64().unwrap_or(0) as usize;
    let removed: Vec<Value> = inbox
        .list(list)
        .iter()
        .skip(start)
        .take(count)
        .cloned()
        .collect();
    inbox.apply(data);
    let inserted = data["inserted"].as_array().cloned().unwrap_or_default();
    if data["outcome"] == "canceled" {
        (inserted, Vec::new(), removed)
    } else if inserted.is_empty() {
        (inserted, removed, Vec::new())
    } else {
        (inserted, Vec::new(), Vec::new())
    }
}

/// 这个会话最近一轮的轮次号（认领的通知要带）。
fn last_turn(events: &[Event]) -> u64 {
    events
        .iter()
        .rev()
        .find(|event| event.kind == "turn/start")
        .and_then(|event| event.data["turn"].as_u64())
        .unwrap_or(0)
}

pub struct LiveSession {
    pub id: String,
    pub(crate) state: Mutex<SessionState>,
    /// 落盘的事件与状态变化依次交给会话的分发任务。
    notify: mpsc::UnboundedSender<Notice>,
    /// 会话目录：记下的事件随即折进这个会话的那一行。
    catalog: Arc<Catalog>,
    /// 把这个会话的确认目录与换目录串起来（0.12 的 `working-directory` 的 serialize）：两者跨 await 读目录再记下变化，
    /// 轮次里的确认、工具的换目录与界面、终端在轮次外的调用不能交错（见 crate::working_directory）。
    pub(crate) directory: tokio::sync::Mutex<()>,
    /// 带图片的发送按到达顺序准入（见 crate::uploads）。
    pub(crate) admission: tokio::sync::Mutex<()>,
    /// 新会话交出之前发 `agent/created` 的串行（[`Engine::introduce`]）：并发建同一个会话时只发一次，后到的等它的结论。
    introducing: tokio::sync::Mutex<()>,
    /// 消息投影的折叠一次只跑一个（[`Engine::project_messages`]）。
    pub(crate) projecting: tokio::sync::Mutex<()>,
    /// 用户插话时通知正在流式输出的模型请求就此打住，下一步带上插话；没有在等的请求时不留通知。
    pub(crate) steered: tokio::sync::Notify,
    /// 最近一次被取用（[`Engine::session`]）、运行结束，或卸下前核对时还占着的时刻：空闲时长从这里算。单独一把锁，
    /// 拿着会话锁时也能记。
    used: Mutex<Instant>,
}

impl LiveSession {
    fn touch(&self) {
        *self.used.lock().unwrap() = Instant::now();
    }

    fn broadcast(state: &mut SessionState, item: FollowItem) {
        state
            .followers
            .retain(|follower| follower.send(item.clone()).is_ok());
    }

    /// 记一批事件：分配 seq 与时间、落盘、推给跟随者。返回落盘后的事件。
    pub(crate) fn record(&self, events: Vec<Event>) -> anyhow::Result<Vec<Event>> {
        self.record_locked(&mut self.state.lock().unwrap(), events)
    }

    pub(crate) fn record_locked(
        &self,
        state: &mut SessionState,
        events: Vec<Event>,
    ) -> anyhow::Result<Vec<Event>> {
        let writer = state
            .writer
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("session {} is not open for writing", self.id))?;
        let written = writer.append(events)?;
        for event in &written {
            match event.kind.as_str() {
                "agent/inbox/spliced" => state.inbox.apply(&event.data),
                // 这次模型调用落盘（成功、中断或失败）：之后的跟随从落盘的事件得到它，不再补放它的增量
                "assistant/message" | "assistant/attempt" => {
                    state.streaming.clear();
                    state.streaming_through = None;
                }
                _ => {}
            }
            LiveSession::broadcast(
                state,
                FollowItem::Event {
                    event: event_json(event),
                },
            );
            let _ = self.notify.send(Notice::Event {
                event: event.clone(),
                seeding: state.seeding,
            });
        }
        if !written.is_empty() {
            let _ = self.notify.send(Notice::Flush);
        }
        state.events.extend(written.iter().cloned());
        let log = state.writer.as_ref().map(Writer::path);
        self.catalog.observe(&state.header, &state.events, log);
        Ok(written)
    }

    pub(crate) fn record_one(&self, event: Event) -> anyhow::Result<Event> {
        Ok(self.record(vec![event])?.remove(0))
    }

    /// 记一批事件，事件在会话锁里按下一个 seq 生成：同一批里要引用前面事件的 seq、且中间不能插进别的事件时用。
    pub(crate) fn record_at(
        &self,
        build: impl FnOnce(u64) -> Vec<Event>,
    ) -> anyhow::Result<Vec<Event>> {
        let mut state = self.state.lock().unwrap();
        let next = state.events.last().map_or(0, |event| event.seq + 1);
        let events = build(next);
        self.record_locked(&mut state, events)
    }

    /// 在会话锁里按此刻的日志决定要记的事件并记下：读与写之间插不进别的事件（Goal 的比较并交换，以及它照抄进快照的
    /// 轮数，都要基于记下时的日志）。`decide` 失败时什么也不记。
    pub(crate) fn record_with<T, E: From<anyhow::Error>>(
        &self,
        decide: impl FnOnce(&[Event]) -> Result<(Vec<Event>, T), E>,
    ) -> Result<T, E> {
        let mut state = self.state.lock().unwrap();
        let (events, value) = decide(&state.events)?;
        self.record_locked(&mut state, events)?;
        Ok(value)
    }

    /// 撤下待处理清单里的一条（按消息 id，记作取消），返回它是否还在。定位与删除在同一次加锁里，不会与认领交错。
    pub(crate) fn withdraw(&self, id: &str) -> anyhow::Result<bool> {
        let mut state = self.state.lock().unwrap();
        let Some((target, index)) = state.inbox.locate(id) else {
            return Ok(false);
        };
        let (data, _) = state
            .inbox
            .splice(target, index, 1, Vec::new(), true)
            .expect("a located message is removed");
        self.record_locked(&mut state, vec![Event::new("agent/inbox/spliced", data)])?;
        state.queued_subscriptions.remove(id);
        Ok(true)
    }

    /// 改一张待处理清单（见 [`Inbox::splice`]），在会话锁里算出改动并记下，与并发的发送、认领不会交错。
    /// 返回删掉的消息。
    pub(crate) fn splice(
        &self,
        target: Target,
        start: usize,
        delete_count: usize,
        inserted: Vec<Value>,
        discard: bool,
    ) -> anyhow::Result<Vec<Value>> {
        let mut state = self.state.lock().unwrap();
        self.splice_locked(&mut state, target, start, delete_count, inserted, discard)
    }

    /// 授权随宿主新生成的消息 id 一起入队，在和认领相同的锁内登记，不能晚于下一步开始。
    pub(crate) fn enqueue(
        &self,
        target: Target,
        message: Value,
        subscription: Option<Arc<ftai_llm::routes::Resolved>>,
    ) -> anyhow::Result<()> {
        let id = message["id"].as_str().unwrap_or_default().to_owned();
        let mut state = self.state.lock().unwrap();
        if let Some(route) = &subscription {
            let selected = crate::turn::proposed_selection(&state.events);
            anyhow::ensure!(
                selected["provider"] == route.provider && selected["model"] == route.model.id,
                "model selection changed before admission"
            );
            // 发送、停止重启与认领可以交错；不能仅核对跑着的那一轮，混入了不同世代的插话会一起发给同一个账号。
            anyhow::ensure!(
                state
                    .subscription
                    .iter()
                    .chain(state.queued_subscriptions.values())
                    .all(|pending| route.same_subscription(pending)),
                "subscription source changed during the task"
            );
        } else {
            anyhow::ensure!(
                state.subscription.is_none() && state.queued_subscriptions.is_empty(),
                "restricted model route"
            );
        }
        self.splice_locked(&mut state, target, usize::MAX, 0, vec![message], true)?;
        if let Some(route) = subscription {
            state.queued_subscriptions.insert(id, route);
        }
        Ok(())
    }

    fn splice_locked(
        &self,
        state: &mut SessionState,
        target: Target,
        start: usize,
        delete_count: usize,
        inserted: Vec<Value>,
        discard: bool,
    ) -> anyhow::Result<Vec<Value>> {
        let Some((data, removed)) =
            state
                .inbox
                .splice(target, start, delete_count, inserted, discard)
        else {
            return Ok(Vec::new());
        };
        self.record_locked(state, vec![Event::new("agent/inbox/spliced", data)])?;
        if discard {
            for message in &removed {
                if let Some(id) = message["id"].as_str() {
                    state.queued_subscriptions.remove(id);
                }
            }
        }
        Ok(removed)
    }

    /// 同数组的 splice 改一张待处理清单（0.12 的 `inbox.splice`）：负的 `start` 从末尾算；删掉的记作丢弃。在会话锁里定位，不会与认领
    /// 交错。返回删掉的消息。
    pub(crate) fn splice_relative(
        &self,
        target: Target,
        start: i64,
        delete_count: usize,
        inserted: Vec<Value>,
    ) -> anyhow::Result<Vec<Value>> {
        let mut state = self.state.lock().unwrap();
        let length = state.inbox.list(target).len();
        let start = if start < 0 {
            length.saturating_sub(start.unsigned_abs() as usize)
        } else {
            start as usize
        };
        self.splice_locked(&mut state, target, start, delete_count, inserted, true)
    }

    /// 原地换掉待处理清单里的一条（0.12 的 `inbox.replace`），返回它是否还在。
    pub(crate) fn replace_pending(&self, id: &str, message: Value) -> anyhow::Result<bool> {
        let mut state = self.state.lock().unwrap();
        let Some((target, index)) = state.inbox.locate(id) else {
            return Ok(false);
        };
        self.splice_locked(&mut state, target, index, 1, vec![message], false)?;
        Ok(true)
    }

    fn claim_locked(&self, state: &mut SessionState, target: Target) -> anyhow::Result<Vec<Value>> {
        let steering = state.inbox.next_step.len();
        let mut claimed =
            self.splice_locked(state, Target::NextStep, 0, steering, Vec::new(), false)?;
        // 排队的消息要等一轮正常跑完才发：开轮时有插话（停止后接着发的插话、空闲时新发的消息）就只带插话，
        // 排着的留到这一轮跑完；没有插话时才取排队的一条。宿主说明与闸门留存的后台通知不算用户插话：
        // 插件切目录后投递的任务、或闸门留存后由定时任务开启的新一轮，都需要一并带走排队输入。
        if target == Target::NextTurn
            && claimed
                .iter()
                .all(|item| is_host_notice(item) || is_background_notice(item))
        {
            claimed.extend(self.splice_locked(state, Target::NextTurn, 0, 1, Vec::new(), false)?);
        }
        let mut subscription = None;
        for input in &claimed {
            if let Some(id) = input["id"].as_str()
                && let Some(route) = state.queued_subscriptions.remove(id)
            {
                subscription = Some(route);
            }
        }
        if target == Target::NextTurn {
            state.subscription = subscription;
        }
        Ok(claimed)
    }

    /// 认领这一步的输入（0.12 的 ReactLoopInbox.claim）：插话全部；轮次开始时没有插话才取排队的一条。
    pub(crate) fn claim(&self, target: Target) -> anyhow::Result<Vec<Value>> {
        let mut state = self.state.lock().unwrap();
        self.claim_locked(&mut state, target)
    }

    /// 开一轮：看取消、记 `turn/start`、认领这一轮的输入，一次做完。0.12 的 `turn()` 到第一步的认领之间没有等待，取消插不进来；
    /// 这里持着锁（取消也要这把锁），效果相同：要么这一轮没开，什么都没记、输入都在队列里；要么输入已经认领，由这一轮负责把它写进
    /// 对话或放回队列（[`LiveSession::return_claimed`]）。已经取消时为 None。返回轮次号、认领的输入以及是否为网络自动重试轮次。
    pub(crate) fn open_turn(
        &self,
        cancel: &watch::Receiver<bool>,
    ) -> anyhow::Result<Option<(u64, Vec<Value>, bool)>> {
        let mut state = self.state.lock().unwrap();
        if *cancel.borrow() {
            state.pending_network_retry = None;
            return Ok(None);
        }
        let turn = state
            .events
            .iter()
            .filter(|event| event.kind == "turn/start")
            .filter_map(|event| event.data["turn"].as_u64())
            .max()
            .unwrap_or(0)
            + 1;
        let retry = state.pending_network_retry.take();
        let mut opening = Vec::with_capacity(2);
        if let Some(failure) = &retry {
            // 与 `turn/start` 在同一批次落盘可忽略标记，确保崩溃或重启后仍严格保持「同一次失败最多自动重试 1 次」。
            let mut marker = Event::new(
                crate::network_retry::NETWORK_AUTO_RETRY_EVENT,
                json!({
                    "failedTurn": failure.turn,
                    "retryTurn": turn,
                    "errorCode": failure.error_code,
                }),
            );
            marker.ignorable = true;
            opening.push(marker);
        }
        opening.push(Event::new("turn/start", json!({ "turn": turn })));
        self.record_locked(&mut state, opening)?;
        let claimed = self.claim_locked(&mut state, Target::NextTurn)?;
        Ok(Some((turn, claimed, retry.is_some())))
    }

    /// 认领的输入还没写进对话就取消了：放回收件箱的最前面（0.12 在这里丢掉，用户的输入就两边都没有了）。输入不写进对话就总在
    /// 队列里，界面按队列显示。
    /// - 开轮时认领的（这一轮就是为它开的）放回排队，同发送后马上停止：放回插话的话驱动退出时又会发出，停不下来。
    /// - 之后的步骤认领的是这一轮里插进来的话，放回插话，驱动退出时随即作为新一轮发出（[`LiveSession::stop_running`]）。
    ///
    /// 取消时要求丢掉待处理的输入（[`crate::turn::cancel_dropping_queue`]）就不放回：等 TS 插件的钩子时这个窗口最长一分钟，不能
    /// 让「丢掉」落空。
    pub(crate) fn return_claimed(&self, claimed: Vec<Value>, opening: bool) -> anyhow::Result<()> {
        let mut state = self.state.lock().unwrap();
        if state.drop_claimed {
            return Ok(());
        }
        let target = if opening {
            Target::NextTurn
        } else {
            Target::NextStep
        };
        if let Some(subscription) = state.subscription.clone() {
            for input in &claimed {
                if let Some(id) = input["id"].as_str() {
                    state
                        .queued_subscriptions
                        .insert(id.to_owned(), subscription.clone());
                }
            }
        }
        self.splice_locked(&mut state, target, 0, 0, claimed, false)?;
        Ok(())
    }

    /// 这一轮还没写进对话的认领不再放回队列（见 [`LiveSession::return_claimed`]）。不在运行时没有认领，不用记。
    pub(crate) fn drop_claimed_input(&self) {
        let mut state = self.state.lock().unwrap();
        state.drop_claimed = state.running;
    }

    pub fn inbox(&self) -> Inbox {
        self.state.lock().unwrap().inbox.clone()
    }

    /// 开始过一轮（或正在跑）：之后不能再换预设。
    pub fn started(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.running || state.events.iter().any(|event| event.kind == "turn/start")
    }

    pub fn running(&self) -> bool {
        self.state.lock().unwrap().running
    }

    /// 当前这一轮已经被请求取消（用户停止、父 agent 打断、插件熔断、宿主退出），驱动还没退出；不在运行时为假。
    ///
    /// `turn::send` 也用它判断「取消之后、驱动退出之前」来的发送。取消信号每一轮换新的（`renew_cancel`），
    /// 驱动退出时撤掉，所以这里只反映当前这一轮。
    pub fn cancel_requested(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.running && state.cancel.as_ref().is_some_and(|cancel| *cancel.borrow())
    }

    pub(crate) fn auto_wake_gate(&self) -> AutoWakeGate {
        self.state.lock().unwrap().auto_wake_gate
    }

    /// 更新自动唤醒闸门，返回状态是否发生变化。
    pub(crate) fn set_auto_wake_gate(&self, gate: AutoWakeGate) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.auto_wake_gate == gate {
            return false;
        }
        state.auto_wake_gate = gate;
        true
    }

    /// 仅当闸门因额度耗尽暂停时解除（例如用户切换了模型），不覆写用户主动停止。
    pub(crate) fn clear_quota_gate(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.auto_wake_gate != AutoWakeGate::PausedByQuota {
            return false;
        }
        state.auto_wake_gate = AutoWakeGate::Open;
        true
    }

    /// 原子投递一条后台通知（子 Agent 结束/回报或后台命令结束通知），返回是否需要唤醒驱动开新轮。
    ///
    /// - 会话正在正常运行（未被取消）：入 `NextStep` 让当前轮下一步读到，无需再开轮；
    /// - 会话被用户停止/额度熔断、正在取消、或本条通知要求空闲静默（用户亲手停止该子任务/命令）：
    ///   入 `NextStep` 留存结果（前端排队 UI 仅渲染 `source.kind == "user"`，不会误展），且**不唤醒**；
    ///   待用户下次发新消息开轮时随 `NextStep` 一并交付给模型，不丢结论；
    /// - 会话自然空闲且闸门开放：入 `NextTurn` 并返回 `true` 由调用方唤醒驱动。
    pub(crate) fn enqueue_background(
        &self,
        message: Value,
        subscription: Option<Arc<ftai_llm::routes::Resolved>>,
        quiet_if_idle: bool,
    ) -> anyhow::Result<bool> {
        let mut state = self.state.lock().unwrap();
        let cancelling =
            state.running && state.cancel.as_ref().is_some_and(|cancel| *cancel.borrow());
        let (target, should_wake) = if state.running && !cancelling {
            (Target::NextStep, false)
        } else if state.auto_wake_gate != AutoWakeGate::Open || quiet_if_idle || cancelling {
            (Target::NextStep, false)
        } else {
            (Target::NextTurn, true)
        };
        if let Some(route) = subscription
            && let Some(id) = message["id"].as_str()
        {
            state.queued_subscriptions.insert(id.to_owned(), route);
        }
        let end = state.inbox.list(target).len();
        self.splice_locked(&mut state, target, end, 0, vec![message], false)?;
        Ok(should_wake)
    }

    /// 有驱动在跑，或刚退出、接着要跑（同 [`LiveSession::when_idle`] 的判断）：宿主的分级据此等进行中的对话跑完。
    pub fn active(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.running || state.restarting
    }

    /// 这个宿主进程里还没发过 `agent/created` 时记下要发，给出来源：刚建出的子 agent 是 startup，其余是 resume。
    pub(crate) fn take_announcement(&self) -> Option<AgentSource> {
        let mut state = self.state.lock().unwrap();
        let first = !std::mem::replace(&mut state.announced, true);
        let startup = std::mem::take(&mut state.startup);
        first.then_some(if startup {
            AgentSource::Startup
        } else {
            AgentSource::Resume
        })
    }

    /// 新会话还没交出（`agent/created` 还没跑完）。
    pub(crate) fn unannounced_fresh(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.fresh && !state.announced
    }

    /// 让它在下一次核对时卸下（插件放手之后，见 crate::driving）；还占着时那一次核对会留下它。
    pub(crate) fn expire_idle(&self) {
        let mut used = self.used.lock().unwrap();
        *used = used.checked_sub(IDLE_UNLOAD).unwrap_or(*used);
    }

    /// 对外的状态（0.12 的 `agent.status`）：手动压缩与插件的维护任务不算运行。
    pub fn status(&self) -> AgentStatus {
        let state = self.state.lock().unwrap();
        if state.running && !state.maintenance {
            AgentStatus::Running
        } else {
            AgentStatus::Idle
        }
    }

    /// 等到没有驱动与维护任务在跑，也没有接着要跑的（0.12 的 `agent.whenIdle`）。会话被撤下时也结束。
    pub async fn when_idle(&self) {
        let mut follow = self.follow(i64::MAX);
        while let Some(item) = follow.recv().await {
            // 收到这条时驱动可能已经接着跑了（状态通知排在后面）：以此刻的状态为准
            if matches!(item, FollowItem::Status { running: false }) {
                let state = self.state.lock().unwrap();
                if !state.running && !state.restarting {
                    return;
                }
            }
        }
    }

    /// 等到此刻之前的事件与状态都发给了监听者。TS 插件的 `agent.whenIdle()` 用它：0.12 里事件同步派发，等到空闲时这一轮的
    /// `turn/end` 已经在监听者手里；这里事件走分发任务，只等状态的话答复会抢在事件前面。观察类的扩展点发给插件进程时不等
    /// 答复，同一连接按发出顺序到达，所以这里完成之后写出的答复排在它们后面。只给跨进程的调用用：分发任务里的监听者调它会
    /// 等自己。
    pub async fn notices_delivered(&self) {
        let (reached, delivered) = oneshot::channel();
        if self.notify.send(Notice::Barrier(reached)).is_ok() {
            // 分发任务结束（会话撤下）时不再等
            let _ = delivered.await;
        }
    }

    /// 最后一个事件的 seq；还没有事件时为 -1。
    pub fn last_seq(&self) -> i64 {
        self.state
            .lock()
            .unwrap()
            .events
            .last()
            .map_or(-1, |event| event.seq as i64)
    }

    /// 推一段流式增量（不落盘），同时留给中途开始的跟随补放，直到这次调用落盘。
    pub(crate) fn chunk(&self, attempt_id: &str, turn: u64, step: u64, index: u64, chunk: Value) {
        let item = FollowItem::Chunk {
            attempt_id: attempt_id.to_owned(),
            turn,
            step,
            time: now_millis(),
            chunk,
        };
        let mut state = self.state.lock().unwrap();
        // 新的一次调用推出第一段增量：上一次的已经落盘或作废，不再补放
        let same = matches!(state.streaming.first(),
            Some(FollowItem::Chunk { attempt_id: current, .. }) if current == attempt_id);
        if !same {
            state.streaming.clear();
            state.streaming_through = None;
        }
        state.streaming.push(item.clone());
        state.streaming_through = Some((attempt_id.to_owned(), index));
        LiveSession::broadcast(&mut state, item);
    }

    /// 标为运行中并备好这一轮的取消；已经在运行时不动，只在 `after_abort`（这一轮已经取消）时记下退出后接着跑。
    /// 返回是否由调用方起驱动。
    pub(crate) fn start_running(&self, after_abort: bool) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.running {
            if after_abort || state.maintenance {
                state.wake_requested = true;
            }
            return false;
        }
        state.running = true;
        state.restarting = false;
        state.drop_claimed = false;
        state.wake_requested = false;
        state.cancel = Some(watch::channel(false).0);
        state.cancel_reason = json!({ "kind": "user" });
        LiveSession::broadcast(&mut state, FollowItem::Status { running: true });
        if !std::mem::replace(&mut state.reported_running, true) {
            let _ = self.notify.send(Notice::Status(AgentStatus::Running));
        }
        true
    }

    /// 原子检查会话在当前时刻是否满足网络错误自动重试条件；满足时立即置为运行中并登记自动重试上下文，
    /// 防止与并发的用户发送、队列操作或重复 network change 事件竞态。
    pub(crate) fn start_network_retry(
        &self,
        now_ms: u64,
        window_ms: u64,
    ) -> Option<crate::network_retry::RetryableNetworkFailure> {
        let mut state = self.state.lock().unwrap();
        if state.running
            || state.restarting
            || state.inbox.has_pending()
            || !state.staged_files.is_empty()
        {
            return None;
        }
        if crate::catalog::SessionApp::of(&state.events)
            .is_some_and(|app| !app.listed && !app.editable)
        {
            return None;
        }
        let folded = crate::network_retry::NetworkFailureState::of(&state.events);
        let failure = folded.eligible(&state.header, now_ms, window_ms)?.clone();
        if !crate::network_retry::has_retryable_surface(&state.events) {
            return None;
        }
        state.pending_network_retry = Some(failure.clone());
        state.running = true;
        state.restarting = false;
        state.drop_claimed = false;
        state.wake_requested = false;
        state.cancel = Some(watch::channel(false).0);
        state.cancel_reason = json!({ "kind": "user" });
        LiveSession::broadcast(&mut state, FollowItem::Status { running: true });
        if !std::mem::replace(&mut state.reported_running, true) {
            let _ = self.notify.send(Notice::Status(AgentStatus::Running));
        }
        Some(failure)
    }

    /// 占住空闲的会话做手动压缩（0.12 的 runMaintenance），返回这次的取消信号；不空闲时为 None。结束时同驱动一样
    /// [`LiveSession::stop_running`]。
    pub(crate) fn start_maintenance(&self) -> Option<watch::Receiver<bool>> {
        let mut state = self.state.lock().unwrap();
        if state.running {
            return None;
        }
        state.running = true;
        state.maintenance = true;
        state.restarting = false;
        state.wake_requested = false;
        let (cancel, receiver) = watch::channel(false);
        state.cancel = Some(cancel);
        state.cancel_reason = json!({ "kind": "user" });
        LiveSession::broadcast(&mut state, FollowItem::Status { running: true });
        Some(receiver)
    }

    /// 广播一条未落盘的轮次失败，让正在跟随的界面立即收到错误并结束等待（在 `stop_running` 之前调用）。
    pub(crate) fn broadcast_error(&self, code: impl Into<String>, message: impl Into<String>) {
        let mut state = self.state.lock().unwrap();
        LiveSession::broadcast(
            &mut state,
            FollowItem::Error {
                code: code.into(),
                message: message.into(),
            },
        );
    }

    /// 驱动或手动压缩退出：回到空闲。返回是否要接着跑（取消或压缩期间又来了发送，或有模型没读到的插话，队列里还有）。
    pub(crate) fn stop_running(&self) -> bool {
        self.touch();
        let mut state = self.state.lock().unwrap();
        // 插话不留到下一次发送：这一轮不管是停止、失败还是被插件停下，模型没读到的用户插话都随即作为新一轮发出（开轮只取插话，
        // 排队的照旧等一轮正常跑完）。当自动唤醒闸门已闭合（用户主动停止或额度耗尽）时，滞留在 `next_step` 的后台通知
        // 不触发 `again`，而是留存等待用户下次主动继续，彻底消除停止/402 后的幽灵续跑。
        let flush_steering = if state.auto_wake_gate == AutoWakeGate::Open {
            !state.inbox.next_step.is_empty()
        } else {
            state
                .inbox
                .next_step
                .iter()
                .any(|item| !is_host_notice(item) && !is_background_notice(item))
        };
        state.running = false;
        state.subscription = None;
        state.maintenance = false;
        state.cancel = None;
        state.pending_network_retry = None;
        // 驱动没能记下这次调用的结局就退出了（见 Engine::drive 的 turn failed）：留着的增量不再属于任何调用
        state.streaming.clear();
        state.streaming_through = None;
        let again = (std::mem::take(&mut state.wake_requested) || flush_steering)
            && state.inbox.has_pending();
        state.restarting = again;
        LiveSession::broadcast(&mut state, FollowItem::Status { running: false });
        if !again && std::mem::take(&mut state.reported_running) {
            let _ = self.notify.send(Notice::Status(AgentStatus::Idle));
        }
        again
    }

    /// 当前这一轮的取消信号；不在运行时为 None。
    pub(crate) fn cancel_receiver(&self) -> Option<watch::Receiver<bool>> {
        self.state
            .lock()
            .unwrap()
            .cancel
            .as_ref()
            .map(watch::Sender::subscribe)
    }

    /// 下一轮换一个新的取消信号（上一轮的取消不带到下一轮）。
    pub(crate) fn renew_cancel(&self) {
        let mut state = self.state.lock().unwrap();
        if state.running {
            state.cancel = Some(watch::channel(false).0);
            state.cancel_reason = json!({ "kind": "user" });
            state.drop_claimed = false;
        }
    }

    /// 跟随会话：先补放 `after_seq` 之后的事件、当前这次模型调用已经推出的增量与一次运行状态，之后推记下的事件、
    /// 流式增量与运行状态。
    pub fn follow(&self, after_seq: i64) -> mpsc::UnboundedReceiver<FollowItem> {
        self.follow_from(after_seq, false)
    }

    /// 界面的跟随（`session.follow`）：同 [`LiveSession::follow`]，补放的是界面看到的事件（见 [`LiveSession::viewed_events`]）。
    pub fn follow_view(&self, after_seq: i64) -> mpsc::UnboundedReceiver<FollowItem> {
        self.follow_from(after_seq, true)
    }

    fn follow_from(&self, after_seq: i64, view: bool) -> mpsc::UnboundedReceiver<FollowItem> {
        let (sender, receiver) = mpsc::unbounded_channel();
        let mut state = self.state.lock().unwrap();
        let closers = if view {
            view_closers(&state)
        } else {
            Vec::new()
        };
        for event in state
            .events
            .iter()
            .chain(&closers)
            .filter(|event| event.seq as i64 > after_seq)
        {
            let _ = sender.send(FollowItem::Event {
                event: event_json(event),
            });
        }
        // 补放与登记在同一把锁里：增量的推送、事件的记下也拿这把锁，跟随者拿到的不漏也不重。先给事件再给增量：这次
        // 调用开始之前的事件本来就在它的增量之前，调用期间记下的别的事件（插话进队列等）与正文无关，挪到前面不影响拼出的正文
        for chunk in &state.streaming {
            let _ = sender.send(chunk.clone());
        }
        let _ = sender.send(FollowItem::Status {
            running: state.running,
        });
        state.followers.push(sender);
        receiver
    }

    /// 会话日志里的事件（插件按日志判断用；界面看的是 [`LiveSession::viewed_events`]）。
    pub fn events_json(&self) -> Vec<Value> {
        self.state
            .lock()
            .unwrap()
            .events
            .iter()
            .map(event_json)
            .collect()
    }

    /// 日志里 seq 在 `from_seq` 到 `to_seq` 之间的事件，两端都含，不给时不限。
    pub fn events_in(&self, from_seq: Option<u64>, to_seq: Option<u64>) -> Vec<Value> {
        self.state
            .lock()
            .unwrap()
            .events
            .iter()
            .filter(|event| from_seq.is_none_or(|from| event.seq >= from))
            .filter(|event| to_seq.is_none_or(|to| event.seq <= to))
            .map(event_json)
            .collect()
    }

    /// 模型此刻看得到的事件，按顺序（0.12 的 `session.surface`）。
    pub fn surface_events(&self) -> Vec<Value> {
        let state = self.state.lock().unwrap();
        crate::context::surface(&state.events)
            .into_iter()
            .map(|index| event_json(&state.events[index]))
            .collect()
    }

    /// 界面看到的事件（`session.events`、`session.follow` 的补放、分叉点）：日志，加上还没取写句柄时按恢复的规则补在后面
    /// 的事件。0.12 打开会话即取写锁、恢复并写盘，Rust 查看时不取写句柄，推给界面的就补上
    /// 这一批，不写盘：最后一轮没有结束时以 interrupted 闭合，再加 `session/end-seed`。之后取写句柄时按同一规则真正写下，
    /// seq 与内容相同（`session/end-seed` 的时间是写下的那一刻），界面只翻译 seq 在已交付之后的事件，不会重复显示。
    pub fn viewed_events(&self) -> Vec<Event> {
        let state = self.state.lock().unwrap();
        let mut events = state.events.clone();
        events.extend(view_closers(&state));
        events
    }

    /// 界面看到的事件，连同此刻内存里尚未落盘的助手流式文本增量（供远端中途接入对齐历史与接续增量）。
    ///
    /// 返回 `(events, streaming)`，每条 streaming 为 `(attempt_id, turn, step, text, through_index)`；
    /// 从同一把 `state` 锁里读取，与事件序号严格对齐，不漏不重。
    pub fn view_snapshot(&self) -> (Vec<Event>, Vec<(String, u64, u64, String, Option<u64>)>) {
        let state = self.state.lock().unwrap();
        let mut events = state.events.clone();
        events.extend(view_closers(&state));
        let mut streaming: Vec<(String, u64, u64, String, Option<u64>)> = Vec::new();
        for item in &state.streaming {
            if let FollowItem::Chunk {
                attempt_id,
                turn,
                step,
                chunk,
                ..
            } = item
            {
                if chunk["type"] != "text-delta" {
                    continue;
                }
                let Some(text) = chunk["text"].as_str() else {
                    continue;
                };
                if let Some(entry) = streaming
                    .iter_mut()
                    .find(|(id, t, s, _, _)| id == attempt_id && *t == *turn && *s == *step)
                {
                    entry.3.push_str(text);
                } else {
                    let through = state
                        .streaming_through
                        .as_ref()
                        .and_then(|(id, idx)| (id == attempt_id).then_some(*idx));
                    streaming.push((attempt_id.clone(), *turn, *step, text.to_owned(), through));
                }
            }
        }
        (events, streaming)
    }

    /// 会话此刻的模型可见历史（会话格式 v4 的消息，见 [`crate::context::model_messages`]）。guardian 送审时据此整理对话记录。
    ///
    /// 带着插件的消息投影：要最新的结果先 [`Engine::project_messages`]。
    pub fn model_messages(&self) -> Vec<Value> {
        crate::context::model_messages(&self.model_events())
    }

    /// 会话日志里的几个位置（0.12 `Session` 的同名只读字段）。
    pub fn lifecycle(&self) -> SessionLifecycle {
        let state = self.state.lock().unwrap();
        SessionLifecycle {
            inherited_event_count: inherited_count(&state.header, &state.events) as u64,
            first_live_seq: state.first_live_seq,
            first_lifecycle_seq: state.first_lifecycle_seq,
        }
    }

    /// 最后一个 `request/header` 的 `header`（0.12 的 `session.requestHeader()`）。
    pub fn request_header(&self) -> Option<Value> {
        crate::meter::latest_header(&self.state.lock().unwrap().events)
    }

    /// 最后一个 `request/context` 的内容（0.12 的 `session.requestContext()`）。
    pub fn request_context(&self) -> Option<Value> {
        let state = self.state.lock().unwrap();
        state
            .events
            .iter()
            .rev()
            .find(|event| event.kind == "request/context")
            .map(|event| event.data.clone())
    }

    /// 会话头（克隆一份）。插件沿 `parentSession` 找父会话等用。
    pub fn header(&self) -> Header {
        self.state.lock().unwrap().header.clone()
    }

    /// 这个会话的 agent 句柄（agent 与会话一一对应）。
    pub fn agent_ref(&self) -> AgentRef {
        AgentRef {
            id: self.id.clone(),
            cwd: self.state.lock().unwrap().header.cwd.clone(),
        }
    }
}

/// 分叉继承来的前缀的事件数（0.12 的 `inheritedEventCount`）：分叉出的会话里最后一个 `session/end-seed {inherited: true}` 之前的
/// 事件数，没有继承前缀的会话为 0。同 0.12 读会话时核对的：分叉出的会话头带 isSeeded。
fn inherited_count(header: &Header, events: &[Event]) -> usize {
    if !header.is_seeded {
        return 0;
    }
    events
        .iter()
        .rposition(|event| event.kind == "session/end-seed" && event.data["inherited"] == true)
        .unwrap_or(0)
}

/// 查看时补在后面的事件（见 [`LiveSession::viewed_events`]）：已经持有写句柄时为空。seq 接着日志排，时间同写下时：
/// 闭合事件沿用最后一个事件的时间，`session/end-seed` 取此刻。
fn view_closers(state: &SessionState) -> Vec<Event> {
    // 还没落盘的会话不是读出来的日志，没有要补的
    let Some(last) = state
        .events
        .last()
        .filter(|_| state.writer.is_none() && !state.fresh)
    else {
        return Vec::new();
    };
    let now = now_millis();
    resume_closers(&state.events)
        .into_iter()
        .zip(last.seq + 1..)
        .map(|(mut closer, seq)| {
            closer.seq = seq;
            if closer.time == 0 {
                closer.time = now;
            }
            closer
        })
        .collect()
}

/// 进行中的一轮（0.12 的 `agent-loop` 的 turnBoundary 投影：最后一个 `turn/start` 之后还没有 `turn/end`）。
pub(crate) fn open_turn(events: &[Event]) -> Option<u64> {
    let mut open = None;
    for event in events {
        match event.kind.as_str() {
            "turn/start" => open = event.data["turn"].as_u64(),
            "turn/end" => open = None,
            _ => {}
        }
    }
    open
}

/// 打开写句柄时的恢复（同 0.12 的 resume）：最后一轮没有结束（宿主崩溃）就以 interrupted 补上闭合事件（见
/// [`open_turn_closers`]）；最后一个事件不是 `session/end-seed` 时追加一个 `{}`。
pub(crate) fn resume_closers(events: &[Event]) -> Vec<Event> {
    let Some(last) = events.last() else {
        return Vec::new();
    };
    let mut closers = open_turn_closers(events, Closing::Interrupted);
    let ends_with_marker = closers.is_empty() && last.kind == "session/end-seed";
    if !ends_with_marker {
        closers.push(Event::new("session/end-seed", json!({})));
    }
    closers
}

/// 给打开的一轮补闭合事件的原因（0.12 的 openTurnClosers 的 cause）：宿主崩溃后恢复，或分叉继承的前缀停在一轮中间。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Closing {
    Interrupted,
    Forked,
}

impl Closing {
    fn kind(self) -> &'static str {
        match self {
            Closing::Interrupted => "interrupted",
            Closing::Forked => "forked",
        }
    }

    /// 补的工具结果给模型看的说明：调用已经记下（结果未知）与没有记下开始。
    fn texts(self) -> (&'static str, &'static str) {
        match self {
            Closing::Interrupted => (
                "The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.",
                "The tool call was interrupted before it started. Retry it if it is still needed.",
            ),
            Closing::Forked => (
                "The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.",
                "The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.",
            ),
        }
    }
}

/// 最后一轮没有结束时的闭合事件（0.12 的 openTurnClosers）：没有结果的工具调用记为结果未知或未开始、结束打开的步骤、
/// 以 `cause` 结束这一轮；seq 接着日志，时间沿用最后一个事件的。一轮都结束了时为空。
pub(crate) fn open_turn_closers(events: &[Event], cause: Closing) -> Vec<Event> {
    let (started_text, not_started_text) = cause.texts();
    let Some(last) = events.last() else {
        return Vec::new();
    };
    let mut open_turn: Option<u64> = None;
    let mut open_step: Option<(u64, u64)> = None;
    // 待结果的工具调用，按助手回复里的顺序：callId → (turn, step, tool/call 的 seq)
    let mut pending: Vec<(String, u64, u64, Option<u64>)> = Vec::new();
    for event in events {
        let number = |key: &str| event.data[key].as_u64().unwrap_or(0);
        match event.kind.as_str() {
            "turn/start" => {
                open_turn = Some(number("turn"));
                pending.clear();
            }
            "turn/end" => {
                open_turn = None;
                open_step = None;
                pending.clear();
            }
            "step/start" => open_step = Some((number("turn"), number("step"))),
            "step/end" => {
                open_step = None;
                pending.clear();
            }
            "assistant/message" => {
                for block in event.data["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if block["type"] == "tool-call" {
                        let id = block["id"].as_str().unwrap_or_default().to_owned();
                        pending.push((id, number("turn"), number("step"), None));
                    }
                }
            }
            "tool/call" => {
                let id = event.data["callId"].as_str().unwrap_or_default();
                if let Some(entry) = pending.iter_mut().find(|entry| entry.0 == id) {
                    entry.3 = Some(event.seq);
                }
            }
            "tool/result" if event.surface_op == Some(ftai_session::SurfaceOp::Append) => {
                let id = event.data["message"]["source"]["callId"]
                    .as_str()
                    .unwrap_or_default();
                let (turn, step) = (number("turn"), number("step"));
                pending.retain(|entry| !(entry.0 == id && entry.1 == turn && entry.2 == step));
            }
            _ => {}
        }
    }
    let time = last.time;
    let mut seq = last.seq + 1;
    let mut closers = Vec::new();
    if let Some(turn) = open_turn {
        for (call_id, call_turn, step, call_seq) in pending {
            let started = call_seq.is_some();
            let message = json!({
                "id": format!("{}-tool-result-{call_id}-{seq}", cause.kind()),
                "role": "tool",
                "toolCallId": call_id,
                "isError": true,
                "source": { "kind": "tool", "callId": call_id },
                "content": [{ "type": "text", "text": if started { started_text } else { not_started_text } }],
            });
            let error = if started {
                json!({ "name": "ToolOutcomeUnknownError", "code": "TOOL_OUTCOME_UNKNOWN" })
            } else {
                json!({ "name": "ToolNotStartedError", "code": "TOOL_NOT_STARTED" })
            };
            let mut closer = Event::surface(
                "tool/result",
                json!({ "turn": call_turn, "step": step, "message": message, "error": error }),
            );
            if let Some(call_seq) = call_seq {
                closer = closer.citing(vec![call_seq]);
            }
            closer.time = time;
            closers.push(closer);
            seq += 1;
        }
        if let Some((step_turn, step)) = open_step {
            let mut end = Event::new("step/end", json!({ "turn": step_turn, "step": step }));
            end.time = time;
            closers.push(end);
        }
        let mut end = Event::new(
            "turn/end",
            json!({ "turn": turn, "reason": { "kind": cause.kind() } }),
        );
        end.time = time;
        closers.push(end);
    }
    closers
}

/// 新会话的 id（同界面与 0.12 的写法 `session-<uuid>`）：插件自己建会话时用。
pub fn new_session_id() -> String {
    format!("session-{}", uuid::Uuid::new_v4())
}

/// 宿主上的会话与它们的依赖。
pub struct Engine {
    /// Agent 核心插件的上下文：分发扩展点、起会话的后台任务。
    pub(crate) ctx: Context,
    pub(crate) registry: Arc<ToolRegistry>,
    pub(crate) store: SessionStore,
    /// 数据目录（FTAI_HOST_HOME）：命令的 `FTAI_HOST_HOME` 等变量用（crate::shell）。
    pub(crate) data_home: PathBuf,
    /// 没有指定目录的会话的工作目录（宿主的当前目录，同 0.12 的 workingDirectory.defaultDirectory）。
    pub(crate) default_cwd: PathBuf,
    /// 托管 worktree 所在的目录（0.12 的托管 worktree 目录）：这些目录下的工作目录不在了时不退回项目目录、这一轮报错
    /// （见 crate::working_directory）；会话换进这里它项目仓库的 worktree 时可写根跟过去（见 crate::permissions）。
    pub(crate) managed_worktree_roots: Vec<PathBuf>,
    pub(crate) http: reqwest::Client,
    /// 模型路由服务：发送时按会话选的 provider 与模型找路由。
    pub(crate) routes: Arc<ModelRoutes>,
    /// profile 补丁：新会话的默认模型存在这里（同 0.12 的 agent-default-model）。
    pub(crate) profile: ProfilePatch,
    pub(crate) interactions: Arc<Interactions>,
    /// 宿主在退出（[`crate::turn::stop_for_exit`]）：不再开新的轮次，取消的轮次记 interrupted。
    pub(crate) exiting: AtomicBool,
    /// 插件危险能力的授权（插件宿主给出，见 [`crate::plugin_grants`]）：没有时插件切不到完全访问。
    pub(crate) plugin_grants:
        std::sync::RwLock<Option<Arc<dyn crate::plugin_grants::PluginGrants>>>,
    /// 自动审查者（见 crate::approval）。
    pub(crate) approvals: Arc<Approvals>,
    /// 用户全局的工作区说明所在的目录。
    pub(crate) homes: Homes,
    /// 已经警告过容量配置撑不起按压力压缩的模型（`provider/model`），每个只警告一次。
    pub(crate) warned_targets: Mutex<HashSet<String>>,
    /// 命令 id 的前缀与计数（0.12 的 `commands` 的 `cmd-<实例>-<序号>`：前缀每个宿主进程随机一个，续写的会话不会重复）。
    command_token: String,
    command_seq: AtomicU64,
    /// 本进程里常驻的子 agent（0.12 的 `subagent` 的 SubagentManager.resident），见 crate::subagent。
    pub(crate) subagents: Mutex<crate::subagent::Residents>,
    /// 插件经 `agents.create`、`resume` 拿着的 agent → 持有它的 agent（顶层为 None），见 crate::driving。拿着的不按空闲卸下。
    pub(crate) plugin_agents: Mutex<HashMap<String, Option<String>>>,
    /// 插件给拿着的 agent 的命令加的环境变量（`agents.create`、`resume` 的 `env`），随持有一起撤掉，见 [`Engine::command_env_of`]。
    command_env: Mutex<HashMap<String, Arc<AgentCommandEnv>>>,
    /// 插件经 `sessions.enter`、`fork` 拿着的会话：不按空闲卸下，见 [`Engine::release_session`]。
    plugin_sessions: Mutex<HashSet<String>>,
    /// 插件登记的消息投影（crate::projection）。
    pub(crate) projections: Arc<MessageProjections>,
    /// Agent 预设：名册、默认预设与内存里每个会话用的预设（crate::presets）。
    pub(crate) presets: Arc<crate::presets::Presets>,
    live: Mutex<HashMap<String, Arc<LiveSession>>>,
    lifecycles: Lifecycles,
    /// 会话目录（见 crate::catalog），活着的会话随记随折，其余在取快照时从磁盘核对。
    catalog: Arc<Catalog>,
    /// 进行中的工具调用（按 token）：插件拿 token 回来调用宿主服务时（如 `fs.writeBytes`）据此找回这次调用。
    executions: Arc<Mutex<HashMap<String, Registered>>>,
    /// 正在永久删除的会话 id 集合：阻止并发删除、阻止删除途中被重新加载或启动新步骤。
    deleting: Arc<Mutex<HashSet<String>>>,
    /// 只读模式下主目录里仍可读的目录（crate::sandbox::scope），宿主启动时按环境变量取定。
    pub(crate) sandbox_homes: crate::sandbox::scope::Homes,
    /// 任一会话的自动唤醒闸门变更时递增，供轻量后台状态订阅按需推送，不加载冷会话。
    auto_wake_notify: watch::Sender<u64>,
}

/// 删除锁守卫：无论正常结束还是提前返回，离开作用域时都释放 `deleting` 中的会话 id。
struct DeletingGuard {
    deleting: Arc<Mutex<HashSet<String>>>,
    ids: Vec<String>,
}

impl Drop for DeletingGuard {
    fn drop(&mut self) {
        let mut set = self.deleting.lock().unwrap();
        for id in &self.ids {
            set.remove(id);
        }
    }
}

/// 登记着的一次调用，带着「替我审批」在执行前审查放行的提权：工具体内为这次提权申请时凭它批准，用一次就没了，调用结束随
/// 登记一起撤掉，不会留给后来同 id 的调用。
struct Registered {
    exec: ToolExecution,
    escalation: bool,
    /// 声明了可以申请提权的插件工具在执行之前为这次调用定下的模式（crate::sandbox::escalate），`fs.writeBytes` 按它围住；
    /// 其余调用没有，按会话的常设模式。
    mode: Option<SandboxMode>,
}

/// 一次登记着的工具调用：派发时登记，执行结束、超时或这一轮取消把它丢掉时撤掉。
pub(crate) struct Running {
    executions: Arc<Mutex<HashMap<String, Registered>>>,
    token: String,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.executions.lock().unwrap().remove(&self.token);
    }
}

impl Engine {
    pub fn new(
        ctx: Context,
        data_home: &Path,
        agents_home: &Path,
        default_cwd: PathBuf,
        http: reqwest::Client,
        routes: Arc<ModelRoutes>,
    ) -> Engine {
        Engine {
            ctx,
            registry: Arc::new(ToolRegistry::default()),
            store: SessionStore::new(data_home),
            data_home: data_home.to_path_buf(),
            default_cwd,
            managed_worktree_roots: vec![data_home.join("worktrees")],
            http,
            routes,
            profile: ProfilePatch::new(data_home),
            interactions: Arc::default(),
            exiting: AtomicBool::new(false),
            plugin_grants: std::sync::RwLock::new(None),
            approvals: Arc::default(),
            homes: Homes::new(data_home, agents_home),
            warned_targets: Mutex::new(HashSet::new()),
            command_token: uuid::Uuid::new_v4().to_string()[..8].to_owned(),
            command_seq: AtomicU64::new(0),
            subagents: Mutex::new(crate::subagent::Residents::default()),
            plugin_agents: Mutex::new(HashMap::new()),
            command_env: Mutex::new(HashMap::new()),
            plugin_sessions: Mutex::new(HashSet::new()),
            projections: Arc::default(),
            presets: Arc::new(crate::presets::Presets::new(data_home)),
            live: Mutex::new(HashMap::new()),
            lifecycles: Arc::default(),
            catalog: Arc::default(),
            executions: Arc::default(),
            deleting: Arc::default(),
            sandbox_homes: crate::sandbox::scope::Homes::from_env(data_home),
            auto_wake_notify: watch::channel(0).0,
        }
    }

    /// 更新指定会话的自动唤醒闸门并在发生变化时广播轻量变更通知。
    pub(crate) fn set_auto_wake_gate(&self, session: &LiveSession, gate: AutoWakeGate) {
        if session.set_auto_wake_gate(gate) {
            self.auto_wake_notify
                .send_modify(|rev| *rev = rev.wrapping_add(1));
        }
    }

    /// 仅当该会话因额度耗尽暂停自动唤醒时解除，不覆写用户主动停止。
    pub(crate) fn clear_quota_gate(&self, session: &LiveSession) {
        if session.clear_quota_gate() {
            self.auto_wake_notify
                .send_modify(|rev| *rev = rev.wrapping_add(1));
        }
    }

    /// 读取内存中会话的自动唤醒闸门；不在内存里的冷会话返回 `Open`，绝不触盘。
    pub(crate) fn auto_wake_gate_of(&self, session_id: &str) -> AutoWakeGate {
        self.live(session_id)
            .map_or(AutoWakeGate::Open, |session| session.auto_wake_gate())
    }

    pub(crate) fn watch_auto_wake(&self) -> watch::Receiver<u64> {
        self.auto_wake_notify.subscribe()
    }

    /// 该会话是否正处于永久删除流程中。
    pub(crate) fn is_deleting(&self, id: &str) -> bool {
        self.deleting.lock().unwrap().contains(id)
    }

    /// 宿主数据目录（`FTAI_HOST_HOME`）。
    pub fn data_home(&self) -> &Path {
        &self.data_home
    }

    /// Agent 预设（crate::presets）。
    pub fn presets(&self) -> &Arc<crate::presets::Presets> {
        &self.presets
    }

    /// 一个会话此刻的预设：在内存里的按内存里的，不在的从日志读；没有这个会话时为 None。
    pub fn session_preset(&self, id: &str) -> anyhow::Result<Option<String>> {
        if let Some(preset) = self.presets.preset_of(id) {
            return Ok(Some(preset));
        }
        match self.read_session(id) {
            Ok(read) => Ok(Some(crate::presets::recorded(&read.header, &read.events))),
            Err(ReadError::NotFound) => Ok(None),
            Err(ReadError::Unreadable(error)) => Err(error),
        }
    }

    /// 按 token 找进行中的工具调用；调用已经结束或 token 不对时为 None。
    pub fn execution(&self, token: &str) -> Option<ToolExecution> {
        self.executions
            .lock()
            .unwrap()
            .get(token)
            .map(|registered| registered.exec.clone())
    }

    /// 登记一次开始执行的工具调用，返回的守卫丢掉时撤掉。`escalation` 是这次调用的提权已由审查者放行。
    pub(crate) fn running(&self, exec: &ToolExecution, escalation: bool) -> Running {
        self.executions.lock().unwrap().insert(
            exec.token.clone(),
            Registered {
                exec: exec.clone(),
                escalation,
                mode: None,
            },
        );
        Running {
            executions: self.executions.clone(),
            token: exec.token.clone(),
        }
    }

    /// 记下进行中的这次调用定下的模式（crate::sandbox::escalate）；调用已经结束时什么也不做。
    pub(crate) fn decide_mode(&self, token: &str, mode: SandboxMode) {
        if let Some(registered) = self.executions.lock().unwrap().get_mut(token) {
            registered.mode = Some(mode);
        }
    }

    /// 进行中的这次调用定下的模式；不是声明了可以申请提权的插件工具、或调用已经结束时为 None。
    pub(crate) fn decided_mode(&self, token: &str) -> Option<SandboxMode> {
        self.executions
            .lock()
            .unwrap()
            .get(token)
            .and_then(|registered| registered.mode)
    }

    /// 取走一个会话里进行中的这次调用由审查者放行的提权（只能取一次）；没有时为 false。
    pub(crate) fn take_escalation(&self, session_id: &str, call_id: &str) -> bool {
        self.executions
            .lock()
            .unwrap()
            .values_mut()
            .find(|registered| {
                registered.exec.agent.id == session_id && registered.exec.call_id == call_id
            })
            .is_some_and(|registered| std::mem::take(&mut registered.escalation))
    }

    pub fn interactions(&self) -> &Interactions {
        &self.interactions
    }

    /// 下一个命令 id。
    pub(crate) fn mint_command_id(&self) -> String {
        let seq = self.command_seq.fetch_add(1, Ordering::Relaxed) + 1;
        format!("cmd-{}-{seq}", self.command_token)
    }

    /// 会话此刻生效的权限（预设、沙箱模式、审批策略与可写根，见 crate::permissions）；会话不在时为 None。
    pub fn permissions(&self, id: &str) -> anyhow::Result<Option<Permissions>> {
        Ok(self.session(id)?.map(|session| {
            let state = session.state.lock().unwrap();
            Permissions::of(
                state.header.cwd.as_deref(),
                &self.default_cwd,
                &state.events,
                &self.managed_worktree_roots,
            )
        }))
    }

    /// 一个 agent 现在用的模型（0.12 工具里的 `session.requestHeader()?.config ?? agent.options`）。插件把图片放进工具
    /// 结果之前据此判断收不收图（0.12 的 browser 截图与 MCP 图片）。agent 不在宿主上、还没有路由时为 None。
    pub fn current_model(&self, agent_id: &str) -> Option<CurrentModel> {
        let session = self.live.lock().unwrap().get(agent_id)?.clone();
        let (provider, model, _) = latest_route(&session.state.lock().unwrap().events)?;
        let images = self.routes.accepts_images(&provider, &model);
        Some(CurrentModel {
            provider,
            model,
            images,
        })
    }

    /// 按会话事件算这一步将用的模型（`agent/request` 的默认结论，监听者改判的不算），不要求会话在跑。组装提示词时用它：
    /// 换了模型的第一步，请求头要到组装之后才写，[`Self::current_model`] 那时还是上一次请求的模型。还没有选择时为 None。
    pub fn upcoming_model(&self, events: &[Event]) -> Option<CurrentModel> {
        let selection = crate::turn::proposed_selection(events);
        let provider = selection["provider"].as_str().filter(|s| !s.is_empty())?;
        let model = selection["model"].as_str().filter(|s| !s.is_empty())?;
        let images = self.routes.accepts_images(provider, model);
        Some(CurrentModel {
            provider: provider.to_owned(),
            model: model.to_owned(),
            images,
        })
    }

    pub fn registry(&self) -> &Arc<ToolRegistry> {
        &self.registry
    }

    pub fn context(&self) -> &Context {
        &self.ctx
    }

    /// 没有指定目录的会话的工作目录（0.12 的 workingDirectory.defaultDirectory）：导入没有项目目录的会话时用它。
    pub fn default_cwd(&self) -> &Path {
        &self.default_cwd
    }

    /// 会话目录变了（建了会话、开始或结束运行）：通知订阅者重新取快照。插件绕过核心直接写了会话（导入器经
    /// `SessionStore` 写下导入的会话）后也调它，界面的会话列表随之刷新。
    pub fn catalog_changed(&self) {
        self.catalog.changed();
    }

    /// 开始在后台建、跟进正文搜索的索引（见 crate::session_search）。
    pub(crate) fn start_search_index(&self) {
        self.catalog.search.start(&self.data_home);
    }

    /// 按标题与正文搜没归档的会话。读索引，不要在异步任务里直接调。
    pub fn search_sessions(&self, query: &str) -> SessionSearchResult {
        let archived = self
            .ctx
            .get(SESSION_WORKSPACES)
            .map(|workspaces| workspaces.archived_session_ids().into_iter().collect())
            .unwrap_or_default();
        let sessions = self.catalog.searchable(&self.store, &archived);
        self.catalog.search.search(query, &sessions)
    }

    pub fn watch_catalog(&self) -> mpsc::UnboundedReceiver<()> {
        self.catalog.watch()
    }

    /// 扫描会话目录，返回当前满足网络错误自动重试时间窗口的候选会话 id（读盘，须在阻塞线程调用）。
    pub(crate) fn network_retry_candidates(&self, now_ms: u64, window_ms: u64) -> Vec<String> {
        self.catalog
            .network_retry_candidates(&self.store, now_ms, window_ms)
    }

    /// 本进程内存里的会话（0.12 的 `sessions.get`）：不从磁盘读、不取写锁，也不算一次取用（空闲时长不重算）。问有没有在
    /// 进行的工作时用，没在内存里的会话什么都没在跑。拿着返回的会话时它不会被卸下，用完就放掉。
    pub fn live(&self, id: &str) -> Option<Arc<LiveSession>> {
        self.live.lock().unwrap().get(id).cloned()
    }

    /// 这个 agent 还被插件拿着。
    pub fn plugin_agents_held(&self, id: &str) -> bool {
        self.plugin_agents.lock().unwrap().contains_key(id)
    }

    /// 插件进程退出：持有者都没了，插件拿着的 agent 回到普通的空闲卸下，插件给它们的环境变量随之撤掉。
    pub fn release_plugin_agents(&self) {
        self.plugin_agents.lock().unwrap().clear();
        self.plugin_sessions.lock().unwrap().clear();
        self.command_env.lock().unwrap().clear();
    }

    /// 放开一部分插件拿着的 agent 与会话（外部应用的应用进程退出时，它建的、续上的那些）：同 [`Engine::release_plugin_agents`]，
    /// 别的进程拿着的不动。
    pub fn release_plugin_agents_of(&self, ids: &[String]) {
        let mut agents = self.plugin_agents.lock().unwrap();
        let mut sessions = self.plugin_sessions.lock().unwrap();
        let mut env = self.command_env.lock().unwrap();
        for id in ids {
            agents.remove(id);
            sessions.remove(id);
            env.remove(id);
        }
    }

    /// 插件给这个 agent 的命令加的环境变量（[`AgentCommandEnv`]）：换掉之前给的。
    pub(crate) fn set_command_env(&self, id: &str, env: AgentCommandEnv) {
        self.command_env
            .lock()
            .unwrap()
            .insert(id.to_owned(), Arc::new(env));
    }

    /// 插件放手这个 agent：它给的环境变量撤掉。
    pub(crate) fn clear_command_env(&self, id: &str) {
        self.command_env.lock().unwrap().remove(id);
    }

    /// 模型在这个会话里跑的命令要加的、插件给的环境变量：这个会话自己的，没有时沿 `parentSession` 往上找（子 agent 的命令
    /// 同它所在的会话），只看在内存里的会话（子会话跑着时父会话都在）。
    pub(crate) fn command_env_of(&self, id: &str) -> Option<Arc<AgentCommandEnv>> {
        // 层数上限防的是会话头写成环，子 agent 的委派深度远小于它
        const ANCESTRY_LIMIT: usize = 32;
        let mut current = id.to_owned();
        for _ in 0..ANCESTRY_LIMIT {
            if let Some(env) = self.command_env.lock().unwrap().get(&current) {
                return Some(env.clone());
            }
            current = self.live(&current)?.header().parent_session?;
        }
        None
    }

    /// 校验新会话（0.12 的 `sessions.prepare`）：id 没人用，工作目录是绝对路径。不进内存，血缘不经这里。
    pub fn prepare_session(
        &self,
        id: Option<String>,
        cwd: Option<String>,
    ) -> anyhow::Result<PreparedSession> {
        let id = id.unwrap_or_else(new_session_id);
        // 空 id 往后走会先留下一个活的会话，到第一次写才失败（同 `agents.create`）
        if id.is_empty() {
            return Err(ApiError::new("invalid_params", "a session id must not be empty").into());
        }
        self.ensure_new_session(&id)?;
        let cwd = cwd.map_or_else(|| self.default_cwd.clone(), PathBuf::from);
        if !cwd.is_absolute() {
            return Err(ApiError::new(
                "invalid_params",
                format!("session cwd must be absolute: {}", cwd.display()),
            )
            .into());
        }
        Ok(PreparedSession {
            id,
            created_at: now_millis(),
            cwd: cwd.to_string_lossy().into_owned(),
        })
    }

    /// 把校验过的会话放进内存（0.12 的 `sessions.enter`）：分发任务发 `session/created`。还没落盘，第一次写时才写下；不发
    /// `agent/created`，第一次被驱动时以 startup 发。`prepare` 之后可能有别的会话占了这个 id，再核对一次。
    pub fn enter_session(&self, prepared: &PreparedSession) -> anyhow::Result<()> {
        self.ensure_new_session(&prepared.id)?;
        let header = Header::new(&prepared.id, prepared.created_at, Some(&prepared.cwd));
        let session = self.insert(header, Vec::new(), true);
        session.state.lock().unwrap().startup = true;
        self.hold_session(&prepared.id);
        Ok(())
    }

    fn ensure_new_session(&self, id: &str) -> anyhow::Result<()> {
        if self.live(id).is_some() || self.store.find(id).is_some() {
            return Err(
                ApiError::new("session/exists", format!("session {id} already exists")).into(),
            );
        }
        Ok(())
    }

    /// 插件拿着这个会话：不按空闲卸下。
    pub fn hold_session(&self, id: &str) {
        self.plugin_sessions.lock().unwrap().insert(id.to_owned());
    }

    /// 放开插件拿着的会话：下一次核对时卸下，有人在用时那一次核对会留下它。
    pub fn release_session(&self, id: &str) {
        self.plugin_sessions.lock().unwrap().remove(id);
        if let Some(session) = self.live(id) {
            session.expire_idle();
        }
    }

    /// 本进程内存里的全部会话（含子 agent 的），同 [`Engine::live`]，顺序不定。插件启用时据此接管已在内存里的会话。
    pub fn live_sessions(&self) -> Vec<Arc<LiveSession>> {
        self.live.lock().unwrap().values().cloned().collect()
    }

    /// 活着的会话；不在内存里时从磁盘读出来（只读，发送时才取写句柄）。都没有时为 None。取用一次，空闲时长从此刻重算。
    pub fn session(&self, id: &str) -> anyhow::Result<Option<Arc<LiveSession>>> {
        if self.is_deleting(id) {
            return Ok(None);
        }
        let session = match self.live(id) {
            Some(session) => session,
            None => {
                let Some(loaded) = self.store.read(id)? else {
                    return Ok(None);
                };
                if self.is_deleting(id) {
                    return Ok(None);
                }
                self.insert(loaded.header, loaded.events, false)
            }
        };
        session.touch();
        Ok(Some(session))
    }

    /// 放进内存里的会话表；已有时返回已有的。`fresh` 见 [`SessionState::fresh`]。
    fn insert(&self, header: Header, events: Vec<Event>, fresh: bool) -> Arc<LiveSession> {
        let mut inserted = false;
        let mut live = self.live.lock().unwrap();
        let session = live
            .entry(header.id.clone())
            .or_insert_with(|| {
                inserted = true;
                let (notify, mut notified) = mpsc::unbounded_channel::<Notice>();
                // 先发 session/created，再按落盘顺序逐条分发 session/event（会话的投影，含 TS 插件的，由它驱动），会话
                // 卸下、发送端随之丢掉后发 session/disposed。同一个会话上一次进出内存的通知发完才开始
                let ctx = self.ctx.clone();
                let lifecycles = self.lifecycles.clone();
                let order = lifecycles
                    .lock()
                    .unwrap()
                    .entry(header.id.clone())
                    .or_default()
                    .clone();
                let created = header.clone();
                // 分发任务自己折一份收件箱，算每次改动删掉了哪些消息。交出的分叉要把种子再记一遍，从空的折起
                let mut pending = if fresh {
                    Inbox::default()
                } else {
                    Inbox::fold(&events)
                };
                let mut turn = last_turn(&events);
                self.ctx.spawn(async move {
                    let slot = order.clone().lock_owned().await;
                    let session_id = created.id.clone();
                    let agent = AgentRef {
                        id: session_id.clone(),
                        cwd: created.cwd.clone(),
                    };
                    ctx.emit::<SessionCreated>(created).await;
                    ctx.emit::<SessionCreatedPoint>(agent.clone()).await;
                    while let Some(notice) = notified.recv().await {
                        let (event, seeding) = match notice {
                            Notice::Event { event, seeding } => (event, seeding),
                            Notice::Flush => {
                                // 写入不等这里；调用方要失败结果时走 `ctx.sessions.flush`
                                let flushed = ctx
                                    .serial::<SessionFlushPoint, RemoteError>(agent.clone())
                                    .await;
                                if let Err(error) = flushed {
                                    tracing::warn!(
                                        session = session_id,
                                        "session/flush listener failed: {error}"
                                    );
                                }
                                continue;
                            }
                            Notice::Status(status) => {
                                let agent = agent.clone();
                                ctx.emit::<AgentStatusPoint>(AgentStatusChange { agent, status })
                                    .await;
                                continue;
                            }
                            Notice::Barrier(reached) => {
                                let _ = reached.send(());
                                continue;
                            }
                        };
                        let notice = SessionEventNotice {
                            session_id: session_id.clone(),
                            event: event_json(&event),
                        };
                        ctx.emit::<SessionEventPoint>(notice).await;
                        match event.kind.as_str() {
                            "turn/start" => turn = event.data["turn"].as_u64().unwrap_or(turn),
                            "agent/inbox/spliced" if seeding => pending.apply(&event.data),
                            "agent/inbox/spliced" => {
                                let (inserted, claimed, discarded) =
                                    inbox_notices(&mut pending, &event.data);
                                for message in claimed {
                                    let agent = agent.clone();
                                    let claimed = AgentInboxClaimed {
                                        agent,
                                        message,
                                        turn,
                                    };
                                    ctx.emit::<AgentInboxClaimedPoint>(claimed).await;
                                }
                                for message in discarded {
                                    let agent = agent.clone();
                                    let change = AgentInboxChange { agent, message };
                                    ctx.emit::<AgentInboxDiscarded>(change).await;
                                }
                                for message in inserted {
                                    let agent = agent.clone();
                                    let change = AgentInboxChange { agent, message };
                                    ctx.emit::<AgentInboxInserted>(change).await;
                                }
                            }
                            _ => {}
                        }
                    }
                    ctx.emit::<SessionDisposed>(session_id.clone()).await;
                    ctx.emit::<SessionDisposedPoint>(agent.clone()).await;
                    ctx.emit::<AgentDisposedPoint>(AgentDisposed { agent })
                        .await;
                    drop(slot);
                    // 表里一份、这里一份：没有下一次在等
                    let mut lifecycles = lifecycles.lock().unwrap();
                    if lifecycles.get(&session_id).is_some_and(|entry| {
                        Arc::ptr_eq(entry, &order) && Arc::strong_count(&order) == 2
                    }) {
                        lifecycles.remove(&session_id);
                    }
                });
                let inbox = Inbox::fold(&events);
                let request_generation = crate::compaction::content_generation(&events);
                let first_live_seq = events.len() as u64;
                // 新分叉的从它自己的继承标记算；读进来的会话从整份日志之后算（同 0.12 的 firstLifecycleSeq）
                let first_lifecycle_seq = if fresh && header.is_seeded {
                    inherited_count(&header, &events) as u64
                } else {
                    first_live_seq
                };
                Arc::new(LiveSession {
                    id: header.id.clone(),
                    state: Mutex::new(SessionState {
                        header,
                        events,
                        writer: None,
                        fresh,
                        discarded: false,
                        running: false,
                        maintenance: false,
                        cancel: None,
                        cancel_reason: json!({ "kind": "user" }),
                        inbox,
                        wake_requested: false,
                        requested: false,
                        request_generation,
                        announced: false,
                        startup: false,
                        instructions: None,
                        staged_files: HashMap::new(),
                        max_tokens: None,
                        projected: Projected::default(),
                        first_live_seq,
                        first_lifecycle_seq,
                        reported_running: false,
                        restarting: false,
                        seeding: false,
                        drop_claimed: false,
                        followers: Vec::new(),
                        streaming: Vec::new(),
                        streaming_through: None,
                        pending_network_retry: None,
                        auto_wake_gate: AutoWakeGate::Open,
                        subscription: None,
                        queued_subscriptions: HashMap::new(),
                    }),
                    notify,
                    catalog: self.catalog.clone(),
                    directory: tokio::sync::Mutex::new(()),
                    admission: tokio::sync::Mutex::new(()),
                    introducing: tokio::sync::Mutex::new(()),
                    projecting: tokio::sync::Mutex::new(()),
                    steered: tokio::sync::Notify::new(),
                    used: Mutex::new(Instant::now()),
                })
            })
            .clone();
        drop(live);
        // 记下它的预设、套上预设的组合：在会话表的锁外做，套的时候注册表会回来问会话的预设
        if inserted {
            let state = session.state.lock().unwrap();
            let (header, events) = (state.header.clone(), state.events.clone());
            drop(state);
            self.presets
                .bind(&self.registry, &session.id, &header, &events);
            crate::orchestrator::loaded(self, &session.id, &events);
        }
        session
    }

    /// 会话日志的规范 JSONL 正文：会话头与全部事件各一行（同 0.12 的会话导出；反馈附带会话历史用）。从磁盘现读，不放进
    /// 内存里的会话表：本宿主的写入同步落盘，别的进程（如 0.12 宿主）写的也读得到。没有这个会话时为 None。
    pub fn log_text(&self, id: &str) -> anyhow::Result<Option<String>> {
        let Some(loaded) = self.store.read(id)? else {
            return Ok(None);
        };
        let mut text = serde_json::to_string(&loaded.header)?;
        text.push('\n');
        for event in &loaded.events {
            text.push_str(&event.to_line());
            text.push('\n');
        }
        Ok(Some(text))
    }

    /// 只读地读会话（0.12 的 `sessionQuery.readSession`）：不读进内存、不取写锁，也不算一次取用。读的是哪一份见
    /// [`Engine::read_recorded`]。
    pub fn read_session(&self, id: &str) -> Result<SessionRead, ReadError> {
        self.read_recorded(id, self.live(id).as_deref())
    }

    /// 存着的全部会话（插件读历史会话，0.12 的 `sessionPersistence.list`）：会话头与日志文件的戳，含子 agent 的会话，不读正文、
    /// 不排序。还没落盘的新会话不在其中，读不出的跳过（同 [`SessionStore::list`]）。读盘，不要在异步任务里直接调。
    pub fn stored_sessions(&self) -> Vec<StoredSession> {
        self.store
            .list()
            .into_iter()
            .filter_map(|listed| {
                Some(StoredSession {
                    stamp: listed.stamp()?,
                    header: listed.header,
                })
            })
            .collect()
    }

    /// 存着的一个会话（0.12 的 `sessionPersistence.stat`）；没有或还没落盘时为 None。
    pub fn stored_session(&self, id: &str) -> Option<StoredSession> {
        let listed = self.store.find(id)?;
        Some(StoredSession {
            stamp: listed.stamp()?,
            header: listed.header,
        })
    }

    /// 只读地读存着的会话，连同读之前取的戳（0.12 的 `sessionPersistence.open(id, 'read')` 与句柄的 `read`）。先取戳再读：
    /// 日志只追加，读到的不会比戳旧，插件拿戳判断变没变时只会多读、不会漏读。没有或还没落盘时为 None。读的是哪一份同
    /// [`Engine::read_session`]。
    pub fn read_stored(&self, id: &str) -> Result<Option<(StoredSession, SessionRead)>, ReadError> {
        let Some(stored) = self.stored_session(id) else {
            return Ok(None);
        };
        match self.read_session(id) {
            Ok(read) => Ok(Some((stored, read))),
            Err(ReadError::NotFound) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// 会话此刻已经记下的日志，只读（会话读取与终端起进程前取目录共用）。`live` 是内存里的这个会话（有的话）：
    /// - 这个宿主持有写句柄时用内存里的：写入同步落盘，与磁盘上的一致；还没落盘的会话也用内存里的，那就是它的全部；
    /// - 不是写方时从磁盘现读，不用内存里缓存的：并存期 0.12 可能刚写过；
    /// - 读进来的会话磁盘上却没有了，说明日志没了或读不出来，报 [`ReadError::Unreadable`]，不拿缓存的冒充；内存里也没有
    ///   时报 [`ReadError::NotFound`]。
    pub(crate) fn read_recorded(
        &self,
        id: &str,
        live: Option<&LiveSession>,
    ) -> Result<SessionRead, ReadError> {
        if let Some(session) = live {
            let state = session.state.lock().unwrap();
            if state.writer.is_some() || state.fresh {
                return Ok(SessionRead::new(state.header.clone(), state.events.clone()));
            }
        }
        match self.store.read(id).map_err(ReadError::Unreadable)? {
            Some(loaded) => Ok(SessionRead::new(loaded.header, loaded.events)),
            None if live.is_some() => Err(ReadError::Unreadable(anyhow::anyhow!(
                "session {id} cannot be read from disk"
            ))),
            None => Err(ReadError::NotFound),
        }
    }

    /// 插件记录（0.12 的 `appendPluginRecord`）：追加一条可忽略的事件，模型看不到，卸载插件后会话照常打开。
    /// 会话要能写：0.12 正开着这个会话时失败。
    pub fn append_plugin_record(
        &self,
        session_id: &str,
        kind: &str,
        data: Value,
    ) -> anyhow::Result<u64> {
        Ok(self.append_record(session_id, kind, data)?.seq)
    }

    /// 同 [`Engine::append_plugin_record`]，返回记下的事件（0.12 的 `session.append`）。
    pub fn append_record(
        &self,
        session_id: &str,
        kind: &str,
        data: Value,
    ) -> anyhow::Result<Event> {
        anyhow::ensure!(
            is_plugin_record_type(kind),
            "invalid plugin record type `{kind}`"
        );
        let session = self
            .session(session_id)?
            .ok_or_else(|| anyhow::anyhow!("session {session_id} does not exist"))?;
        self.open_for_writing(&session)?;
        let mut event = Event::new(kind, data);
        event.ignorable = true;
        session.record_one(event)
    }

    /// 用给定的 id 建会话（界面自己分配，插件用 [`new_session_id`]）；已有时沿用。新会话交出之前发 `agent/created`
    /// （[`Engine::introduce`]），被监听者拒绝时会话不建，报那个错误（包在 anyhow 里，转成 [`RemoteError`] 时原样取回）；
    /// 在第一次记事件时才落盘（同 0.12）。
    pub async fn create(&self, id: &str, cwd: Option<&str>) -> anyhow::Result<Arc<LiveSession>> {
        self.create_with(id, cwd, Vec::new(), None).await
    }

    /// 同 [`Engine::create`]，新会话随建立一起记下这些插件记录（如外部应用的来源 [`crate::catalog::APP_RECORD`]）：在它进
    /// 目录之前记下，目录里第一次出现这个会话时就带着它们，界面不会先列出再藏起。记不下时会话不建（撤下），报那个错误。
    /// 已有这个会话时沿用，不再记。`preset` 是新会话的 Agent 预设（记进会话头），不给时用默认的；给了不在名册里的报
    /// `agent-preset/not-found`。已有的会话不按它改，要换用 [`crate::presets::Presets`] 的 `select`。
    pub async fn create_with(
        &self,
        id: &str,
        cwd: Option<&str>,
        records: Vec<(&str, Value)>,
        preset: Option<&str>,
    ) -> anyhow::Result<Arc<LiveSession>> {
        loop {
            let (session, inserted) = match self.session(id)? {
                Some(session) => (session, false),
                None => {
                    let cwd = cwd.map_or_else(|| self.default_cwd.clone(), PathBuf::from);
                    anyhow::ensure!(
                        cwd.is_absolute(),
                        "session cwd must be absolute: {}",
                        cwd.display()
                    );
                    let mut header = Header::new(id, now_millis(), Some(&cwd.to_string_lossy()));
                    header.agent_preset = Some(self.presets.for_new_session(preset)?);
                    (self.insert(header, Vec::new(), true), true)
                }
            };
            // 并发建同一个会话、先到的那次被拒绝了：那一份已经撤下，按新会话重来
            if self.introduce(&session).await? {
                if inserted {
                    if !records.is_empty() {
                        let events = records
                            .iter()
                            .map(|(kind, data)| {
                                anyhow::ensure!(
                                    is_plugin_record_type(kind),
                                    "invalid plugin record type `{kind}`"
                                );
                                let mut event = Event::new(kind, data.clone());
                                event.ignorable = true;
                                Ok(event)
                            })
                            .collect::<anyhow::Result<Vec<_>>>();
                        // 记下时目录随之折进这几条（record 里 observe），不再单独 observe 空的一行
                        if let Err(error) = events.and_then(|events| {
                            self.open_for_writing(&session)?;
                            session.record(events)
                        }) {
                            self.discard(&session);
                            return Err(error);
                        }
                    } else {
                        self.catalog.observe(&session.header(), &[], None);
                    }
                }
                return Ok(session);
            }
        }
    }

    /// 新会话交给调用方之前发 `agent/created`（startup，同 0.12 在建 agent 时发）：按顺序等全部监听者（含 TS 插件），
    /// 它们在这里按会话注册的工具与提示词段从第一步起生效。返回这个会话能不能用：
    /// - 已经发过，或不是还没落盘的新会话（读进来的、续上的）时什么也不做；后者在第一步之前发（见 crate::turn）。
    /// - 监听者失败时撤下会话（[`Engine::discard`]），报第一个失败的错误。监听者自己可以在这里写会话（如插件记录），
    ///   会话随之落盘；所以要写的放在最后一步，前面失败时什么都不留下。
    /// - 并发建同一个会话时只发一次，后到的等先到的结论；先到的被拒绝了返回 false，调用方按新会话重来。
    pub(crate) async fn introduce(&self, session: &Arc<LiveSession>) -> Result<bool, RemoteError> {
        let _serial = session.introducing.lock().await;
        {
            let state = session.state.lock().unwrap();
            if state.discarded {
                return Ok(false);
            }
            if state.announced || !state.fresh {
                return Ok(true);
            }
        }
        let created = AgentCreated {
            agent: session.agent_ref(),
            source: AgentSource::Startup,
        };
        if let Err(error) = self
            .ctx
            .serial::<AgentCreatedPoint, RemoteError>(created)
            .await
        {
            tracing::info!(
                session = session.id,
                "agent/created refused the new session: {error}"
            );
            self.discard(session);
            return Err(error);
        }
        session.state.lock().unwrap().announced = true;
        Ok(true)
    }

    /// 撤下没能交出的新会话（`agent/created` 被拒绝，或分叉没交出就丢掉了）：从内存与会话目录里摘掉，撤下监听者已经按它
    /// 注册的工具与提示词段，断开跟随者，放掉写句柄。宿主自己还没写下什么；监听者自己写下的留在磁盘上（同 0.12 的回滚
    /// 只撤内存）。之后再用这个 id 是一个新的会话。
    pub(crate) fn discard(&self, session: &LiveSession) {
        let mut live = self.live.lock().unwrap();
        // 在表锁里撤下注册、去掉目录里没落盘的行：同 [`Engine::unload_idle`]，之后再建的同一个 id 不会被这里误伤
        if live
            .get(&session.id)
            .is_some_and(|entry| std::ptr::eq(&**entry, session))
        {
            live.remove(&session.id);
            self.registry.forget_agent(&session.id);
            self.presets.unbind(&session.id);
            self.catalog.unloaded(&session.id);
        }
        drop(live);
        let mut state = session.state.lock().unwrap();
        state.discarded = true;
        state.writer = None;
        state.followers.clear();
    }

    /// 返回增量同步后的全部会话头（磁盘索引与内存态合并），供删除后代收集、侧聊级联清理等复用，避免每次全盘重读。
    pub async fn session_headers(&self) -> Result<HashMap<String, Header>, RemoteError> {
        let catalog = self.catalog.clone();
        let data_home = self.data_home.clone();
        let mut headers =
            tokio::task::spawn_blocking(move || catalog.headers(&SessionStore::new(&data_home)))
                .await
                .map_err(RemoteError::internal)?;
        for session in self.live_sessions() {
            let header = session.header();
            headers.insert(header.id.clone(), header);
        }
        Ok(headers)
    }

    /// 永久删除一个顶层会话及其派生子 agent 会话：停掉活跃工作（`stop_activity` 为 true 时）、释放内存态与写锁、
    /// 删除磁盘上的会话目录与溢出目录，再通知各插件（workspace、workspace-changes、sessions 等）清理持久化登记。
    ///
    /// 分叉出的普通用户会话（`origin == None`）是独立对话，不会随父会话删除；仅 `origin == Some("subagent")` 的派生子会话一并删除
    /// （侧聊由 `sessions` 插件在监听 `session/deleted` 时按侧聊登记表级联删除）。
    pub async fn delete_session(
        &self,
        session_id: &str,
        stop_activity: bool,
    ) -> Result<(), RemoteError> {
        if session_id.is_empty() {
            return Err(crate::remote::not_found(session_id));
        }

        // 从目录增量索引与内存态取会话头（不反复全盘解压），确认目标存在且不是子 agent，并找出所有派生的子 agent 后代。
        let headers = self.session_headers().await?;

        let Some(root_header) = headers.get(session_id) else {
            return Err(crate::remote::not_found(session_id));
        };
        if root_header.origin.as_deref() == Some("subagent") {
            return Err(RemoteError::new(
                "gateway/bad-request",
                format!("subagent session {session_id} cannot be deleted directly"),
            ));
        }

        // 按 parent_session 广度收集所有 subagent 后代，避免误删用户分叉出的独立会话。
        let mut target_ids = vec![session_id.to_owned()];
        let mut target_set: HashSet<String> = HashSet::from([session_id.to_owned()]);
        loop {
            let mut added = false;
            for header in headers.values() {
                if header.origin.as_deref() != Some("subagent") {
                    continue;
                }
                if header
                    .parent_session
                    .as_deref()
                    .is_some_and(|parent| target_set.contains(parent))
                    && target_set.insert(header.id.clone())
                {
                    target_ids.push(header.id.clone());
                    added = true;
                }
            }
            if !added {
                break;
            }
        }

        let activity_request = SessionActivityRequest {
            session_id: session_id.to_owned(),
        };
        // `stop_activity == false` 时必须先检查活跃再挂 deleting 锁，避免失败的删除误拦正在跑的轮次与 session() 读取。
        if !stop_activity {
            let activity = self
                .ctx
                .waterfall::<WorkspaceSessionActivity, _, _>(activity_request.clone(), |_| async {
                    Vec::new()
                })
                .await;
            if !activity.is_empty() {
                let kinds: Vec<&str> = activity.iter().map(|entry| entry.kind.as_str()).collect();
                return Err(RemoteError::new(
                    "session/active",
                    format!(
                        "cannot delete session '{session_id}': the session is active ({})",
                        kinds.join(", ")
                    ),
                )
                .with_details(json!({ "sessionId": session_id, "activity": activity })));
            }
        }

        // 登记删除锁：阻止并发删除及删除途中被重新加载或启动新步骤。
        let _guard = {
            let mut deleting = self.deleting.lock().unwrap();
            if deleting.contains(session_id) {
                return Err(RemoteError::new(
                    "session/deleting",
                    format!("session {session_id} is already being deleted"),
                ));
            }
            for id in &target_ids {
                deleting.insert(id.clone());
            }
            DeletingGuard {
                deleting: self.deleting.clone(),
                ids: target_ids.clone(),
            }
        };

        if !stop_activity {
            // 挂锁后再同步复查一次内存运行态，兜底查活跃与挂锁之间的瞬时启动竞态。
            if target_ids
                .iter()
                .filter_map(|id| self.live(id))
                .any(|session| session.running())
            {
                return Err(RemoteError::new(
                    "session/active",
                    format!("cannot delete session '{session_id}': the session is active (turn)"),
                )
                .with_details(json!({
                    "sessionId": session_id,
                    "activity": [{ "kind": "turn" }],
                })));
            }
        } else {
            for failure in self
                .ctx
                .parallel::<WorkspaceSessionStop, RemoteError>(activity_request)
                .await
            {
                tracing::warn!(
                    "agent: stopping session '{session_id}' for delete failed: {failure}"
                );
            }
            // 收集仍在内存里的目标会话，确保取消排队输入并等待驱动退出，释放写锁（Windows 删目录前必须释放）。
            let live_targets: Vec<Arc<LiveSession>> =
                target_ids.iter().filter_map(|id| self.live(id)).collect();
            for session in &live_targets {
                if session.running() {
                    crate::turn::cancel_dropping_queue(session, json!({ "kind": "user" }));
                }
            }
            for session in &live_targets {
                if session.running()
                    && tokio::time::timeout(Duration::from_secs(10), session.when_idle())
                        .await
                        .is_err()
                {
                    tracing::warn!(
                        session = session.id,
                        "agent: timed out waiting for session to become idle before delete"
                    );
                }
            }
        }

        // 先撤销常驻子 agent 作用域，再从内存表摘除并立即释放写句柄与跟随者；未落盘行随 unloaded 移除，落盘行等删盘后再通知刷新。
        let scopes = self.subagents.lock().unwrap().forget(&target_set);
        for scope in scopes {
            scope.dispose();
        }
        let mut evicted = Vec::new();
        {
            let mut live = self.live.lock().unwrap();
            let mut plugin_agents = self.plugin_agents.lock().unwrap();
            let mut command_env = self.command_env.lock().unwrap();
            let mut plugin_sessions = self.plugin_sessions.lock().unwrap();
            for id in &target_ids {
                if let Some(session) = live.remove(id) {
                    evicted.push(session);
                }
                self.registry.forget_agent(id);
                self.presets.unbind(id);
                plugin_agents.remove(id);
                command_env.remove(id);
                plugin_sessions.remove(id);
                self.interactions.clear_session(id);
                self.catalog.unloaded(id);
            }
        }
        for session in evicted {
            let mut state = session.state.lock().unwrap();
            state.discarded = true;
            state.writer = None;
            state.followers.clear();
            state.staged_files.clear();
        }

        // 写锁已全部释放，在阻塞线程删除磁盘上的会话目录与临时溢出文件。
        let data_home = self.data_home.clone();
        let disk_targets = target_ids.clone();
        let primary = session_id.to_owned();
        let spill = self.ctx.get(crate::spill::SPILL);
        tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            let store = SessionStore::new(&data_home);
            for id in &disk_targets {
                if let Err(error) = store.delete(id) {
                    if id == &primary {
                        return Err(error);
                    }
                    tracing::warn!(
                        session = id,
                        "agent: deleting descendant subagent session failed: {error:#}"
                    );
                }
                if let Some(spill) = &spill {
                    spill.remove_session(id);
                }
            }
            Ok(())
        })
        .await
        .map_err(RemoteError::internal)?
        .map_err(RemoteError::internal)?;

        self.catalog.search.removed(target_ids.clone());
        // 删盘完成后再通知目录刷新，避免订阅者在删盘前从磁盘读回过期行；随后通知各插件清理登记与附属存储。
        self.catalog.changed();
        self.ctx.emit::<SessionDeleted>(target_ids.clone()).await;
        self.ctx.emit::<SessionDeletedPoint>(target_ids).await;
        Ok(())
    }

    /// 在工作区（界面的项目）里建会话（0.12 会话控制器的 create 带 `workspaceId`）：目录取工作区的路径，建好后挂到它
    /// 下面；已有时沿用，挂接是幂等的，再挂一次不改什么。错误码同 0.12：工作区不在（或没有工作区登记）是
    /// `workspace/not-found`，挂不上是 `session/workspace-attach-failed`。
    pub async fn create_in_workspace(
        &self,
        id: &str,
        workspace_id: &str,
        preset: Option<&str>,
    ) -> Result<Arc<LiveSession>, RemoteError> {
        let not_found = || {
            RemoteError::new(
                "workspace/not-found",
                format!("workspace \"{workspace_id}\" not found"),
            )
            .with_details(json!({ "workspaceId": workspace_id }))
        };
        let workspaces = self.ctx.get(SESSION_WORKSPACES).ok_or_else(not_found)?;
        let path = workspaces
            .workspace_path(workspace_id)
            .ok_or_else(not_found)?;
        let session = self
            .create_with(id, Some(&path), Vec::new(), preset)
            .await?;
        workspaces
            .attach_session(workspace_id, &session.header())
            .await
            .map_err(|error| {
                RemoteError::new(
                    "session/workspace-attach-failed",
                    format!(
                        "session \"{}\" was created but could not attach to workspace \"{workspace_id}\": {}",
                        session.id, error.message
                    ),
                )
                .with_details(json!({ "sessionId": session.id, "workspaceId": workspace_id }))
            })?;
        Ok(session)
    }

    /// 建子 agent 或分叉出的会话（0.12 的 `agent-loop` 的 createAgent）：会话头与开头的事件（继承的前缀与它的标记、建立时的
    /// 记录）在同一次落盘里写下，随即持有写锁。继承的事件保留原来的时间。
    pub(crate) fn create_child(
        &self,
        header: Header,
        initial: Vec<Event>,
    ) -> anyhow::Result<Arc<LiveSession>> {
        anyhow::ensure!(
            self.session(&header.id)?.is_none(),
            "session {} already exists",
            header.id
        );
        let writer = self.store.create_writer(header.clone())?;
        let session = self.insert(header, Vec::new(), false);
        {
            let mut state = session.state.lock().unwrap();
            state.writer = Some(writer);
            state.startup = true;
        }
        // 收件箱随记随折：继承来的输入在开头的事件里已经撤掉（crate::inbox::clear_inherited）
        session.state.lock().unwrap().seeding = true;
        let recorded = session.record(initial);
        let mut state = session.state.lock().unwrap();
        state.seeding = false;
        // 开头的事件是种子（同 0.12 经构造函数带入），不算这个进程里的新事件；没有继承的子 agent 从头算
        if state.header.is_seeded {
            state.first_live_seq = state.events.len() as u64;
            state.first_lifecycle_seq = inherited_count(&state.header, &state.events) as u64;
        }
        drop(state);
        recorded?;
        Ok(session)
    }

    /// 分叉出的会话先只放进内存（还没交出，见 crate::fork）：会话头与开头的事件（继承的前缀、它的标记与闭合事件）按落盘
    /// 时的样子排好 seq 与时间，交出时随第一次取写句柄原样写下。
    pub(crate) fn stage_child(
        &self,
        header: Header,
        mut initial: Vec<Event>,
    ) -> anyhow::Result<Arc<LiveSession>> {
        anyhow::ensure!(
            self.session(&header.id)?.is_none(),
            "session {} already exists",
            header.id
        );
        let now = now_millis();
        for (seq, event) in initial.iter_mut().enumerate() {
            event.seq = seq as u64;
            if event.time == 0 {
                event.time = now;
            }
        }
        Ok(self.insert(header, initial, true))
    }

    /// 放下写句柄（子 agent 结算后，0.12 释放它的 agent 与会话）：写锁当场放掉，会话等下一次核对时卸下
    /// （[`Engine::unload_idle`]）；在那之前又续上时重新加锁并按 0.12 的规则补上恢复事件（`session/end-seed`）。
    pub(crate) fn release_writer(&self, session: &LiveSession) {
        let mut state = session.state.lock().unwrap();
        state.writer = None;
        state.announced = false;
        state.requested = false;
        state.instructions = None;
    }

    /// 取写句柄（第一次发送时）：已有的会话先加锁再按 0.12 的规则补上恢复事件；新会话建好会话目录与锁。
    pub(crate) fn open_for_writing(&self, session: &LiveSession) -> anyhow::Result<()> {
        let mut state = session.state.lock().unwrap();
        if state.writer.is_some() {
            return Ok(());
        }
        if state.fresh {
            // 还没落盘：建好会话目录与锁；交出的分叉连同种子一起写下，与别的事件一样推给跟随者与 `session/event`。
            // 收件箱随记随折，从头再折一遍
            state.writer = Some(self.store.create_writer(state.header.clone())?);
            state.fresh = false;
            if state.events.is_empty() {
                return Ok(());
            }
            let staged = std::mem::take(&mut state.events);
            state.inbox = Inbox::fold(&[]);
            state.seeding = true;
            let recorded = session.record_locked(&mut state, staged.clone());
            state.seeding = false;
            if let Err(error) = recorded {
                state.writer = None;
                state.fresh = true;
                state.inbox = Inbox::fold(&staged);
                state.events = staged;
                return Err(error);
            }
            return Ok(());
        }
        let (writer, loaded) = self
            .store
            .open_writer(&session.id)?
            .ok_or_else(|| anyhow::anyhow!("session {} disappeared", session.id))?;
        // 以加锁后读到的为准（读出之后 0.12 可能又写过）；恢复事件与其他事件一样记下并推给跟随者。别的进程在查看之后
        // 又写过时，界面看到的补上的事件与真正写下的不一致，跟随协议没有重取，下次打开这个会话时才对上
        if loaded.events.len() != state.events.len() {
            tracing::warn!(
                session = session.id,
                "session changed on disk since it was loaded; viewers catch up on the next load"
            );
        }
        let closers = resume_closers(&loaded.events);
        state.inbox = Inbox::fold(&loaded.events);
        state.first_live_seq = loaded.events.len() as u64;
        state.first_lifecycle_seq = state.first_live_seq;
        state.events = loaded.events;
        state.writer = Some(writer);
        drop(state);
        session.record(closers)?;
        Ok(())
    }

    /// 卸下空闲的会话：从内存摘掉，放掉写锁、撤下只对它生效的注册，随后发 `session/disposed`。返回卸下的
    /// 会话 id。要同时满足：
    /// - 没人拿着它（在跑的驱动、进行中的调用都拿着），自己不占着（见 [`SessionState::busy`]），核心别处也不在为它做事
    ///   （见 [`Engine::busy_elsewhere`]）；
    /// - 上次用过之后空闲够久：顶层会话 [`IDLE_UNLOAD`]；子 agent 会话不等，常驻时被上一条挡住，结算后就卸下（同 0.12
    ///   结算后释放），只是读进来查看的也一样。
    ///
    /// 卸下不改模型与用户看到的行为：再用到时照 0.12 续上会话（取写句柄时补恢复事件，请求头记 `resume`，宿主重启后
    /// 也是这样）；按会话 id 留着、影响行为的记录（先读后改、结束的后台任务、标题的进度）不随卸下丢掉，回收的只是能重建
    /// 的。0.12 的顶层会话在宿主运行期间一直不释放，卸下是 Rust 宿主为放掉写锁、回收内存加的。
    ///
    /// 分两遍：第一遍不拿表锁核对，问后台任务、Goal 与子 agent 时不与它们的锁交错；第二遍在表锁里确认这期间没人取用过
    /// （还是只有表与这里两份引用、用过的时刻没变、会话锁空着且仍不占着）再摘，摘下的立即丢掉，之后再读进来的是新的一份。
    pub fn unload_idle(&self, now: Instant) -> Vec<String> {
        let mut ready = Vec::new();
        for session in self.live_sessions() {
            let held = Arc::strong_count(&session) > 2 || self.busy_elsewhere(&session.id);
            let mut state = session.state.lock().unwrap();
            if held || state.busy() {
                drop(state);
                *session.used.lock().unwrap() = now;
                continue;
            }
            let grace = if state.header.origin.as_deref() == Some("subagent") {
                Duration::ZERO
            } else {
                IDLE_UNLOAD
            };
            drop(state);
            let used = *session.used.lock().unwrap();
            if now.saturating_duration_since(used) >= grace {
                ready.push((session, used));
            }
        }
        let mut unloaded = Vec::new();
        let mut live = self.live.lock().unwrap();
        for (session, used) in ready {
            let untouched = Arc::strong_count(&session) == 2
                && live
                    .get(&session.id)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &session))
                && *session.used.lock().unwrap() == used
                && session
                    .state
                    .try_lock()
                    .is_ok_and(|mut state| !state.busy());
            if !untouched {
                continue;
            }
            // 在表锁里撤下注册、去掉目录里没落盘的行：表锁放开之后再读进来的同一个会话不会被这里误伤
            live.remove(&session.id);
            self.registry.forget_agent(&session.id);
            self.presets.unbind(&session.id);
            self.catalog.unloaded(&session.id);
            unloaded.push(session.id.clone());
        }
        drop(live);
        if !unloaded.is_empty() {
            tracing::debug!(sessions = ?unloaded, "unloaded idle sessions");
        }
        unloaded
    }

    /// 每 [`UNLOAD_SWEEP`] 卸下一次空闲的会话，随 Agent 核心插件停下。
    pub(crate) fn unload_periodically(self: &Arc<Self>) {
        let engine = Arc::downgrade(self);
        self.ctx.spawn(async move {
            let mut sweep = tokio::time::interval(UNLOAD_SWEEP);
            sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                sweep.tick().await;
                let Some(engine) = engine.upgrade() else {
                    return;
                };
                engine.unload_idle(Instant::now());
            }
        });
    }

    /// 核心别处还在为这个会话做事，不能卸下：有在跑的后台任务，Goal 激活着（是否激活只在内存里，卸下就丢了），它自己是
    /// 常驻的子 agent 或名下有常驻的子 agent。
    fn busy_elsewhere(&self, id: &str) -> bool {
        self.ctx
            .get(crate::jobs::JOBS)
            .is_some_and(|jobs| jobs.has_running(id))
            || self
                .ctx
                .get(crate::goal::GOALS)
                .is_some_and(|goals| goals.armed(id))
            || self.subagents.lock().unwrap().holds(id)
            || self.plugin_agents.lock().unwrap().contains_key(id)
            || self.plugin_sessions.lock().unwrap().contains(id)
    }

    /// 本进程里活着的顶层会话的运行状态：是否在运行、最后一个 `turn/start` 的 seq（没有时 -1）。界面据此发现不是它
    /// 发起的运行（子 agent 的回报与结束通知开始的轮次等）并跟随。只有活着的会话会运行，读出来的不列。
    pub fn runs(&self) -> Vec<Value> {
        let live: Vec<Arc<LiveSession>> = self.live.lock().unwrap().values().cloned().collect();
        live.iter()
            .filter_map(|session| {
                let state = session.state.lock().unwrap();
                if state.header.origin.is_some() {
                    return None;
                }
                let turn_start = state
                    .events
                    .iter()
                    .rev()
                    .find(|event| event.kind == "turn/start")
                    .map_or(-1, |event| event.seq as i64);
                Some(json!({ "sessionId": session.id, "running": state.running, "turnStartSeq": turn_start }))
            })
            .collect()
    }

    /// 会话目录的快照：顶层会话（子 agent 会话不在其中），按排序时间从新到旧。会核对磁盘、重读别的进程写过的会话，
    /// 首次调用时读全部会话，不要在异步任务里直接调。
    pub fn catalog(&self) -> Vec<CatalogRow> {
        self.catalog.snapshot(&self.store)
    }
}

/// 存着的一个会话（[`Engine::stored_sessions`]）：会话头与日志文件的戳。日志只追加，戳相同就是日志没变。
#[derive(Debug, Clone)]
pub struct StoredSession {
    pub header: Header,
    pub stamp: Stamp,
}

/// 只读地读出的会话（[`Engine::read_session`]，0.12 的 `readSession` 的结果）。
#[derive(Debug, Clone)]
pub struct SessionRead {
    pub header: Header,
    /// 全部事件。`sourceEventSeqs` 已展开（[`Event::source_event_seqs`]：存储里连续段写成的 `[起, 止]` 读出时就展开了）。
    pub events: Vec<Event>,
    /// 继承来的前缀的事件数（0.12 的 `inheritedEventCount`）：分叉出的会话里最后一个 `session/end-seed {inherited: true}`
    /// 之前的事件数，没有继承前缀的会话为 0。
    pub inherited: usize,
}

impl SessionRead {
    fn new(header: Header, events: Vec<Event>) -> SessionRead {
        let inherited = inherited_count(&header, &events);
        SessionRead {
            header,
            events,
            inherited,
        }
    }
}

/// [`Engine::read_session`] 的失败。
#[derive(Debug)]
pub enum ReadError {
    /// 内存与磁盘上都没有这个会话。
    NotFound,
    /// 会话日志读不出来（见 [`Engine::read_recorded`]）。
    Unreadable(anyhow::Error),
}

impl std::fmt::Display for ReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadError::NotFound => f.write_str("session not found"),
            ReadError::Unreadable(error) => write!(f, "{error:#}"),
        }
    }
}

impl std::error::Error for ReadError {}

/// 一个 agent 现在用的模型（[`Engine::current_model`]）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentModel {
    pub provider: String,
    pub model: String,
    /// 收不收图；路由目录里找不到这个模型时为 None（0.12 的 resolveModelInfo 出错）。
    pub images: Option<bool>,
}

/// 会话最后用的路由：最后一次请求头的 provider、模型与推理强度，还没请求过时用会话的模型选择。
pub(crate) fn latest_route(events: &[Event]) -> Option<(String, String, Option<String>)> {
    let route = events
        .iter()
        .rev()
        .find(|event| event.kind == "request/header")
        .map(|event| event.data["header"]["config"].clone())
        .or_else(|| {
            events
                .iter()
                .rev()
                .find(|event| event.kind == "model/selection")
                .map(|event| event.data.clone())
        })?;
    Some((
        route["provider"].as_str()?.to_owned(),
        route["model"].as_str()?.to_owned(),
        route["reasoningEffort"].as_str().map(str::to_owned),
    ))
}

/// 插件记录的类型：`plugin:<段>(/<段>)*`，段是 `[a-z0-9][a-z0-9._-]*`（同 0.12）。
pub fn is_plugin_record_type(kind: &str) -> bool {
    let Some(rest) = kind.strip_prefix("plugin:") else {
        return false;
    };
    rest.split('/').all(|segment| {
        let mut chars = segment.chars();
        chars
            .next()
            .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
            && chars.all(|c| {
                c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')
            })
    })
}

/// 宿主在情况变了时补给模型的说明（工作目录、审批策略），不是谁发来的输入。
fn is_host_notice(input: &Value) -> bool {
    matches!(
        input["source"]["kind"].as_str(),
        Some("working-directory" | "user-approval")
    )
}

/// 后台异步回传给父会话的通知（子 Agent 结束回报、子→父消息、后台命令结束通知）。
pub(crate) fn is_background_notice(input: &Value) -> bool {
    match input["source"]["kind"].as_str() {
        Some("subagent-settled" | "tool-jobs") => true,
        Some("agent-message") => input["source"]["fromChild"].as_bool() == Some(true),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, seq: u64, data: Value) -> Event {
        let mut event = if ftai_session::format::SURFACE_TYPES.contains(&kind) {
            Event::surface(kind, data)
        } else {
            Event::new(kind, data)
        };
        event.seq = seq;
        event.time = 100 + seq;
        event
    }

    #[test]
    fn plugin_record_types_follow_0_12_grammar() {
        assert!(is_plugin_record_type("plugin:ftai/stock-card"));
        assert!(is_plugin_record_type("plugin:conformance/v1.notes"));
        assert!(!is_plugin_record_type("plugin:"));
        assert!(!is_plugin_record_type("plugin:Upper/x"));
        assert!(!is_plugin_record_type("ftai/stock-card"));
        assert!(!is_plugin_record_type("plugin:a//b"));
    }

    #[test]
    fn closed_log_only_gets_an_end_seed_marker() {
        let events = vec![
            event("turn/start", 0, json!({ "turn": 1 })),
            event(
                "turn/end",
                1,
                json!({ "turn": 1, "reason": { "kind": "completed" } }),
            ),
        ];
        let closers = resume_closers(&events);
        assert_eq!(closers.len(), 1);
        assert_eq!(closers[0].kind, "session/end-seed");
        let mut events = events;
        events.push(event("session/end-seed", 2, json!({})));
        assert!(resume_closers(&events).is_empty());
    }

    #[test]
    fn open_turn_is_closed_like_0_12() {
        let events = vec![
            event("turn/start", 0, json!({ "turn": 1 })),
            event("step/start", 1, json!({ "turn": 1, "step": 1 })),
            event(
                "assistant/message",
                2,
                json!({ "turn": 1, "step": 1, "message": { "content": [
                { "type": "tool-call", "id": "a", "name": "bash", "arguments": "{}" },
                { "type": "tool-call", "id": "b", "name": "bash", "arguments": "{}" }
            ] } }),
            ),
            event(
                "tool/call",
                3,
                json!({ "turn": 1, "step": 1, "callId": "a", "name": "bash", "arguments": "{}" }),
            ),
        ];
        let closers = resume_closers(&events);
        let kinds: Vec<_> = closers.iter().map(|closer| closer.kind.as_str()).collect();
        assert_eq!(
            kinds,
            [
                "tool/result",
                "tool/result",
                "step/end",
                "turn/end",
                "session/end-seed"
            ]
        );
        assert_eq!(closers[0].data["error"]["code"], "TOOL_OUTCOME_UNKNOWN");
        assert_eq!(closers[0].source_event_seqs, vec![3]);
        assert_eq!(
            closers[0].data["message"]["id"],
            "interrupted-tool-result-a-4"
        );
        assert_eq!(closers[1].data["error"]["code"], "TOOL_NOT_STARTED");
        assert!(closers[1].source_event_seqs.is_empty());
        assert_eq!(closers[3].data["reason"]["kind"], "interrupted");
        assert_eq!(closers[0].time, 103, "closers reuse the last event time");
    }
}
