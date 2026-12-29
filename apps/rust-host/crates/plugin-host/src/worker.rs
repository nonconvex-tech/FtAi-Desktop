//! 一个插件进程的监管：拉起、激活插件、崩溃后按退避重启、收尾。
//!
//! 一方插件与用户装的插件各在一个进程里（[`Role`]），各有一份监管状态，外部应用的进程（[`crate::apps`]）也是一份：一个进程崩溃只
//! 撤销它自己的注册，放开它自己拿着的 agent，只有它留下的拦截点与消息投影在它重启之前照旧算数，别的进程里的插件照常运行。

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::projection::PluginProcess;
use ftai_agent::registry::{HeldHooks, ToolRegistry};
use ftai_ext::MESSAGE_FEEDS_API;
use ftai_framework::Context;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, oneshot, watch};

use crate::peer::{Handler, Peer};
use crate::runtime::{self, Role, RuntimeProcess, RuntimeProcesses};
use crate::{
    ACTIVATE_TIMEOUT, Activated, Activating, Bridge, BridgeSetup, Config, LoadFailure, PLUGIN_WEB,
    TsPlugin, TsPlugins, apps, data_dir, dev, trust,
};

/// 结束插件进程之前等它收尾的上限（通知 `exit`、撤销各插件）：应用退出时不能被一个不返回的插件拖住，到时硬杀。
/// 插件进程自己的时限要比它短（`EXIT_LISTENERS_MS` 加 `EXIT_DISPOSE_MS`，packages/plugin-runtime/src/runner.ts），留出答复的时间。
const EXIT_TIMEOUT: Duration = Duration::from_secs(3);
const RESTART_BASE: Duration = Duration::from_millis(500);
const RESTART_MAX: Duration = Duration::from_secs(30);
/// 激活阶段收集的输出尾部上限（超过后保留末尾，防止长输出占内存）。
const MAX_ACTIVATION_OUTPUT_BYTES: usize = 4 * 1024;
/// 激活期间连接先断开时，等进程真实退出码的上限。
const EXIT_CODE_TIMEOUT: Duration = Duration::from_secs(2);

/// 插件进程走到哪一步。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    Starting,
    /// 第 `u64` 代的插件全部激活了。
    Active(u64),
    /// 进程退出，等待重启。
    Down,
    /// 没有要它跑的插件，不起进程。
    Idle,
}

pub(crate) struct Worker {
    pub(crate) role: Role,
    state: watch::Sender<State>,
    /// 有没有启用着的、要在这个进程里跑的插件。
    wanted: watch::Sender<bool>,
    /// 起过的最后一代。
    generation: AtomicU64,
    /// 结束当前进程：装卸插件后换新进程，或应用要退出。
    kill: Mutex<Option<oneshot::Sender<()>>>,
    /// 退避期间插件换了一组：不等退避，马上起。
    hurry: Notify,
    /// 当前进程的协议端点；进程不在时为 None。
    peer: Mutex<Option<Arc<Peer>>>,
    /// 这次退出是装卸插件、停用最后一个插件要求的，不按崩溃退避。
    replacing: AtomicBool,
    /// 当前进程里加载失败的插件；其余插件照常激活。
    pub(crate) failures: Arc<Mutex<Vec<LoadFailure>>>,
    /// 当前进程注册着的工具拦截点（注册 id → 它拦的是什么）：进程崩溃时要记得它们（[`ToolRegistry::hold_hooks`]）。
    hooks: Arc<Mutex<HashMap<u64, HeldHooks>>>,
    /// 进程输出最近的行（跨代保留），开发工具查看状态时带上。应用进程的输出交给 `ftai app`，不记。
    recent_log: Arc<Mutex<VecDeque<String>>>,
    engine: Arc<Engine>,
    registry: Arc<ToolRegistry>,
}

