//! 应用进程（`ftai app --profile <名>`，项目规格文档）：外部应用经命令行拉起一个只装某个 profile 的插件的插件进程，
//! 参数与 stdio 交给插件，同 dsh 的 `dsh --profile <名> --stdio`。
//!
//! - profile 是数据目录下的 `profiles/<名>/plugins/`，布局与再核对同用户的插件目录，装卸与读插件清单见 [`crate::profiles`]；
//!   随应用分发的与用户装的插件都不在这个进程里，登录、会话、设置、模型路由与 MCP 照常与用户共用。
//! - 每个 `app.open` 起一个进程，互不相干。进程崩了不重启，订阅以退出码 1 结束；订阅被取消（`ftai` 退出或被杀、连接断开）
//!   时结束进程，它的注册随之撤销。
//! - stdio：宿主开两个只有本用户连得上的端点，一个给应用的 stdin、一个给 stdout（Unix 套接字放在 0700 的临时目录里；Windows 是
//!   命名管道），插件运行时照 `welcome` 里给的连上来（packages/plugin-runtime/src/app-entry.ts）。插件写出的经
//!   推送交给 `ftai`，`ftai` 的 stdin 经 `app.input` 写进去，`app.closeInput` 整个关掉 stdin 那个端点：插件读到结尾，还能接着往
//!   stdout 写完。分成两个是因为 Windows 的命名管道不能只关一半。插件进程的 stderr 同样推给 `ftai`。
//! - 插件注册的全宿主共用的名字（remote 命名空间等）与已有的撞了：那一项注册失败、记为加载失败，这个应用以 1 退出，先开的
//!   照常。
//! - 只作用于自己的会话：它建的、续上的会话（[`Owned`]），以及这些会话下的子会话。它的作用域带会话过滤
//!   （`Context::filtered`），注册的工具、提示词段、运行环境段与工具关口只在这些会话上生效；按会话的扩展点只在这些会话上调它的
//!   监听者（[`session_of`]），全宿主的扩展点照常调。读会话的接口照旧能读全部。用户装的插件与核心照常作用于它的会话。
//!
//! 宿主协议（只给本机的客户端，不对远程控制的控制端放开）：
//!
//! - `app.open { profile, args, cwd }`，流式：先推 `{ type: "opened", id }`；插件全部激活后推 `started`，有插件没加载起来时推
//!   `failed { failures }` 并结束进程；`stdout { data }`、`stderr { data }` 是 base64 的原始字节；最后推 `exit { code }`，流随之
//!   结束。退出码是插件调 `ctx.appExit` 给的，没给就退出（崩溃、启动失败）是 1。
//! - `app.input { id, data }`（base64）、`app.closeInput { id }`：按顺序写进应用的 stdin。调用方等上一个答复再发下一个。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_agent::engine::Engine;
use ftai_agent::registry::ToolRegistry;
use ftai_framework::{Context, Plugins, SessionFilter};
use ftai_remote::{Remote, RemoteError};
use futures::StreamExt;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;

use crate::profiles::Profiles;
use crate::runtime::{Role, RuntimeProcesses};
use crate::worker::{Launch, Worker, run};
use crate::{AppEntry, Config, LoadFailure};

/// 进程退出之后，等 stdio 与 stderr 上剩下的字节读完的上限：端点随进程关闭，正常很快就读到结尾。
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// 读 stdio、stderr 一次最多读这么多字节，推送一条。
const CHUNK: usize = 64 * 1024;

/// 推给 `ftai app` 的一条。
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Item {
    Opened { id: u64 },
    Started,
    Failed { failures: Vec<LoadFailure> },
    Stdout { data: String },
    Stderr { data: String },
    Exit { code: i32 },
}

type Output = mpsc::UnboundedSender<Result<Item, RemoteError>>;

