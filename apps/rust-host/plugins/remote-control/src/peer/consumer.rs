//! 被控端一侧：把控制端共享来的能力登记成按需加载的工具，调用时经加密连接请控制端执行。
//!
//! - **名字**：`peer__<控制端>__<原名>`，`<控制端>` 取它长期公钥的短哈希。不用设备标识（对方自报，同一台机器的开发版与正式版
//!   相同），也不用设备名（会改，主机名还会随网络变）：名字变了，会话里已加载的工具就对不上了。设备名写在索引行与用法里。
//! - **说明**：控制端写的是工具原名，这里整词换成登记的名字，免得模型去调不存在的工具。
//! - **登记的去留**：用户关掉共享、能力不可用、设备被移除或换了账号时撤掉。只是连接断了时留着，调用回「设备离线」：反复
//!   撤掉再加回会让所有会话的提示缓存每次都失效，模型也说不出是哪台设备不在。重新连上、内容没变时登记原样不动。
//! - **审批**：不用工具的 `needs_approval`，它在「完全访问」下会被当成不能询问而拒绝；这里在 `tools/pre-execute` 里按会话的
//!   权限判（[`approval`]），同 MCP 插件。
//!
//! 状态变化（[`PeerConsumer::sync`]、[`PeerConsumer::offline`]、[`PeerConsumer::forget`] 等）由集线器在它的锁里按帧的顺序调用：
//! 这里只登记与撤销，不回头调用集线器。发调用走 [`PeerChannel`]，那时不持有这里的锁。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::peer_capabilities::LocalizedText;
use ftai_agent::permissions::{ApprovalPolicy, SandboxMode};
use ftai_agent::registry::{Tool, ToolContent, ToolExecutor, ToolGroup, ToolRegistry, ToolResult};
use ftai_ext::{PreToolDecision, ToolErrorInfo, ToolExecution, ToolSchema, ToolsPreExecute};
use ftai_framework::Context;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::wire::{Call, CallError, SharedCapability, parse_reply};
use crate::clients::{ClientPeer, ConnId};

const PREFIX: &str = "peer__";
/// 前缀里控制端公钥哈希的十六进制位数。
const HASH_CHARS: usize = 6;
/// 各家模型接口都收的函数名长度。
const MAX_NAME_CHARS: usize = 64;
/// 单个工具定义（名字、描述与参数）的上限，同模型可见文本的守卫。
const MAX_TOOL_CHARS: usize = 4_000;
/// 一次调用从发出到收到结果的上限，含在控制端排队的时间。控制端自己也按它停（[`super::provider`]）。
pub const CALL_TIMEOUT: Duration = Duration::from_secs(30);

const ERROR_NAME: &str = "PeerToolError";

/// 没有拿到控制端的应答。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Disconnected;

/// 向一条控制端连接发一次调用，由集线器实现。丢掉返回的 future 就是取消，控制端会收到通知。
pub trait PeerChannel: Send + Sync {
    fn call(
        self: Arc<Self>,
        conn: ConnId,
        call: Call,
    ) -> BoxFuture<'static, Result<Value, Disconnected>>;
}

struct Device {
    name: String,
    /// 此刻的连接；断了时为 None，登记留着。
    conn: Option<ConnId>,
    capabilities: Vec<SharedCapability>,
    /// 工具与组说明登记在它上面。
    scope: Context,
    /// 登记了的工具名。
    tools: Vec<String>,
}

pub struct PeerConsumer {
    ctx: Context,
    registry: Arc<ToolRegistry>,
    channel: OnceLock<Weak<dyn PeerChannel>>,
    /// 控制端长期公钥（base64）→ 它共享来的能力。
    devices: Mutex<HashMap<String, Device>>,
    weak: Weak<PeerConsumer>,
}

/// 工具名里代表这台控制端的一段。
fn device_code(public_key: &str) -> String {
    Sha256::digest(public_key.as_bytes())
        .iter()
        .flat_map(|byte| [byte >> 4, byte & 0xf])
        .take(HASH_CHARS)
        .filter_map(|digit| char::from_digit(u32::from(digit), 16))
        .collect()
}