impl Worker {
    pub(crate) fn new(role: Role, engine: Arc<Engine>, registry: Arc<ToolRegistry>) -> Worker {
        Worker {
            role,
            state: watch::Sender::new(State::Starting),
            wanted: watch::Sender::new(false),
            generation: AtomicU64::new(0),
            kill: Mutex::default(),
            hurry: Notify::new(),
            peer: Mutex::default(),
            replacing: AtomicBool::new(false),
            failures: Arc::default(),
            hooks: Arc::default(),
            recent_log: Arc::default(),
            engine,
            registry,
        }
    }

    /// 进程输出最近的 `count` 行，从早到晚。
    pub(crate) fn recent_log(&self, count: usize) -> Vec<String> {
        let log = self.recent_log.lock();
        log.iter()
            .skip(log.len().saturating_sub(count))
            .cloned()
            .collect()
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// 有没有插件要它跑变了：没有进程而又要跑时，监管的一方随之起一个。
    pub(crate) fn set_wanted(&self, wanted: bool) {
        self.wanted
            .send_if_modified(|current| std::mem::replace(current, wanted) != wanted);
    }

    /// 等第 `generation` 代（或更新的）激活完毕；没有插件要它跑时不会有新的一代，也算到了。
    pub(crate) async fn activated(&self, generation: u64) {
        let reached = |state: &State| match state {
            State::Active(current) => *current >= generation,
            State::Idle => !*self.wanted.borrow(),
            _ => false,
        };
        let _ = self.state.subscribe().wait_for(reached).await;
    }

    /// 等它第一次有结果：激活了、没起来，或者没有插件要它跑。
    async fn settled(&self) {
        let _ = self
            .state
            .subscribe()
            .wait_for(|state| *state != State::Starting)
            .await;
    }

    /// 请插件进程收尾：它通知插件 `exit`、撤销各插件（`ctx.effect` 的清理得以运行，存储的写链落盘）。最多等 [`EXIT_TIMEOUT`]；
    /// 进程崩了、挂住了或根本不在都到此为止，之后由调用方结束它（应用退出时撤销作用域，换进程时 [`Worker::kill`]）。
    pub(crate) async fn exit(&self) {
        let peer = self.peer.lock().clone();
        let Some(peer) = peer else { return };
        // 收尾时插件自己撤销注册，这一段空档与崩溃一样不能放行：先记住，下一代激活之前都算数
        self.hold_until_next_generation();
        let role = self.role.name();
        match tokio::time::timeout(EXIT_TIMEOUT, peer.request("exit", Value::Null)).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => tracing::warn!(role, "plugin process did not wind down: {error}"),
            Err(_) => tracing::warn!(role, "plugin process did not wind down in time; killing it"),
        }
    }

    /// 测试用：当作这个端点的进程正在跑。
    #[cfg(test)]
    pub(crate) fn attach(&self, peer: Arc<Peer>) {
        *self.peer.lock() = Some(peer);
    }

    /// 结束当前进程。
    pub(crate) fn kill(&self) {
        if let Some(kill) = self.kill.lock().take() {
            let _ = kill.send(());
        }
    }

    /// 换一个进程：Node 不会在同一进程里重新执行已加载过的模块。新的一代激活完毕（或不再需要进程）后兑现。
    pub(crate) async fn replace(&self) -> anyhow::Result<()> {
        let next = self.generation() + 1;
        self.retire().await;
        if *self.state.borrow() == State::Down {
            self.hurry.notify_one();
        }
        tokio::time::timeout(ACTIVATE_TIMEOUT, self.activated(next))
            .await
            .map_err(|_| anyhow::anyhow!("plugin process did not restart"))
    }

    /// 收尾并结束当前进程，不算崩溃；还有插件要跑时监管的一方立即起下一代。
    pub(crate) async fn retire(&self) {
        // 没有进程时不记：否则下一次真的崩溃会被当成换进程
        if self.kill.lock().is_none() {
            return;
        }
        self.exit().await;
        self.replacing.store(true, Ordering::Release);
        self.kill();
    }