/// 应用进程的起法，交给 [`run`]：参数、stdio 端点与工作目录，启动结果与退出请求报给 `entry`。
pub(crate) struct AppLaunch {
    pub(crate) args: Vec<String>,
    /// 插件运行时连上来读 stdin、写 stdout 的端点（Unix 套接字的路径，或 Windows 命名管道的名字）。
    pub(crate) stdin: String,
    pub(crate) stdout: String,
    /// 进程的工作目录：调用方的当前目录（同 dsh 进程继承调用方的）。
    pub(crate) cwd: PathBuf,
    /// 进程的环境变量：调用方的（同上）；调用方没给时（旧版 `ftai`）沿用后台服务的。
    pub(crate) env: Option<BTreeMap<String, String>>,
    pub(crate) entry: Arc<dyn AppEntry>,
    /// 它的会话（[`Owned`]）。
    pub(crate) owned: Arc<Owned>,
    /// 再核对没通过、没交给进程的插件：同样算启动失败。
    rejected: Vec<LoadFailure>,
    /// 核心插件：算启动成功之前等它们都有结果。
    core: Option<Arc<Plugins>>,
    output: Output,
    /// 转进程输出的任务：进程退出后等它读完。
    forwarding: Mutex<Option<JoinHandle<()>>>,
}

impl AppLaunch {
    /// 把插件进程的输出原样推给 `ftai app`。不挂在插件进程的作用域上：进程退出、作用域撤销之后还要读完剩下的。
    pub(crate) fn forward_output(&self, mut received: mpsc::UnboundedReceiver<Vec<u8>>) {
        let output = self.output.clone();
        let task = tokio::spawn(async move {
            while let Some(chunk) = received.recv().await {
                let data = STANDARD.encode(chunk);
                if output.send(Ok(Item::Stderr { data })).is_err() {
                    return;
                }
            }
        });
        *self.forwarding.lock() = Some(task);
    }

    /// 进程里的插件激活完了，`failed` 是没加载起来的：报给入口，返回算不算启动成功。
    pub(crate) async fn activated(&self, failed: &[LoadFailure]) -> bool {
        if let Some(core) = &self.core {
            core.all_settled().await;
        }
        let failures = [&self.rejected, failed].concat();
        self.entry.started(&failures);
        failures.is_empty()
    }

    async fn output_done(&self) {
        let task = self.forwarding.lock().take();
        if let Some(task) = task {
            let _ = tokio::time::timeout(DRAIN_TIMEOUT, task).await;
        }
    }
}

/// 读到结尾为止，每次读到的字节编码成一条推送。
async fn pump(mut reader: impl AsyncRead + Unpin, output: Output, item: fn(String) -> Item) {
    let mut buffer = vec![0; CHUNK];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => return,
            Ok(read) => {
                if output
                    .send(Ok(item(STANDARD.encode(&buffer[..read]))))
                    .is_err()
                {
                    return;
                }
            }
        }
    }
}

/// 应用进程的会话：它建的、续上的（插件调 `agents.create`、`agents.resume`、`sessions.prepare`、`sessions.fork` 时登记，
/// 没给会话 id 的先由宿主生成一个，效果同插件自己给了），以及这些会话下的子会话（沿会话头的 `parentSession` 往上找）。
pub(crate) struct Owned {
    sessions: Mutex<HashSet<String>>,
    engine: std::sync::Weak<Engine>,
    /// 这个应用的 profile 名：它的调用带着它（`Caller::app`），建的、分叉出的会话据此记下来源。
    profile: String,
    /// 入口给的权限预设（`ftai app --preset`）：它建的、续上的、分叉出的会话在调用答复插件之前切到这个预设
    /// （[`Owned::apply_preset`]）。不给时不动，新会话照旧是核心的默认预设。
    preset: Option<String>,
}

/// 沿 `parentSession` 往上找的层数上限：子 agent 的委派深度远小于它，防的是会话头写成环。
const ANCESTRY_LIMIT: usize = 32;

impl Owned {
    fn new(engine: &Arc<Engine>, profile: String, preset: Option<String>) -> Owned {
        Owned {
            sessions: Mutex::default(),
            engine: Arc::downgrade(engine),
            profile,
            preset,
        }
    }

    pub(crate) fn profile(&self) -> &str {
        &self.profile
    }