/// 审批卡与给模型的说明里的设备名。去掉 macOS Bonjour 的 `.local` 后缀，与设备页的写法一致；引号会和框住它的引号混在
/// 一起，换行会把一句话断开，都换掉。
fn friendly_name(raw: &str) -> String {
    const SUFFIX: &str = ".local";
    let name = raw.replace('"', "'");
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let at = name.len().saturating_sub(SUFFIX.len());
    let name = match name.get(at..) {
        Some(end) if end.eq_ignore_ascii_case(SUFFIX) => name[..at].trim_end(),
        _ => &name,
    };
    match name {
        "" => "unnamed device".to_owned(),
        name => name.to_owned(),
    }
}

/// 登记的名字；原名不合函数名的规则或太长时为 None。
fn public_name(device: &str, raw: &str) -> Option<String> {
    let legal = !raw.is_empty()
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    let name = format!("{PREFIX}{device}__{raw}");
    (legal && name.len() <= MAX_NAME_CHARS).then_some(name)
}

/// 一项能力里各工具的原名 → 登记的名字；名字不能用的不在里面。
type Names = HashMap<String, String>;

fn public_names(device: &str, capability: &SharedCapability) -> Names {
    capability
        .tools
        .iter()
        .filter_map(|tool| Some((tool.name.clone(), public_name(device, &tool.name)?)))
        .collect()
}

/// 把文中的工具原名整词换成登记的名字。工具名可以带 `-`，普通的连字符短语里也会出现工具名（`notes_search-based`）：连着
/// `-` 的整段先当一个名字查，不是再按 `-` 拆开逐段查。
fn rename(text: &str, names: &Names) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let mut renamed = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        let end = rest.find(|c| !word(c)).unwrap_or(rest.len());
        let (token, after) = rest.split_at(end);
        match names.get(token) {
            Some(name) => renamed.push_str(name),
            None => {
                for (index, part) in token.split('-').enumerate() {
                    if index > 0 {
                        renamed.push('-');
                    }
                    renamed.push_str(names.get(part).map_or(part, String::as_str));
                }
            }
        }
        let gap = after.find(word).unwrap_or(after.len());
        renamed.push_str(&after[..gap]);
        rest = &after[gap..];
    }
    renamed
}

/// 参数 schema 里只有 `description` 是说明文字，其余（字段名、枚举值）原样发回控制端，不能动。
fn rename_descriptions(schema: &Value, names: &Names) -> Value {
    match schema {
        Value::Object(fields) => fields
            .iter()
            .map(|(key, value)| {
                let value = match value.as_str() {
                    Some(text) if key == "description" => rename(text, names).into(),
                    _ => rename_descriptions(value, names),
                };
                (key.clone(), value)
            })
            .collect(),
        Value::Array(items) => items
            .iter()
            .map(|item| rename_descriptions(item, names))
            .collect(),
        other => other.clone(),
    }
}

/// 组的说明（给模型的英文）。时间一句：控制端按自己的时区读不带偏移的时间，与这台机器的常常不同。
fn group(device: &str, capability: &SharedCapability, names: &Names) -> ToolGroup {
    ToolGroup {
        purpose: format!(
            "On the user's device \"{device}\": {}",
            rename(&capability.purpose, names)
        ),
        instructions: format!(
            "## Tools on the user's device \"{device}\"\n\n\
These tools run on \"{device}\", not on this machine. When a tool takes a date or time, include the UTC offset: a time without one is read in that device's time zone. If a tool says the device is offline or that sharing is off, stop using these tools and tell the user what to do on \"{device}\".\n\n{}",
            rename(capability.instructions.trim(), names)
        ),
    }
}

fn definition_chars(schema: &ToolSchema) -> usize {
    schema.name.chars().count()
        + schema.description.chars().count()
        + schema.parameters.to_string().chars().count()
}