    /// 发给插件进程。进程不在时不发：停用状态记在插件清单里，进程起来后照它激活。
    pub(crate) async fn request(&self, method: &str, params: Value) -> anyhow::Result<()> {
        let peer = self.peer.lock().clone();
        let Some(peer) = peer else { return Ok(()) };
        peer.request(method, params)
            .await
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        Ok(())
    }

    /// 启用一个插件时它的进程正在起（之前没有插件要跑，刚叫醒）：等激活有结果。别的情形不用等。
    pub(crate) async fn started(&self) {
        if self.peer.lock().is_some() || *self.state.borrow() == State::Down {
            return;
        }
        let settled = |state: &State| matches!(state, State::Active(_) | State::Down);
        let _ =
            tokio::time::timeout(ACTIVATE_TIMEOUT, self.state.subscribe().wait_for(settled)).await;
    }

    /// 第三方插件才能登记消息投影（ftai_agent::projection），它们的进程在不在定下派生要不要等。
    fn set_projections(&self, process: PluginProcess) {
        if self.role == Role::ThirdParty {
            self.engine.message_projections().set_process(process);
        }
    }

    /// 这一代的注册要没了，下一代激活之前：消息投影的登记没了不等于插件卸载了，不能让记录被当成没有投影；工具拦截点继续算数，
    /// 调用与结果不能趁机绕过它们。应用进程没有下一代，不留。
    fn hold_until_next_generation(&self) {
        if self.role == Role::ExternalApp {
            return;
        }
        self.set_projections(PluginProcess::Starting);
        let held = std::mem::take(&mut *self.hooks.lock());
        let held = held
            .into_values()
            .fold(HeldHooks::default(), |held, hook| HeldHooks {
                dispatch: held.dispatch || hook.dispatch,
                results: held.results || hook.results,
            });
        self.registry.hold_hooks(self.role.name(), held);
    }

    /// 上一代留下的到此为止：新的一代激活了，以它注册的为准；或者不再有插件要跑。
    fn release_held(&self) {
        if self.role == Role::ExternalApp {
            return;
        }
        self.registry.release_hooks(self.role.name());
        self.set_projections(PluginProcess::Ready);
    }

    /// 没有插件要跑时停在这里。
    async fn until_wanted(&self) {
        let mut wanted = self.wanted.subscribe();
        if *wanted.borrow_and_update() {
            return;
        }
        self.release_held();
        self.state.send_replace(State::Idle);
        let _ = wanted.wait_for(|wanted| *wanted).await;
        self.set_projections(PluginProcess::Starting);
    }
}