    /// 这个会话归不归它：它登记的，或父会话链上有它登记的（只看在内存里的会话：子会话跑着时都在）。
    pub(crate) fn admits(&self, session: &str) -> bool {
        let sessions = self.sessions.lock();
        if sessions.contains(session) {
            return true;
        }
        let Some(engine) = self.engine.upgrade() else {
            return false;
        };
        let mut current = session.to_owned();
        for _ in 0..ANCESTRY_LIMIT {
            let Some(parent) = engine
                .live(&current)
                .and_then(|live| live.header().parent_session)
            else {
                return false;
            };
            if sessions.contains(&parent) {
                return true;
            }
            current = parent;
        }
        false
    }

    /// 插件建会话、续会话的调用：调用之前登记它的 id。`args` 是按位置的参数，没给 id 时补上宿主生成的。返回调用成功后要切到
    /// 入口预设的会话（[`Owned::apply_preset`]）：入口给了预设、调用会建出或续上会话时才有；`sessions.prepare` 只校验、
    /// 不建会话，之后建它的 `agents.create` 再切。
    pub(crate) fn claim_from(
        &self,
        service: &str,
        method: &str,
        args: &mut Value,
    ) -> Option<String> {
        let (index, field) = match (service, method) {
            ("agents", "create") => (0, Some("sessionId")),
            ("agents", "resume") => (0, Some("resumeSessionId")),
            ("sessions", "prepare") => (0, None),
            ("sessions", "fork") => (2, None),
            _ => return None,
        };
        let list = args.as_array_mut()?;
        while list.len() <= index {
            list.push(Value::Null);
        }
        let slot = &mut list[index];
        let id = match field {
            Some(field) => {
                if !slot.is_object() {
                    *slot = Value::Object(Default::default());
                }
                let value = &mut slot[field];
                ensure_id(value)
            }
            None => ensure_id(slot),
        };
        self.sessions.lock().insert(id.clone());
        (self.preset.is_some() && method != "prepare").then_some(id)
    }

    /// 把调用刚建出、续上的会话切到入口给的预设，在答复插件之前：插件拿到会话时已经是这个预设。记作用户的（不带插件名），
    /// 同 `ftai run --preset` 每次发送前的对齐；续上的会话也照入口的，用户在界面上改过的随之被换掉。切不了时（如子 agent 的
    /// 会话）这次调用报错，不让会话以比入口要的更宽的权限跑。
    pub(crate) fn apply_preset(&self, session: &str) -> anyhow::Result<()> {
        let Some(preset) = &self.preset else {
            return Ok(());
        };
        let engine = self
            .engine
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
        engine.set_preset_from_entry(session, preset)
    }

    /// 测试用：已经登记了这些会话。
    #[cfg(test)]
    pub(crate) fn of(sessions: &[&str]) -> Owned {
        Owned {
            sessions: Mutex::new(sessions.iter().map(|id| (*id).to_owned()).collect()),
            engine: std::sync::Weak::new(),
            profile: "test".to_owned(),
            preset: None,
        }
    }
}

/// 位置上已有的会话 id，没有（null）时填上一个新生成的。
fn ensure_id(value: &mut Value) -> String {
    match value.as_str() {
        Some(id) => id.to_owned(),
        None => {
            let id = ftai_agent::engine::new_session_id();
            *value = Value::String(id.clone());
            id
        }
    }
}

/// 按会话的扩展点：输入里会话 id 所在的位置（JSON 指针）。不在这张表里的是全宿主的（`*/change`、`llm/adapters-updated` 等），
/// 对谁都调。表与扩展点表（ftai_ext 的 `points!`）的对应由测试核对：新加的扩展点要在这里或 [`GLOBAL_POINTS`] 里归类。
fn session_paths(point: &str) -> Option<&'static [&'static str]> {
    Some(match point {
        "tools/pre-execute" | "tools/execute" => &["/agent/id"],
        "tools/post-execute" | "tools/result" => &["/exec/agent/id"],
        "agent/created"
        | "agent/assistant-stream"
        | "agent/disposed"
        | "agent/status"
        | "agent/error"
        | "agent/inbox/inserted"
        | "agent/inbox/claimed"
        | "agent/inbox/discarded"
        | "agent/pre-step"
        | "agent/request"
        | "agent/request-error"
        | "agent/turn-stopping"
        | "system-prompt/assemble" => &["/agent/id"],
        "session/created" | "session/disposed" | "session/flush" | "subagent/start"
        | "subagent/end" => &["/id"],
        "session/event"
        | "workspace/session-activity"
        | "workspace/session-stop"
        | "goal/changed"
        | "goal/activation-changed"
        | "compaction/summary-error"
        | "user-questions/request"
        | "approval/request"
        | "llm/stream" => &["/sessionId"],
        "fs/write-intent" | "fs/edit-intent" | "fs/observed" => &["/execution/agent/id"],
        _ => return None,
    })
}