/// 一项能力在这台设备上要登记的工具：登记的定义、原名与给用户看的标题。不合规则的工具跳过，不影响其余的。
fn definitions(
    device_name: &str,
    names: &Names,
    capability: &SharedCapability,
) -> (Vec<(ToolSchema, String, LocalizedText, bool)>, ToolGroup) {
    let mut definitions = Vec::new();
    for tool in &capability.tools {
        let Some(name) = names.get(&tool.name) else {
            tracing::warn!("remote-control: skipped a shared tool with an unusable name");
            continue;
        };
        let schema = ToolSchema {
            name: name.clone(),
            description: rename(&tool.description, names),
            parameters: rename_descriptions(&tool.parameters, names),
        };
        if definition_chars(&schema) > MAX_TOOL_CHARS {
            tracing::warn!("remote-control: skipped the shared tool {name}: too large");
            continue;
        }
        let title = LocalizedText::new(
            format!(
                "{} (from {device_name}) · {}",
                capability.label.en, tool.title.en
            ),
            format!(
                "{}（来自 {device_name}）· {}",
                capability.label.zh, tool.title.zh
            ),
        );
        definitions.push((schema, tool.name.clone(), title, tool.concurrency_safe));
    }
    (definitions, group(device_name, capability, names))
}

fn failed(message: &str, code: &str) -> ToolResult {
    ToolResult::failed(message, ERROR_NAME, code)
}

fn offline_message(device: &str) -> String {
    format!(
        "The user's device \"{device}\" is offline. The user can open FtAi on \"{device}\" and try again."
    )
}

/// 会话能不能不问就用：完全访问直接用；其余要问，「替我审批」的询问由核心交给审查者；问不了的（如子 agent）拒绝。
pub fn approval(mode: SandboxMode, can_ask: bool, device: &str) -> Option<PreToolDecision> {
    if mode == SandboxMode::DangerFullAccess {
        return None;
    }
    if !can_ask {
        return Some(PreToolDecision::Deny {
            reason: "Using a tool on the user's other device needs approval, but approval cannot be requested in the current permission mode, so the tool was not run.".into(),
            info: Some(ToolErrorInfo::new(ERROR_NAME, "PEER_APPROVAL_UNAVAILABLE")),
        });
    }
    Some(PreToolDecision::ask(
        Some(format!(
            "Reads data from the user's own device \"{device}\", which the user shared with this machine. The result is saved in this conversation."
        )),
        Some(json!({
            "en": format!("Reads data on your device {device}. The result is saved in this conversation."),
            "zh": format!("读取你的设备 {device} 上的数据，结果会保存在本对话中。"),
        })),
    ))
}

impl PeerConsumer {
    pub fn new(ctx: Context, registry: Arc<ToolRegistry>) -> Arc<PeerConsumer> {
        Arc::new_cyclic(|weak| PeerConsumer {
            ctx,
            registry,
            channel: OnceLock::new(),
            devices: Mutex::default(),
            weak: weak.clone(),
        })
    }

    /// 集线器建好后接上；只持弱引用，集线器反过来持有这里。
    pub fn connect(&self, channel: Weak<dyn PeerChannel>) {
        let _ = self.channel.set(channel);
    }

    /// 控制端此刻共享的全部能力。与登记着的一样时只换连接，不动登记。
    pub fn sync(&self, peer: &ClientPeer, conn: ConnId, capabilities: Vec<SharedCapability>) {
        let mut devices = self.devices.lock().unwrap();
        let name = friendly_name(&peer.device_name);
        if let Some(device) = devices.get_mut(&peer.public_key)
            && device.name == name
            && device.capabilities == capabilities
        {
            device.conn = Some(conn);
            return;
        }
        // 注册表不许重名，先撤旧的再登记新的
        if let Some(device) = devices.remove(&peer.public_key) {
            device.scope.dispose();
        }
        if capabilities.is_empty() {
            return;
        }
        let scope = self.ctx.child("remote-control: peer tools");
        let mut device = Device {
            name,
            conn: Some(conn),
            capabilities,
            scope,
            tools: Vec::new(),
        };
        self.register(&peer.public_key, &mut device);
        devices.insert(peer.public_key.clone(), device);
    }