/// 监管一方或第三方插件的进程，直到宿主退出。
pub(crate) async fn supervise(
    ctx: Context,
    config: Config,
    processes: Arc<RuntimeProcesses>,
    service: Arc<TsPlugins>,
    worker: Arc<Worker>,
) {
    let role = worker.role.name();
    let mut delay = RESTART_BASE;
    let mut last_reported_signature: Option<String> = None;
    loop {
        worker.until_wanted().await;
        // 第三方插件排在一方插件之后：同一个扩展点上先注册的一方监听者在前，与只有一个进程时一样
        if worker.role == Role::ThirdParty {
            service.first.settled().await;
        }
        worker.state.send_replace(State::Starting);
        let generation = worker.generation.fetch_add(1, Ordering::AcqRel) + 1;
        let process = ctx.child(&format!("{role}#{generation}"));
        let started = std::time::Instant::now();
        let mut windows_shutdown_exit = false;
        let launch = Launch {
            process: &process,
            config: &config,
            processes: &processes,
            plugins: service.hosted_by(worker.role),
            trust: service.trust.clone(),
            generation,
            app: None,
        };
        match run(&worker, launch).await {
            Ok(()) => {
                last_reported_signature = None;
            }
            Err(error) => {
                let activation = error.downcast_ref::<ActivationFailure>();
                if activation.is_some_and(|failure| failure.is_windows_shutdown) {
                    windows_shutdown_exit = true;
                    tracing::warn!(
                        role,
                        generation,
                        "plugin process exited during windows session shutdown: {error:#}"
                    );
                } else {
                    // 装卸要求的换进程不算这一代失败
                    if worker.role == Role::ThirdParty && !worker.replacing.load(Ordering::Acquire)
                    {
                        service.quarantine_dev(&error);
                    }
                    let signature = activation
                        .map(|failure| failure.signature.clone())
                        .unwrap_or_else(|| format!("{error:#}"));
                    if last_reported_signature.as_deref() != Some(signature.as_str()) {
                        last_reported_signature = Some(signature);
                        tracing::error!(role, generation, "plugin process failed: {error:#}");
                    } else {
                        tracing::warn!(
                            role,
                            generation,
                            "plugin process retry still failing: {error:#}"
                        );
                    }
                }
            }
        }
        // 先记住再撤销：撤销之后就不知道它注册过什么了
        worker.hold_until_next_generation();
        // 进程的全部注册随之撤销：工具、监听、提示词段与收起工具
        process.dispose();
        // 插件的 HTTP 随进程没了：重启期间转发答 503，新进程报了 `web.listening` 才恢复
        if worker.role == Role::ThirdParty
            && let Some(web) = ctx.get(PLUGIN_WEB)
        {
            web.set(None);
        }
        *worker.peer.lock() = None;
        *worker.kill.lock() = None;
        worker.state.send_replace(State::Down);
        // 装卸插件要求的换进程立即拉起；崩溃按退避，稳定运行一分钟后退避归零
        if worker.replacing.swap(false, Ordering::AcqRel) {
            last_reported_signature = None;
            continue;
        }
        if started.elapsed() > Duration::from_secs(60) {
            delay = RESTART_BASE;
            last_reported_signature = None;
        }
        if windows_shutdown_exit {
            delay = delay.max(Duration::from_secs(5));
        }
        // 退避期间派生遇到这个进程的记录直接失败，不等到重启；重启时回到「正在起」，照常等它激活
        worker.set_projections(PluginProcess::BackingOff);
        let mut wanted = worker.wanted.subscribe();
        tokio::select! {
            () = tokio::time::sleep(delay) => delay = (delay * 2).min(RESTART_MAX),
            // 换了一组插件，或者崩溃的都停用了：之前的失败不算数了
            () = worker.hurry.notified() => delay = RESTART_BASE,
            _ = wanted.wait_for(|wanted| !*wanted) => delay = RESTART_BASE,
        }
        worker.set_projections(PluginProcess::Starting);
    }
}

/// 起一个插件进程要的。
pub(crate) struct Launch<'a> {
    /// 这个进程的全部注册挂在它上面。
    pub(crate) process: &'a Context,
    pub(crate) config: &'a Config,
    pub(crate) processes: &'a Arc<RuntimeProcesses>,
    /// 交给它的插件（含停用的）：它只能以这些名字调用宿主。
    pub(crate) plugins: Vec<TsPlugin>,
    pub(crate) trust: Option<Arc<trust::Trust>>,
    pub(crate) generation: u64,
    /// 给出时是应用进程（[`apps`]）：参数与 stdio 交给插件，启动结果与退出请求报给它。
    pub(crate) app: Option<&'a apps::AppLaunch>,
}