/// 全宿主的扩展点：不按会话。
#[cfg(test)]
const GLOBAL_POINTS: &[&str] = &[
    "tools/change",
    "system-prompt/change",
    "llm/adapters-updated",
    "schedule/changed",
    "ftai-packs/changed",
    "session/deleted",
    "ftai-account/user-changed",
    "ftai-account/subject-changed",
    "skills/change",
    "commands/change",
    "permission-presets/catalog-changed",
];

/// 这次触发是哪个会话的：全宿主的扩展点为 None；按会话的为 Some，输入里找不到会话 id 时（没有 agent 的组装、不是工具发起的
/// 文件操作、不在会话里的提问）为 Some(None)，应用进程不调。
pub(crate) fn session_of<T: Serialize>(point: &str, input: &T) -> Option<Option<String>> {
    let paths = session_paths(point)?;
    let value = serde_json::to_value(input).ok();
    Some(value.and_then(|value| {
        paths.iter().find_map(|path| {
            value
                .pointer(path)
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
    }))
}

/// 插件进程报来的启动结果与退出请求。
struct Events {
    output: Output,
    /// 退出码：插件要求的，或启动失败记的 1；第一次为准。
    code: Mutex<Option<i32>>,
    /// 已经推过 `started` 或 `failed`。
    reported: AtomicBool,
    /// 要开始收尾：插件要退出，或启动失败。
    exiting: Notify,
}

impl Events {
    fn finish(&self, code: i32) {
        self.code.lock().get_or_insert(code);
        self.exiting.notify_one();
    }

    /// 启动失败：没报过时推 `failed`，以 1 退出。
    fn fail(&self, failures: Vec<LoadFailure>) {
        if !self.reported.swap(true, Ordering::AcqRel) {
            let _ = self.output.send(Ok(Item::Failed { failures }));
        }
        self.finish(1);
    }
}

impl AppEntry for Events {
    fn started(&self, failed: &[LoadFailure]) {
        // 同 0.12 的 `dsh --profile`：profile 的插件要全部加载起来，有一个没起来就整个算启动失败
        if !failed.is_empty() {
            return self.fail(failed.to_vec());
        }
        if !self.reported.swap(true, Ordering::AcqRel) {
            let _ = self.output.send(Ok(Item::Started));
        }
    }

    fn exit(&self, code: i32) {
        self.finish(code);
    }
}

/// 开着的应用：id → 往它的 stdin 写的去处。
#[derive(Default)]
pub(crate) struct Apps {
    next: AtomicU64,
    inputs: Mutex<HashMap<u64, mpsc::UnboundedSender<Input>>>,
}

enum Input {
    Data(Vec<u8>),
    Close,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenParams {
    profile: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: PathBuf,
    /// `ftai` 的环境变量（[`AppLaunch::env`]）。
    #[serde(default)]
    env: Option<BTreeMap<String, String>>,
    /// 这个应用的会话用的权限预设（[`Owned::preset`]）。
    #[serde(default)]
    preset: Option<String>,
}

#[derive(Deserialize)]
struct InputParams {
    id: u64,
    #[serde(default)]
    data: String,
}

#[derive(Deserialize)]
struct CloseParams {
    id: u64,
}

/// 起应用进程要用的，随 TS 插件进程这个核心插件提供。
#[derive(Clone)]
pub(crate) struct Launcher {
    pub(crate) ctx: Context,
    pub(crate) config: Config,
    pub(crate) engine: Arc<Engine>,
    pub(crate) registry: Arc<ToolRegistry>,
    pub(crate) core: Option<Arc<Plugins>>,
    /// 起进程的一方；没有桌面端时为 None，打不开应用。
    pub(crate) processes: Option<Arc<RuntimeProcesses>>,
    pub(crate) apps: Arc<Apps>,
    /// profile 的插件目录；宿主没给插件目录时为 None，打不开应用。
    pub(crate) profiles: Option<Arc<Profiles>>,
}

/// 在宿主协议上登记 `app.open`、`app.input`、`app.closeInput`。
pub(crate) fn register_host_methods(remote: &Remote, launcher: Launcher) -> anyhow::Result<()> {
    let ctx = launcher.ctx.clone();
    let opening = launcher.clone();
    remote.stream(&ctx, "app.open", move |params: OpenParams| {
        let launcher = opening.clone();
        let id = launcher.apps.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (output, items) = mpsc::unbounded_channel();
        // 每个应用一个作用域：进程的注册挂在它上面；订阅被丢掉（取消、连接断开）时撤销，进程随之结束
        let scope = launcher.ctx.child(&format!("app#{id}"));
        let running = scope.clone();
        scope.spawn(async move { open(&launcher, &running, id, params, output).await });
        let closing = Disposing(scope);
        futures::stream::unfold(items, |mut items| async move {
            items.recv().await.map(|item| (item, items))
        })
        // 流活多久作用域就留多久
        .map(move |item| {
            let _ = &closing;
            item
        })
    })?;
    let apps = launcher.apps.clone();
    remote.call(&ctx, "app.input", move |params: InputParams| {
        let apps = apps.clone();
        async move {
            let data = STANDARD.decode(params.data.as_bytes()).map_err(|error| {
                RemoteError::new("invalid_params", format!("data is not base64: {error}"))
            })?;
            send(&apps, params.id, Input::Data(data))?;
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;
    let apps = launcher.apps;
    remote.call(&ctx, "app.closeInput", move |params: CloseParams| {
        let apps = apps.clone();
        async move {
            send(&apps, params.id, Input::Close)?;
            Ok::<_, RemoteError>(Value::Null)
        }
    })?;
    Ok(())
}

fn send(apps: &Apps, id: u64, input: Input) -> Result<(), RemoteError> {
    let inputs = apps.inputs.lock();
    let sender = inputs
        .get(&id)
        .ok_or_else(|| RemoteError::new("app/not-found", format!("no app {id} is open")))?;
    // 应用已经在收尾：写不进去也不算调用方的错
    let _ = sender.send(input);
    Ok(())
}

/// 订阅被丢掉时撤销应用的作用域。
struct Disposing(Context);

impl Drop for Disposing {
    fn drop(&mut self) {
        self.0.dispose();
    }
}

/// 应用结束（正常退出、崩溃或被取消）时摘掉 stdin 的去处、删掉 stdio 端点。
struct Cleanup {
    apps: Arc<Apps>,
    id: u64,
    endpoints: Option<stdio::Endpoints>,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        self.apps.inputs.lock().remove(&self.id);
        if let Some(endpoints) = self.endpoints.take() {
            endpoints.remove();
        }
    }
}

async fn open(launcher: &Launcher, scope: &Context, id: u64, params: OpenParams, output: Output) {
    let mut cleanup = Cleanup {
        apps: launcher.apps.clone(),
        id,
        endpoints: None,
    };
    let fail = |error: RemoteError| {
        let _ = output.send(Err(error));
    };
    if !params.cwd.is_absolute() || !params.cwd.is_dir() {
        return fail(RemoteError::new(
            "invalid_params",
            format!(
                "cwd must be an absolute directory: {}",
                params.cwd.display()
            ),
        ));
    }
    // 认不出的预设在起进程之前报错（错误码同 `permissionPresets.set`），`details` 带认得的预设，命令行据此说明
    if let Some(preset) = &params.preset
        && let Err(error) = ftai_agent::permissions::check_preset(preset)
    {
        return fail(
            RemoteError::new("permission/unknown-preset", format!("{error:#}")).with_details(
                serde_json::json!({
                    "preset": preset,
                    "available": ftai_agent::permissions::preset_names(),
                }),
            ),
        );
    }
    let Some(processes) = &launcher.processes else {
        return fail(RemoteError::new(
            "unavailable",
            "external apps need the desktop app",
        ));
    };
    // 再核对与用户的插件目录相同（同一个门禁与锁文件规则），只是换了目录、没有随应用分发的插件
    let Some(profiles) = &launcher.profiles else {
        return fail(RemoteError::new(
            "unavailable",
            "this installation has no plugin directory",
        ));
    };
    let (plugins, rejected) = match profiles.load(&params.profile).await {
        Ok(loaded) => loaded,
        Err(error) => return fail(error),
    };
    let (endpoints, stdin, stdout) = match stdio::Endpoints::create() {
        Ok(created) => created,
        Err(error) => {
            return fail(RemoteError::new(
                "internal",
                format!("cannot open the app's stdio: {error}"),
            ));
        }
    };
    let names = endpoints.names();
    let (input, inputs) = mpsc::unbounded_channel();
    launcher.apps.inputs.lock().insert(id, input);
    let relay = tokio::spawn(relay(
        stdin.accept(),
        stdout.accept(),
        inputs,
        output.clone(),
    ));
    cleanup.endpoints = Some(endpoints);
    let _ = output.send(Ok(Item::Opened { id }));

    let events = Arc::new(Events {
        output: output.clone(),
        code: Mutex::new(None),
        reported: AtomicBool::new(false),
        exiting: Notify::new(),
    });
    let owned = Arc::new(Owned::new(
        &launcher.engine,
        params.profile.clone(),
        params.preset,
    ));
    let launch = AppLaunch {
        args: params.args,
        stdin: names.0,
        stdout: names.1,
        cwd: params.cwd,
        env: params.env,
        entry: events.clone(),
        owned: owned.clone(),
        rejected: rejected.clone(),
        core: launcher.core.clone(),
        output: output.clone(),
        forwarding: Mutex::new(None),
    };
    let worker = Arc::new(Worker::new(
        Role::ExternalApp,
        launcher.engine.clone(),
        launcher.registry.clone(),
    ));
    // 收尾：插件要退出或启动失败时，先请插件进程收尾（插件的清理得以运行），再结束它
    let winding = {
        let (events, worker) = (events.clone(), worker.clone());
        tokio::spawn(async move {
            events.exiting.notified().await;
            worker.exit().await;
            worker.kill();
        })
    };
    // 进程的注册都挂在带会话过滤的作用域下：只在它自己的会话上生效
    let filter = {
        let owned = owned.clone();
        SessionFilter::new(move |session| owned.admits(session))
    };
    let process = scope.filtered("process", filter);
    let ran = run(
        &worker,
        Launch {
            process: &process,
            config: &launcher.config,
            processes,
            plugins: plugins
                .into_iter()
                .filter(|plugin| plugin.entry.is_some())
                .collect(),
            trust: None,
            generation: 1,
            app: Some(&launch),
        },
    )
    .await;
    if let Err(error) = ran {
        tracing::warn!(app = id, "app process ended: {error:#}");
        let mut failures = rejected;
        failures.push(LoadFailure {
            name: "plugin-runtime".into(),
            code: "load_failed".into(),
            message: format!("{error:#}"),
            service: None,
            replacement: None,
            rows: None,
        });
        events.fail(failures);
    }
    winding.abort();
    // 进程的注册到此撤销：之后不会再有它的回调
    process.dispose();
    // 进程不在了，stdio 与它的输出读到结尾为止
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, relay).await;
    launch.output_done().await;
    let code = events.code.lock().unwrap_or(1);
    let _ = output.send(Ok(Item::Exit { code }));
    drop(cleanup);
}

/// 等插件运行时连上两个端点：把 stdout 上读到的推出去，直到结尾（进程退出、插件关了它）；把 `app.input` 写进 stdin，
/// `app.closeInput` 时整个关掉 stdin 那个端点，插件读到结尾。
async fn relay<I, O>(
    stdin: impl Future<Output = std::io::Result<I>>,
    stdout: impl Future<Output = std::io::Result<O>>,
    mut inputs: mpsc::UnboundedReceiver<Input>,
    output: Output,
) where
    I: AsyncWrite + Unpin,
    O: AsyncRead + Unpin,
{
    let writing = async move {
        let Ok(mut writer) = stdin.await else {
            return;
        };
        while let Some(input) = inputs.recv().await {
            match input {
                Input::Data(data) => {
                    if writer.write_all(&data).await.is_err() {
                        return;
                    }
                }
                // 写完已经交出去的，再丢掉连接：插件那边读到结尾
                Input::Close => {
                    let _ = writer.shutdown().await;
                    return;
                }
            }
        }
    };
    let reading = async move {
        if let Ok(reader) = stdout.await {
            pump(reader, output, |data| Item::Stdout { data }).await;
        }
    };
    // 读完 stdout 才算结束；stdin 先关掉时接着读
    tokio::pin!(reading);
    tokio::select! {
        () = &mut reading => {}
        () = writing => reading.await,
    }
}

#[cfg(unix)]
mod stdio {
    use std::os::unix::fs::DirBuilderExt;
    use std::path::PathBuf;

    use tokio::net::{UnixListener, UnixStream};

    /// 0700 的临时目录里的两个 Unix 套接字（stdin、stdout）：别的用户连不上。目录放在系统的临时目录里，路径短（套接字路径有
    /// 长度上限）。
    pub(crate) struct Endpoints {
        dir: PathBuf,
    }

    pub(crate) struct Listener(UnixListener);

    impl Endpoints {
        pub(crate) fn create() -> std::io::Result<(Endpoints, Listener, Listener)> {
            let dir = std::env::temp_dir().join(format!("ftai-app-{}", super::random_suffix()?));
            std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
            let endpoints = Endpoints { dir };
            let stdin = UnixListener::bind(endpoints.dir.join("stdin.sock"))?;
            let stdout = UnixListener::bind(endpoints.dir.join("stdout.sock"))?;
            Ok((endpoints, Listener(stdin), Listener(stdout)))
        }

        /// stdin、stdout 两个端点的路径。
        pub(crate) fn names(&self) -> (String, String) {
            let name = |file: &str| self.dir.join(file).to_string_lossy().into_owned();
            (name("stdin.sock"), name("stdout.sock"))
        }

        pub(crate) fn remove(self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    impl Listener {
        /// 只收第一个连上来的：插件运行时一启动就连。
        pub(crate) async fn accept(self) -> std::io::Result<UnixStream> {
            Ok(self.0.accept().await?.0)
        }
    }
}

#[cfg(windows)]
mod stdio {
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    /// 两个命名管道（stdin、stdout）：各只开一个实例、拒绝远程客户端；名字带同一个随机后缀。
    pub(crate) struct Endpoints {
        prefix: String,
    }

    pub(crate) struct Listener(NamedPipeServer);

    impl Endpoints {
        pub(crate) fn create() -> std::io::Result<(Endpoints, Listener, Listener)> {
            let endpoints = Endpoints {
                prefix: format!(r"\\.\pipe\ftai-app-{}", super::random_suffix()?),
            };
            let (stdin, stdout) = endpoints.names();
            let open = |name: &str| {
                ServerOptions::new()
                    .first_pipe_instance(true)
                    .reject_remote_clients(true)
                    .create(name)
            };
            Ok((endpoints, Listener(open(&stdin)?), Listener(open(&stdout)?)))
        }

        pub(crate) fn names(&self) -> (String, String) {
            (
                format!("{}-in", self.prefix),
                format!("{}-out", self.prefix),
            )
        }

        pub(crate) fn remove(self) {}
    }

    impl Listener {
        pub(crate) async fn accept(self) -> std::io::Result<NamedPipeServer> {
            self.0.connect().await?;
            Ok(self.0)
        }
    }
}

/// 端点名字里的随机后缀。
fn random_suffix() -> std::io::Result<String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).map_err(|error| std::io::Error::other(error.to_string()))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 扩展点表里的每个点都要归类：按会话的写明会话 id 在哪，其余列进全宿主的。漏了就会对应用进程放开别人的会话。
    #[test]
    fn every_extension_point_is_classified() {
        let config = ftai_ext::ts_config();
        let points = ftai_ext::table(&config);
        assert!(!points.is_empty());
        for point in points {
            let name = point.name;
            assert!(
                session_paths(name).is_some() != GLOBAL_POINTS.contains(&name),
                "classify `{name}` in session_paths or GLOBAL_POINTS"
            );
        }
    }

    #[test]
    fn the_session_is_found_where_each_point_carries_it() {
        let agent = serde_json::json!({ "agent": { "id": "s1" } });
        assert_eq!(
            session_of("agent/pre-step", &agent),
            Some(Some("s1".into()))
        );
        let settled = serde_json::json!({ "exec": { "agent": { "id": "s2" } } });
        assert_eq!(
            session_of("tools/result", &settled),
            Some(Some("s2".into()))
        );
        let event = serde_json::json!({ "sessionId": "s3" });
        assert_eq!(session_of("session/event", &event), Some(Some("s3".into())));
        // 没有 agent 的组装：应用进程不调
        let bare = serde_json::json!({ "agent": null });
        assert_eq!(session_of("system-prompt/assemble", &bare), Some(None));
        assert_eq!(session_of("tools/change", &Value::Null), None);
    }

    #[test]
    fn creating_or_resuming_a_session_claims_it_before_the_call() {
        let owned = Owned::of(&[]);
        let mut given = serde_json::json!([{ "sessionId": "mine" }]);
        owned.claim_from("agents", "create", &mut given);
        let mut generated = serde_json::json!([{}]);
        owned.claim_from("agents", "create", &mut generated);
        let new_id = generated[0]["sessionId"].as_str().unwrap().to_owned();
        let mut resumed = serde_json::json!([{ "resumeSessionId": "old" }]);
        owned.claim_from("agents", "resume", &mut resumed);
        let mut forked = serde_json::json!(["source", null]);
        owned.claim_from("sessions", "fork", &mut forked);
        let child = forked[2].as_str().unwrap().to_owned();
        let mut other = serde_json::json!(["x"]);
        owned.claim_from("sessions", "events", &mut other);
        for id in ["mine", "old", new_id.as_str(), child.as_str()] {
            assert!(owned.admits(id), "{id}");
        }
        assert!(!owned.admits("x"));
        assert!(!owned.admits("source"));
    }

    /// 入口给了预设时，建出、续上、分叉出会话的调用返回要切预设的会话；只校验的 `sessions.prepare` 照样登记、不返回；没给预设时
    /// 都不返回。
    #[test]
    fn calls_that_open_a_session_take_the_entry_preset() {
        let owned = Owned {
            preset: Some("read-only".into()),
            ..Owned::of(&[])
        };
        let claim = |service: &str, method: &str, mut args: Value| {
            owned.claim_from(service, method, &mut args)
        };
        assert_eq!(
            claim(
                "agents",
                "create",
                serde_json::json!([{ "sessionId": "a" }])
            ),
            Some("a".into())
        );
        assert_eq!(
            claim(
                "agents",
                "resume",
                serde_json::json!([{ "resumeSessionId": "b" }])
            ),
            Some("b".into())
        );
        assert!(claim("sessions", "fork", serde_json::json!(["a", null])).is_some());
        assert_eq!(claim("sessions", "prepare", serde_json::json!(["c"])), None);
        assert!(owned.admits("c"));
        assert_eq!(claim("sessions", "events", serde_json::json!(["a"])), None);

        let plain = Owned::of(&[]);
        let mut args = serde_json::json!([{ "sessionId": "d" }]);
        assert_eq!(plain.claim_from("agents", "create", &mut args), None);
        assert!(plain.admits("d"));
    }
}
