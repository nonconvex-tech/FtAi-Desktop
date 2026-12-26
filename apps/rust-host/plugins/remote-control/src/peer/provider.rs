//! 控制端一侧：把本机声明的能力（[`ftai_agent::peer_capabilities`]）按用户的授权共享给连着的被控端，并执行它们发来的调用。
//!
//! - **授权**：每次同步与每次调用都现算（[`PeerProvider::lend`]）：登录的还是连接时的账号、对方的公钥与授权时的相同、用户
//!   开着这一项、能力此刻可用。被控端说什么都不作数。
//! - **一条连接**是一个 [`Link`]，由连接的循环驱动：它给出要发的消息，自己不碰网络。授权或能力变了时，先结束不再允许的调用，
//!   再发新的一份能力。连接结束时进行中的调用随 [`Link`] 一起停。
//! - **上限**：一条连接同时执行 [`MAX_RUNNING`] 个，多的排队（模型一次最多并行十个调用，直接拒绝会让正常的并行失败）；
//!   一次调用连排队最多 [`CALL_TIMEOUT`]。
//! - **记录**：每次调用记下时间、工具、参数摘要与结局，给界面显示，每台设备留最近 [`MAX_CALLS`] 条。只在内存里，不记结果。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use ftai_agent::peer_capabilities::{LocalizedText, PeerCapabilities, PeerCapability};
use ftai_ext::{AgentRef, ToolExecution};
use ftai_remote::RemoteError;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::{Semaphore, watch};
use tokio::task::{Id, JoinSet};
use ts_rs::TS;

use super::consumer::CALL_TIMEOUT;
use super::shares::PeerShares;
use super::wire::{
    CALL, CANCEL, Call, CallError, CallResult, SYNC, SharedCapability, SharedTool, Sync,
};
use crate::service::{Account, now_millis};

/// 一条连接同时执行的调用数。
pub const MAX_RUNNING: usize = 8;
/// 一条连接上执行中与排队的调用总数。正常用不到，防止失控的被控端把请求堆在内存里。
const MAX_PENDING: usize = 64;
/// 每台设备留的调用记录数。
pub const MAX_CALLS: usize = 50;
/// 参数摘要的字符数。
const MAX_SUMMARY_CHARS: usize = 120;

/// 本机声明的一项能力，界面据此列出共享开关。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePeerCapability")]
pub struct PeerCapabilityState {
    pub id: String,
    pub label: LocalizedText,
    /// 此刻能不能用；不能用时授权照样记着，能用了自动恢复。
    pub available: bool,
}