/// 拉起一个插件进程并激活插件，等它退出。退出后放开它拿着的 agent 与会话，它的注册由调用方撤销（要先记住拦截点）。
pub(crate) async fn run(worker: &Worker, launch: Launch<'_>) -> anyhow::Result<()> {
    let Launch {
        process,
        config,
        processes,
        plugins,
        trust,
        generation,
        app,
    } = launch;
    let (kill, mut killed) = oneshot::channel();
    *worker.kill.lock() = Some(kill);
    // 应用进程用调用方的环境（同 dsh 进程继承调用方的）
    let mut env = app
        .and_then(|app| app.env.clone())
        .unwrap_or_else(runtime::host_environment);
    runtime::system_certificates(&mut env);
    let mut child = processes
        .start(worker.role, Vec::new(), app.map(|app| app.cwd.clone()), env)
        .await?;
    let _holding = Holding {
        engine: worker.engine.clone(),
        process: child.id,
    };
    // 激活阶段另留输出的末尾，用于失败诊断。应用进程的输出交给拉起它的 `ftai app`
    let tail = Arc::new(Mutex::new(Some(String::new())));
    let output = child.take_output();
    match app {
        Some(app) => app.forward_output(output),
        None => log_output(output, worker.recent_log.clone(), tail.clone()),
    }

    let link = tokio::select! {
        biased;
        _ = &mut killed => anyhow::bail!("plugin process was stopped before it connected"),
        link = child.connected() => link,
    };
    let Some(link) = link else {
        return Err(exit_failure(&child, &tail).await.into());
    };
    // 插件的 `ctx.webServer.port` 是对外的端口，只有一个，归用户装的插件（没有一方插件用它）
    let web = process
        .get(PLUGIN_WEB)
        .filter(|_| worker.role == Role::ThirdParty);
    let _ = link.outgoing.send(runtime::welcome(json!({
        "role": worker.role,
        "cli": config.cli,
        "webPort": web.map(|web| web.port()),
        "app": app.map(|app| json!({
            "args": app.args,
            "stdin": app.stdin,
            "stdout": app.stdout,
        })),
    })));

    let services = ftai_ext::services(&ftai_ext::ts_config());
    let bridge = Arc::new(Bridge::new(BridgeSetup {
        process: process.clone(),
        id: child.id,
        role: worker.role,
        plugins: &plugins,
        services: &services,
        hooks: worker.hooks.clone(),
        failures: worker.failures.clone(),
        app: app.map(|app| app.entry.clone()),
        owned: app.map(|app| app.owned.clone()),
        trust,
        presets: worker.engine.presets().clone(),
    }));
    let handling = bridge.clone();
    let handler: Handler = Arc::new(move |method, params| handling.handle(method, params));
    let (peer, reader) = Peer::start(link, handler);
    let _ = bridge.peer.set(peer.clone());
    *worker.peer.lock() = Some(peer.clone());

    // 服务的提供方出现、撤销时通知插件进程。在激活之前登记：已经在的服务先于 `activate` 通知到，
    // 插件激活时它依赖的服务已经就绪
    for meta in &services {
        // 外部应用不能登记消息来源：不告诉它有这个服务，依赖它的插件照旧等着
        if app.is_some() && meta.key == MESSAGE_FEEDS_API.name() {
            continue;
        }
        let (peer, name) = (peer.clone(), meta.name);
        process.inject(&[meta.key], move |scope| {
            peer.notify(
                "service.state",
                json!({ "service": name, "available": true }),
            );
            let peer = peer.clone();
            scope.effect(move || {
                peer.notify(
                    "service.state",
                    json!({ "service": name, "available": false }),
                )
            });
        });
    }

    let plugin_data = data_dir::plugin_data_root(worker.engine.data_home());
    let plugin_cache = data_dir::plugin_cache_root(worker.engine.data_home());
    let activating: Vec<Activating> = plugins
        .iter()
        .map(|plugin| Activating {
            plugin,
            data_dir: data_dir::plugin_data_dir(&plugin_data, &plugin.name),
            cache_dir: data_dir::plugin_data_dir(&plugin_cache, &plugin.name),
        })
        .collect();
    // 上一代的失败到此为止；这一代的由激活的答复与 `plugin.loaded` 记下
    worker.failures.lock().clear();
    let activation = tokio::time::timeout(
        ACTIVATE_TIMEOUT,
        peer.request("activate", json!({ "plugins": activating })),
    );
    tokio::select! {
        biased;
        _ = &mut killed => {
            child.kill().await;
            anyhow::bail!("plugin process was stopped during activation");
        }
        () = bridge.violated.notified() => anyhow::bail!(IMPERSONATION),
        activated = activation => {
            let reply = match activated {
                Ok(Ok(reply)) => reply,
                // 连接往往比退出先到：等到真实的退出码与输出的末尾
                Ok(Err(error)) if error.code == "disconnected" => {
                    return Err(exit_failure(&child, &tail).await.into());
                }
                Ok(Err(error)) => return Err(anyhow::anyhow!("{error}")),
                Err(_) => return Err(anyhow::anyhow!("plugin activation timed out")),
            };
            *tail.lock() = None;
            // 个别插件加载失败不影响其余插件：记下来给插件页，进程照常算作激活
            let failed = serde_json::from_value::<Activated>(reply)
                .map(|reply| reply.failed)
                .unwrap_or_default();
            for failure in &failed {
                tracing::warn!(plugin = failure.name, code = failure.code, "ts plugin failed to load: {}", failure.message);
            }
            // 合并而不是覆盖：激活期间改配置触发的重新加载可能已经报过失败（`plugin.loaded`）
            let mut failures = worker.failures.lock();
            for failure in failed {
                failures.retain(|existing| existing.name != failure.name);
                failures.push(failure);
            }
        }
    }
    // 算不算启动成功由这里定：插件进程不知道它之外的失败。应用进程的要全部加载起来（同 0.12），核心插件可能还在启动，等它们有结果；
    // 用户的应用里一个插件失败不影响别的插件
    let ready = match app {
        None => true,
        Some(app) => {
            let failures = worker.failures.lock().clone();
            app.activated(&failures).await
        }
    };
    if ready {
        peer.notify("app.ready", Value::Null);
    }
    worker.release_held();
    worker.state.send_replace(State::Active(generation));

    tokio::select! {
        biased;
        _ = killed => child.kill().await,
        () = bridge.violated.notified() => anyhow::bail!(IMPERSONATION),
        code = child.exited() => tracing::warn!(
            role = worker.role.name(),
            generation,
            "plugin process exited: {}",
            format_exit_code(code)
        ),
    }
    let _ = tokio::time::timeout(EXIT_CODE_TIMEOUT, reader).await;
    Ok(())
}