    fn register(&self, public_key: &str, device: &mut Device) {
        let code = device_code(public_key);
        for capability in &device.capabilities {
            let group = format!("peer:{code}:{}", capability.id);
            let names = Arc::new(public_names(&code, capability));
            let (definitions, info) = definitions(&device.name, &names, capability);
            for (schema, raw, title, concurrency_safe) in definitions {
                let name = schema.name.clone();
                let tool = Tool {
                    schema,
                    executor: Arc::new(PeerExecutor {
                        consumer: self.weak.clone(),
                        public_key: public_key.to_owned(),
                        device: device.name.clone(),
                        capability_id: capability.id.clone(),
                        raw,
                        names: names.clone(),
                        title,
                        concurrency_safe,
                    }),
                    needs_approval: false,
                };
                // 换一份登记不打断执行中的调用：结论由控制端的应答给，所以执行跟着插件的作用域，不跟着这份登记
                match self.registry.register_deferred_with_execution(
                    &device.scope,
                    &self.ctx,
                    None,
                    &group,
                    tool,
                ) {
                    Ok(_) => device.tools.push(name),
                    Err(error) => {
                        tracing::warn!("remote-control: registering a peer tool failed: {error:#}")
                    }
                }
            }
            self.registry.tool_group(&device.scope, &group, info);
        }
    }

    /// 连接断了：登记留着，调用回「设备离线」。
    pub fn offline(&self, conn: ConnId) {
        for device in self.devices.lock().unwrap().values_mut() {
            if device.conn == Some(conn) {
                device.conn = None;
            }
        }
    }

    /// 不再认识这台控制端（解除配对）。
    pub fn forget(&self, public_key: &str) {
        self.retain(|known| known != public_key);
    }

    /// 只留下认的控制端。
    pub fn retain(&self, keep: impl Fn(&str) -> bool) {
        self.devices.lock().unwrap().retain(|public_key, device| {
            let kept = keep(public_key);
            if !kept {
                device.scope.dispose();
            }
            kept
        });
    }

    /// 全部撤掉（关闭远程控制、换账号）。
    pub fn clear(&self) {
        self.retain(|_| false);
    }

    /// 这个工具所在的设备：名字与它此刻的连接；不是借来的工具时为 None。
    fn device_of(&self, tool: &str) -> Option<(String, Option<ConnId>)> {
        self.devices
            .lock()
            .unwrap()
            .values()
            .find(|device| device.tools.iter().any(|name| name == tool))
            .map(|device| (device.name.clone(), device.conn))
    }

    /// 派发前的判定。设备离线时直接拒绝，不让用户白批准一次。
    fn decide(&self, engine: &Engine, exec: &ToolExecution) -> Option<PreToolDecision> {
        if !exec.name.starts_with(PREFIX) {
            return None;
        }
        let (device, conn) = self.device_of(&exec.name)?;
        if conn.is_none() {
            return Some(PreToolDecision::Deny {
                reason: offline_message(&device),
                info: Some(ToolErrorInfo::new(ERROR_NAME, "PEER_OFFLINE")),
            });
        }
        // 会话不在宿主上时按只读、能询问：问不出去时核心按拒绝处理
        let (mode, can_ask) = match engine.permissions(&exec.agent.id) {
            Ok(Some(permissions)) => (
                permissions.mode,
                permissions.policy != ApprovalPolicy::Never,
            ),
            _ => (SandboxMode::ReadOnly, true),
        };
        approval(mode, can_ask, &device)
    }

    /// 接上审批判定。
    pub fn guard_calls(self: &Arc<Self>, engine: &Arc<Engine>) {
        let (consumer, engine) = (self.weak.clone(), Arc::downgrade(engine));
        self.ctx
            .on_waterfall::<ToolsPreExecute, _, _>(move |exec: ToolExecution, next| {
                let decision = consumer
                    .upgrade()
                    .zip(engine.upgrade())
                    .and_then(|(consumer, engine)| consumer.decide(&engine, &exec));
                async move {
                    match decision {
                        None => next.run(exec).await,
                        // 询问之前先让下游判：下游的拒绝优先
                        Some(ask @ PreToolDecision::Ask { .. }) => match next.run(exec).await {
                            PreToolDecision::Allow => ask,
                            downstream => downstream,
                        },
                        Some(decision) => decision,
                    }
                }
            });
    }