/// 一台被控端的共享情况：此刻连着的，与以前打开过共享的。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePeerDevice")]
pub struct PeerDeviceState {
    pub server_id: String,
    pub connected: bool,
    /// 对方认得跨端工具；没连着时不知道，为 false。
    pub supported: bool,
    /// 对方的身份与打开共享时不同：共享已停用，要重新打开。
    pub identity_changed: bool,
    /// 用户打开了共享的能力。
    pub shared: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePeerCallStatus")]
pub enum PeerCallStatus {
    Running,
    Succeeded,
    Failed,
    /// 被控端不要结果了，或连接断了。
    Cancelled,
    /// 没有授权，或执行中被用户关掉了共享。
    Denied,
}

/// 一次调用的记录，不含结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePeerCall")]
pub struct PeerCallRecord {
    pub id: u64,
    pub server_id: String,
    pub capability_id: String,
    pub label: LocalizedText,
    pub title: LocalizedText,
    /// 截短的参数。
    pub summary: String,
    pub status: PeerCallStatus,
    pub started_at: u64,
    pub finished_at: Option<u64>,
}

/// `ftaiRemoteControl.watchPeerTools` 的推送。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePeerTools")]
pub struct PeerToolsState {
    pub capabilities: Vec<PeerCapabilityState>,
    pub devices: Vec<PeerDeviceState>,
    /// 新的在前。
    pub calls: Vec<PeerCallRecord>,
}

/// 此刻连着的一台被控端。
struct Connected {
    link: u64,
    host_key: String,
    supported: bool,
}

#[derive(Default)]
struct State {
    connected: HashMap<String, Connected>,
    /// 按设备分开留，一台设备的大量调用不会挤掉别的设备的。旧的在前。
    calls: HashMap<String, VecDeque<PeerCallRecord>>,
}

pub struct PeerProvider {
    capabilities: Arc<PeerCapabilities>,
    shares: PeerShares,
    account: Weak<dyn Account>,
    state: Mutex<State>,
    next: AtomicU64,
    /// 授权、能力或账号变了：各条连接据此重算。
    policy: watch::Sender<u64>,
    /// 界面看的状态变了（含上面那些与调用记录）。
    changes: watch::Sender<u64>,
}

fn error(code: &str, message: &str) -> RemoteError {
    RemoteError::new(format!("ftai-remote-control/{code}"), message.to_owned())
        .with_details(json!({}))
}

fn bump(sender: &watch::Sender<u64>) {
    sender.send_modify(|version| *version += 1);
}

/// 参数的一行摘要：各字段按「名字: 值」接起来，截短。
fn summary_of(arguments: &str) -> String {
    let fields = serde_json::from_str::<Map<String, Value>>(arguments).unwrap_or_default();
    let text = fields
        .iter()
        .filter(|(_, value)| !value.is_null() && value.as_str() != Some(""))
        .map(|(key, value)| match value.as_str() {
            Some(text) => format!("{key}: {text}"),
            None => format!("{key}: {value}"),
        })
        .collect::<Vec<_>>()
        .join(" · ");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= MAX_SUMMARY_CHARS {
        return text;
    }
    let mut cut: String = text.chars().take(MAX_SUMMARY_CHARS - 1).collect();
    cut.push('…');
    cut
}

impl PeerProvider {
    pub fn new(
        capabilities: Arc<PeerCapabilities>,
        shares: PeerShares,
        account: Weak<dyn Account>,
    ) -> Arc<PeerProvider> {
        Arc::new(PeerProvider {
            capabilities,
            shares,
            account,
            state: Mutex::default(),
            next: AtomicU64::new(1),
            policy: watch::Sender::new(0),
            changes: watch::Sender::new(0),
        })
    }

    fn user_id(&self) -> Option<String> {
        Some(self.account.upgrade()?.connection()?.user_id)
    }

    /// 授权、能力或账号变了：叫醒各条连接与界面。
    pub fn policy_changed(&self) {
        bump(&self.policy);
        bump(&self.changes);
    }

    /// 换人或退出：上一个账号的调用记录不留给下一个。
    pub fn user_changed(&self) {
        self.state.lock().unwrap().calls.clear();
        self.policy_changed();
    }