/// 进程以不归它的插件名调用了宿主（[`Bridge::owns`]）：连接断开、进程结束。
const IMPERSONATION: &str = "the plugin process used the name of a plugin it does not host";

/// 进程不在了（或这次运行被取消）时放开它拿着的 agent：回到普通的空闲卸下，在跑的轮次不停（工具调用自然失败）。
struct Holding {
    engine: Arc<Engine>,
    process: u64,
}

impl Drop for Holding {
    fn drop(&mut self) {
        self.engine.release_plugin_process(self.process);
    }
}

/// 进程的日志与未捕获异常走它的输出：逐行转到宿主日志，留下最近的若干行；`tail` 还在时也收进去。
fn log_output(
    mut output: mpsc::UnboundedReceiver<Vec<u8>>,
    recent: Arc<Mutex<VecDeque<String>>>,
    tail: Arc<Mutex<Option<String>>>,
) {
    tokio::spawn(async move {
        let mut pending = Vec::new();
        let write = |line: &[u8]| {
            let line = String::from_utf8_lossy(line);
            let line = line.trim_end();
            if line.is_empty() {
                return;
            }
            tracing::warn!(target: "stderr", "{line}");
            dev::push_log(&recent, line);
            if let Some(tail) = &mut *tail.lock() {
                append_tail(tail, line);
            }
        };
        while let Some(chunk) = output.recv().await {
            pending.extend(chunk);
            while let Some(end) = pending.iter().position(|byte| *byte == b'\n') {
                write(&pending[..end]);
                pending.drain(..=end);
            }
        }
        write(&pending);
    });
}