    fn route(&self, public_key: &str) -> Option<(ConnId, Arc<dyn PeerChannel>)> {
        let conn = self.devices.lock().unwrap().get(public_key)?.conn?;
        Some((conn, self.channel.get()?.upgrade()?))
    }
}

/// 借来的一个工具。
struct PeerExecutor {
    consumer: Weak<PeerConsumer>,
    public_key: String,
    device: String,
    capability_id: String,
    raw: String,
    names: Arc<Names>,
    title: LocalizedText,
    concurrency_safe: bool,
}

impl ToolExecutor for PeerExecutor {
    /// 时限在这里自己管（不用 `timeout`）：超时要说清是哪台设备没回应。
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let route = self
            .consumer
            .upgrade()
            .and_then(|consumer| consumer.route(&self.public_key));
        let (device, names) = (self.device.clone(), self.names.clone());
        let call = Call {
            capability_id: self.capability_id.clone(),
            tool: self.raw.clone(),
            arguments: exec.arguments,
        };
        Box::pin(async move {
            let offline = || failed(&offline_message(&device), "PEER_OFFLINE");
            let Some((conn, channel)) = route else {
                return offline();
            };
            let timed_out = || {
                failed(
                    &format!(
                        "The user's device \"{device}\" did not finish within {} seconds.",
                        CALL_TIMEOUT.as_secs()
                    ),
                    "PEER_TIMEOUT",
                )
            };
            match tokio::time::timeout(CALL_TIMEOUT, channel.call(conn, call)).await {
                Err(_) => timed_out(),
                Ok(Err(Disconnected)) => offline(),
                Ok(Ok(reply)) => match parse_reply(&reply) {
                    // 报错是写给模型的说明，会叫它改用哪个工具；成功的结果是用户的数据，一字不动
                    Ok(mut result) if result.is_error => {
                        for content in &mut result.content {
                            if let ToolContent::Text { text } = content {
                                *text = rename(text, &names);
                            }
                        }
                        result
                    }
                    Ok(result) => result,
                    Err(CallError::Timeout) => timed_out(),
                    Err(CallError::Unauthorized) => failed(
                        &format!(
                            "The user turned off sharing of this tool on \"{device}\". Only the user can turn it back on, on the Devices page of FtAi on \"{device}\"."
                        ),
                        "PEER_NOT_SHARED",
                    ),
                    Err(CallError::Unavailable) => failed(
                        &format!(
                            "This tool is not available on \"{device}\" right now. The user can check it in FtAi on \"{device}\"."
                        ),
                        "PEER_UNAVAILABLE",
                    ),
                },
            }
        })
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        self.concurrency_safe
    }

    fn display_title(&self) -> Option<LocalizedText> {
        Some(self.title.clone())
    }

    /// 对话里的工具行也不显示函数名。`title` 是现有的单语标题，`displayTitle` 让界面按语言取。
    fn present_call(&self, _arguments: &str) -> Option<BoxFuture<'static, Option<Value>>> {
        let view = json!({ "card": "generic", "title": self.title.en, "displayTitle": self.title });
        Some(Box::pin(async move { Some(view) }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer::wire::SharedTool;

    fn capability(name: &str, description: String) -> SharedCapability {
        SharedCapability {
            id: "notes".into(),
            label: LocalizedText::new("Notes", "笔记"),
            purpose: "Look up notes with notes_search".into(),
            instructions: "Start with notes_search, then notes_read.".into(),
            tools: vec![
                SharedTool {
                    name: name.into(),
                    title: LocalizedText::new("Search", "搜索"),
                    description,
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "notes_read": { "type": "string", "description": "An id from `notes_read`." }
                        },
                    }),
                    concurrency_safe: true,
                },
                SharedTool {
                    name: "notes_read".into(),
                    title: LocalizedText::new("Read", "读取"),
                    description: "Read one note.".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                    concurrency_safe: true,
                },
            ],
        }
    }

    fn defined(
        capability: &SharedCapability,
    ) -> (Vec<(ToolSchema, String, LocalizedText, bool)>, ToolGroup) {
        definitions("Mac", &public_names("abc123", capability), capability)
    }

    #[test]
    fn tool_mentions_are_renamed_as_whole_words_and_schema_keys_are_left_alone() {
        let text = "Use notes_search or `notes_read`; notes_search_all is something else.";
        let (tools, group) = defined(&capability("notes_search", text.into()));
        assert_eq!(
            tools[0].0.description,
            "Use peer__abc123__notes_search or `peer__abc123__notes_read`; notes_search_all is something else."
        );
        let properties = &tools[0].0.parameters["properties"];
        assert_eq!(
            properties["notes_read"]["description"],
            "An id from `peer__abc123__notes_read`."
        );
        assert!(
            group
                .instructions
                .contains("Start with peer__abc123__notes_search, then peer__abc123__notes_read.")
        );
        assert!(group.purpose.contains("peer__abc123__notes_search"));
    }

    #[test]
    fn hyphenated_tool_names_are_renamed_whole_and_ordinary_hyphenated_phrases_keep_their_shape() {
        let text =
            "Call `notes-list`, not notes-list-all; a notes_search-based look-up reads notes.";
        let (tools, _) = defined(&capability("notes-list", text.into()));
        assert_eq!(
            tools[0].0.description,
            "Call `peer__abc123__notes-list`, not notes-list-all; a notes_search-based look-up reads notes."
        );
        let text = "A notes_search-based look-up, then notes_read--one at a time.";
        let (tools, _) = defined(&capability("notes_search", text.into()));
        assert_eq!(
            tools[0].0.description,
            "A peer__abc123__notes_search-based look-up, then peer__abc123__notes_read--one at a time."
        );
    }

    #[test]
    fn device_names_read_like_the_devices_page_and_stay_on_one_quoted_line() {
        for (raw, shown) in [
            ("Alices-Mac.local", "Alices-Mac"),
            ("Alices-Mac.LOCAL ", "Alices-Mac"),
            ("build.local.example", "build.local.example"),
            ("书房的电脑.local", "书房的电脑"),
            ("书房", "书房"),
            ("The \"big\"\nmachine", "The 'big' machine"),
            (".local", "unnamed device"),
            ("  ", "unnamed device"),
        ] {
            assert_eq!(friendly_name(raw), shown);
        }
    }

    #[test]
    fn unusable_names_and_oversized_definitions_are_skipped_without_dropping_the_rest() {
        let registered = |capability: &SharedCapability| -> Vec<String> {
            defined(capability)
                .0
                .into_iter()
                .map(|(schema, ..)| schema.name)
                .collect()
        };
        let read = ["peer__abc123__notes_read".to_owned()];
        assert_eq!(registered(&capability("no spaces", String::new())), read);
        assert_eq!(
            registered(&capability(&"n".repeat(64), String::new())),
            read
        );
        assert_eq!(
            registered(&capability("notes_search", "x".repeat(MAX_TOOL_CHARS))),
            read
        );
    }

    #[test]
    fn the_name_prefix_depends_only_on_the_controllers_key() {
        assert_eq!(device_code("key-1"), device_code("key-1"));
        assert_ne!(device_code("key-1"), device_code("key-2"));
        assert_eq!(device_code("key-1").len(), HASH_CHARS);
    }

    #[test]
    fn full_access_runs_other_modes_ask_and_sessions_that_cannot_ask_are_refused() {
        assert_eq!(approval(SandboxMode::DangerFullAccess, false, "Mac"), None);
        for mode in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
            assert!(matches!(
                approval(mode, true, "Mac"),
                Some(PreToolDecision::Ask { .. })
            ));
            assert!(matches!(
                approval(mode, false, "Mac"),
                Some(PreToolDecision::Deny { info: Some(info), .. })
                    if info.code == "PEER_APPROVAL_UNAVAILABLE"
            ));
        }
    }
}