    /// 跟着本机能力的变化，直到能力服务撤销。调用时就订阅：等任务跑起来再订，中间的变化会漏掉。
    pub fn follow_capabilities(self: &Arc<Self>) -> impl Future<Output = ()> + Send + 'static {
        let mut changes = self.capabilities.subscribe();
        let provider = Arc::downgrade(self);
        async move {
            while changes.changed().await.is_ok() {
                match provider.upgrade() {
                    Some(provider) => provider.policy_changed(),
                    None => return,
                }
            }
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    pub fn state(&self) -> PeerToolsState {
        let shares = self
            .user_id()
            .map(|user| self.shares.of_user(&user))
            .unwrap_or_default();
        let state = self.state.lock().unwrap();
        let mut servers: Vec<&String> = state
            .connected
            .keys()
            .chain(shares.iter().map(|share| &share.server_id))
            .collect();
        servers.sort();
        servers.dedup();
        let devices = servers
            .into_iter()
            .map(|server_id| {
                let connected = state.connected.get(server_id);
                let share = shares.iter().find(|share| share.server_id == *server_id);
                let identity_changed = connected
                    .zip(share)
                    .is_some_and(|(connected, share)| connected.host_key != share.host_key);
                PeerDeviceState {
                    server_id: server_id.clone(),
                    connected: connected.is_some(),
                    supported: connected.is_some_and(|connected| connected.supported),
                    identity_changed,
                    shared: match share {
                        Some(share) if !identity_changed => {
                            share.capabilities.iter().cloned().collect()
                        }
                        _ => Vec::new(),
                    },
                }
            })
            .collect();
        let mut calls: Vec<PeerCallRecord> = state.calls.values().flatten().cloned().collect();
        calls.sort_by_key(|call| std::cmp::Reverse(call.id));
        PeerToolsState {
            capabilities: self
                .capabilities
                .snapshot()
                .into_iter()
                .map(|capability| PeerCapabilityState {
                    id: capability.id,
                    label: capability.label,
                    available: capability.toolset.is_some(),
                })
                .collect(),
            devices,
            calls,
        }
    }

    /// 打开或关上一项共享。打开要对方此刻连着：授权绑在它的公钥上。关上随时都行。
    pub fn set_share(
        &self,
        server_id: &str,
        capability: &str,
        enabled: bool,
    ) -> Result<(), RemoteError> {
        let user = self
            .user_id()
            .ok_or_else(|| error("signed-out", "not signed in"))?;
        if enabled {
            if !self
                .capabilities
                .snapshot()
                .iter()
                .any(|declared| declared.id == capability)
            {
                return Err(error("unknown-capability", "no such capability"));
            }
            let host_key = {
                let state = self.state.lock().unwrap();
                let connected = state
                    .connected
                    .get(server_id)
                    .ok_or_else(|| error("not-connected", "the device is not connected"))?;
                if !connected.supported {
                    return Err(error(
                        "peer-unsupported",
                        "the device cannot use shared tools; upgrade it first",
                    ));
                }
                connected.host_key.clone()
            };
            self.shares.enable(&user, server_id, &host_key, capability)
        } else {
            self.shares.disable(&user, server_id, capability)
        }
        .map_err(RemoteError::from)?;
        self.policy_changed();
        Ok(())
    }

    /// 用户移除了这台设备：授权与记录一起删掉，以后再添加从全关开始。
    pub fn forget(&self, server_id: &str) -> Result<(), RemoteError> {
        if let Some(user) = self.user_id() {
            self.shares
                .forget(&user, server_id)
                .map_err(RemoteError::from)?;
        }
        self.state.lock().unwrap().calls.remove(server_id);
        self.policy_changed();
        Ok(())
    }

    /// 一条连接就绪：`supported` 是对方声明了认得跨端工具。返回的 [`Link`] 丢掉时算断开。
    pub fn connect(
        self: &Arc<Self>,
        user_id: &str,
        server_id: &str,
        host_key: &str,
        supported: bool,
    ) -> Link {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.state.lock().unwrap().connected.insert(
            server_id.to_owned(),
            Connected {
                link: id,
                host_key: host_key.to_owned(),
                supported,
            },
        );
        bump(&self.changes);
        let mut policy = self.policy.subscribe();
        // 头一次不等变化就同步：没有共享时也要发空的，对方可能还留着上次的登记
        policy.mark_changed();
        Link {
            provider: self.clone(),
            id,
            user_id: user_id.to_owned(),
            server_id: server_id.to_owned(),
            host_key: host_key.to_owned(),
            supported,
            policy,
            sent: None,
            running: HashMap::new(),
            tasks: JoinSet::new(),
            slots: Arc::new(Semaphore::new(MAX_RUNNING)),
        }
    }

    /// 用户此刻授权给这条连接的能力，不论用不用得了。登录的不再是连接时的账号时一项也没有。
    fn lend(&self, link: &Link) -> Vec<PeerCapability> {
        if self.user_id().as_deref() != Some(&link.user_id) {
            return Vec::new();
        }
        let Some(share) = self.shares.get(&link.user_id, &link.server_id) else {
            return Vec::new();
        };
        self.capabilities
            .snapshot()
            .into_iter()
            .filter(|capability| share.allows(&link.host_key, &capability.id))
            .collect()
    }

    /// 记下一次调用；认不出是哪项能力时（对方乱报）没有名字可显示，不记。
    fn record(&self, server_id: &str, call: &Call, status: PeerCallStatus) -> Option<u64> {
        let capability = self
            .capabilities
            .snapshot()
            .into_iter()
            .find(|capability| capability.id == call.capability_id)?;
        let title = capability
            .toolset
            .iter()
            .flat_map(|toolset| &toolset.tools)
            .find(|tool| tool.tool.schema.name == call.tool)
            .map_or_else(
                || LocalizedText::new(&call.tool, &call.tool),
                |tool| tool.title.clone(),
            );
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let now = now_millis();
        let mut state = self.state.lock().unwrap();
        let calls = state.calls.entry(server_id.to_owned()).or_default();
        if calls.len() >= MAX_CALLS {
            calls.pop_front();
        }
        calls.push_back(PeerCallRecord {
            id,
            server_id: server_id.to_owned(),
            capability_id: capability.id,
            label: capability.label,
            title,
            summary: summary_of(&call.arguments),
            status,
            started_at: now,
            finished_at: (status != PeerCallStatus::Running).then_some(now),
        });
        drop(state);
        bump(&self.changes);
        Some(id)
    }

    fn finish(&self, server_id: &str, record: Option<u64>, status: PeerCallStatus) {
        let Some(record) = record else {
            return;
        };
        if let Some(call) = self
            .state
            .lock()
            .unwrap()
            .calls
            .get_mut(server_id)
            .and_then(|calls| calls.iter_mut().find(|call| call.id == record))
        {
            call.status = status;
            call.finished_at = Some(now_millis());
        }
        bump(&self.changes);
    }
}

struct Running {
    task: Id,
    abort: tokio::task::AbortHandle,
    capability: String,
    record: Option<u64>,
}

/// 一条连接上的共享（见模块说明）。
pub struct Link {
    provider: Arc<PeerProvider>,
    id: u64,
    user_id: String,
    server_id: String,
    host_key: String,
    supported: bool,
    policy: watch::Receiver<u64>,
    /// 上次发出的能力；没变就不再发。
    sent: Option<Vec<SharedCapability>>,
    /// 对方的请求 id → 执行中（含排队）的调用。
    running: HashMap<u64, Running>,
    /// None 是超时。
    tasks: JoinSet<Option<CallResult>>,
    slots: Arc<Semaphore>,
}

/// 发给对方的样子；此刻不可用的不发。
fn shared(capability: &PeerCapability) -> Option<SharedCapability> {
    let toolset = capability.toolset.as_ref()?;
    Some(SharedCapability {
        id: capability.id.clone(),
        label: capability.label.clone(),
        purpose: toolset.purpose.clone(),
        instructions: toolset.instructions.clone(),
        tools: toolset
            .tools
            .iter()
            .map(|entry| SharedTool {
                name: entry.tool.schema.name.clone(),
                title: entry.title.clone(),
                description: entry.tool.schema.description.clone(),
                parameters: entry.tool.schema.parameters.clone(),
                concurrency_safe: entry.tool.executor.concurrency_safe("{}"),
            })
            .collect(),
    })
}

impl Link {
    /// 等到有消息要发：能力变了，或有调用跑完了。可以随时丢掉再等，不会漏。对方不支持时一直等着。
    pub async fn next(&mut self) -> Vec<Value> {
        if !self.supported {
            return std::future::pending().await;
        }
        loop {
            let messages = tokio::select! {
                changed = self.policy.changed() => match changed {
                    Ok(()) => self.sync(),
                    Err(_) => return std::future::pending().await,
                },
                Some(done) = self.tasks.join_next_with_id() => self.finished(done),
            };
            if !messages.is_empty() {
                return messages;
            }
        }
    }