fn append_tail(buffer: &mut String, line: &str) {
    if !buffer.is_empty() {
        buffer.push('\n');
    }
    buffer.push_str(line);
    if buffer.len() > MAX_ACTIVATION_OUTPUT_BYTES {
        let mut cut = buffer.len() - MAX_ACTIVATION_OUTPUT_BYTES;
        while cut < buffer.len() && !buffer.is_char_boundary(cut) {
            cut += 1;
        }
        buffer.drain(..cut);
    }
}

/// Windows 注销/关机终止码（0x40010004 = DBG_TERMINATE_PROCESS）。
const WINDOWS_EXIT_LOGOFF: u32 = 0x4001_0004;
/// Windows 会话关闭期间子进程 DLL 初始化失败（0xC0000142 = STATUS_DLL_INIT_FAILED）。
const WINDOWS_EXIT_DLL_INIT_FAILED: u32 = 0xC000_0142;

fn is_windows_shutdown_code(code: i32) -> bool {
    matches!(
        code as u32,
        WINDOWS_EXIT_LOGOFF | WINDOWS_EXIT_DLL_INIT_FAILED
    )
}

fn format_exit_code(code: i32) -> String {
    let raw = code as u32;
    if raw >= 0x10000 {
        format!("code 0x{raw:08X} ({raw})")
    } else {
        format!("code {code}")
    }
}

/// 激活完之前进程就没了。
#[derive(Debug)]
struct ActivationFailure {
    message: String,
    signature: String,
    is_windows_shutdown: bool,
}

impl std::fmt::Display for ActivationFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ActivationFailure {}

/// 等到退出码与输出的末尾；等不到（还活着、没连上来）时强行结束它。
async fn exit_failure(child: &RuntimeProcess, tail: &Mutex<Option<String>>) -> ActivationFailure {
    let code = tokio::time::timeout(EXIT_CODE_TIMEOUT, child.exited())
        .await
        .ok();
    if code.is_none() {
        child.kill().await;
    }
    // 退出的消息在它的输出之后到，日志任务随后就读完
    tokio::time::sleep(Duration::from_millis(30)).await;
    let tail = tail.lock().take().unwrap_or_default();
    let what = match code {
        Some(code) => format!(
            "plugin process exited during activation ({})",
            format_exit_code(code)
        ),
        None => "plugin process did not connect or closed its connection during activation".into(),
    };
    ActivationFailure {
        message: match tail.trim() {
            "" => what,
            tail => format!("{what}: {tail}"),
        },
        signature: code.map_or_else(|| "disconnected".to_owned(), |code| format!("exit:{code}")),
        is_windows_shutdown: code.is_some_and(is_windows_shutdown_code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_shutdown_codes_and_exit_formatting() {
        assert!(is_windows_shutdown_code(0xC000_0142u32 as i32));
        assert!(is_windows_shutdown_code(0x4001_0004u32 as i32));
        assert!(!is_windows_shutdown_code(0xC000_0005u32 as i32));
        assert!(!is_windows_shutdown_code(1));
        assert_eq!(
            format_exit_code(0xC000_0142u32 as i32),
            "code 0xC0000142 (3221225794)"
        );
        assert_eq!(format_exit_code(1), "code 1");
    }

    #[test]
    fn the_output_tail_keeps_the_newest_utf8_bytes() {
        let mut buffer = String::new();
        for i in 0..300 {
            append_tail(&mut buffer, &format!("错误行-{i:03}-abcdef"));
        }
        assert!(buffer.len() <= MAX_ACTIVATION_OUTPUT_BYTES);
        assert!(buffer.ends_with("错误行-299-abcdef"));
    }
}