    /// 授权或能力可能变了：结束不再允许的调用，能力与上次发的不同就发新的。
    fn sync(&mut self) -> Vec<Value> {
        let lent = self.provider.lend(self);
        let ended: Vec<(u64, CallError)> = self
            .running
            .iter()
            .filter_map(|(id, call)| {
                let error = match lent.iter().find(|lent| lent.id == call.capability) {
                    None => CallError::Unauthorized,
                    Some(capability) if capability.toolset.is_none() => CallError::Unavailable,
                    Some(_) => return None,
                };
                Some((*id, error))
            })
            .collect();
        let mut messages: Vec<Value> = ended
            .into_iter()
            .map(|(id, error)| {
                let status = match error {
                    CallError::Unauthorized => PeerCallStatus::Denied,
                    _ => PeerCallStatus::Failed,
                };
                self.stop(id, status);
                error.reply(id)
            })
            .collect();
        let capabilities: Vec<SharedCapability> = lent.iter().filter_map(shared).collect();
        if self.sent.as_ref() != Some(&capabilities) {
            messages.push(json!({
                "method": SYNC,
                "params": Sync { capabilities: capabilities.clone() },
            }));
            self.sent = Some(capabilities);
        }
        messages
    }

    fn finished(
        &mut self,
        done: Result<(Id, Option<CallResult>), tokio::task::JoinError>,
    ) -> Vec<Value> {
        let task = match &done {
            Ok((task, _)) => *task,
            Err(error) => error.id(),
        };
        // 被停掉的已经不在登记里，也已经回过或不用回
        let Some(id) = self
            .running
            .iter()
            .find(|(_, call)| call.task == task)
            .map(|(id, _)| *id)
        else {
            return Vec::new();
        };
        let call = self.running.remove(&id).expect("found above");
        let (status, reply) = match done {
            Ok((_, Some(result))) => (
                match result.is_error {
                    true => PeerCallStatus::Failed,
                    false => PeerCallStatus::Succeeded,
                },
                result.reply(id),
            ),
            Ok((_, None)) => (PeerCallStatus::Failed, CallError::Timeout.reply(id)),
            Err(error) => {
                tracing::warn!("remote-control: a shared tool stopped unexpectedly: {error}");
                (PeerCallStatus::Failed, CallError::Unavailable.reply(id))
            }
        };
        self.provider.finish(&self.server_id, call.record, status);
        vec![reply]
    }

    fn stop(&mut self, id: u64, status: PeerCallStatus) {
        if let Some(call) = self.running.remove(&id) {
            call.abort.abort();
            self.provider.finish(&self.server_id, call.record, status);
        }
    }

    /// 对方发来的一条消息；不是跨端工具的返回 None。给出的消息要立即发回。
    pub fn receive(&mut self, message: &Value) -> Option<Vec<Value>> {
        match message["method"].as_str()? {
            CANCEL => {
                if let Some(id) = message["params"]["id"].as_u64() {
                    self.stop(id, PeerCallStatus::Cancelled);
                }
                Some(Vec::new())
            }
            CALL => {
                let id = message["id"].as_u64()?;
                Some(match self.start(id, &message["params"]) {
                    Ok(()) => Vec::new(),
                    Err(error) => vec![error.reply(id)],
                })
            }
            _ => None,
        }
    }

    fn start(&mut self, id: u64, params: &Value) -> Result<(), CallError> {
        let call: Call =
            serde_json::from_value(params.clone()).map_err(|_| CallError::Unavailable)?;
        // 号还在用：对方出了错，不能让后来的顶掉先来的
        if self.running.contains_key(&id) || self.running.len() >= MAX_PENDING {
            return Err(CallError::Unavailable);
        }
        let lent = self.provider.lend(self);
        let Some(capability) = lent
            .into_iter()
            .find(|capability| capability.id == call.capability_id)
        else {
            self.provider
                .record(&self.server_id, &call, PeerCallStatus::Denied);
            return Err(CallError::Unauthorized);
        };
        let executor = capability
            .toolset
            .iter()
            .flat_map(|toolset| &toolset.tools)
            .find(|entry| entry.tool.schema.name == call.tool)
            .map(|entry| entry.tool.executor.clone())
            .ok_or(CallError::Unavailable)?;
        let record = self
            .provider
            .record(&self.server_id, &call, PeerCallStatus::Running);
        let token = uuid::Uuid::new_v4().to_string();
        let exec = ToolExecution {
            call_id: token.clone(),
            token,
            root_call_id: None,
            name: call.tool,
            arguments: call.arguments,
            // 没有本机会话（见 ftai_agent::peer_capabilities::PeerTool）
            agent: AgentRef {
                id: String::new(),
                cwd: None,
            },
            model: None,
        };
        let slots = self.slots.clone();
        let abort = self.tasks.spawn(async move {
            let run = async {
                let _slot = slots.acquire_owned().await.ok()?;
                Some(CallResult::of(
                    &executor.execute(exec, PathBuf::new()).await,
                ))
            };
            tokio::time::timeout(CALL_TIMEOUT, run).await.ok().flatten()
        });
        self.running.insert(
            id,
            Running {
                task: abort.id(),
                abort,
                capability: capability.id,
                record,
            },
        );
        Ok(())
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        for id in self.running.keys().copied().collect::<Vec<_>>() {
            self.stop(id, PeerCallStatus::Cancelled);
        }
        let mut state = self.provider.state.lock().unwrap();
        // 同一台设备已经又连上时，登记是新连接的
        if state
            .connected
            .get(&self.server_id)
            .is_some_and(|connected| connected.link == self.id)
        {
            state.connected.remove(&self.server_id);
        }
        drop(state);
        bump(&self.provider.changes);
    }
}
