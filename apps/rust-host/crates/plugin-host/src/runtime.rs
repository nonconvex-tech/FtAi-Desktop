//! 插件运行时进程的起停与接入。进程由桌面端主进程起（Electron 的 `utilityProcess`，
//! apps/electron/main/host/runtime-processes.ts），起来之后直连宿主：
//!
//! 1. 宿主发一张票据，请主进程起进程（[`RuntimeSpawner::start`]）；主进程经进程间消息把端口与票据交给它，命令行与环境变量里都没有。
//! 2. 进程连宿主协议端口上的 `/runtime`，第一帧是 `hello { ticket }`。宿主按票据认出这是哪个进程、什么角色，进程自己报的不算；
//!    答 `welcome`，之后是插件协议（[`crate::peer`]）。票据用过即废，过了 [`CONNECT_TIMEOUT`] 也不再有效。
//! 3. 进程的输出与退出由主进程转来（[`RuntimeProcesses::output`]、[`RuntimeProcesses::exited`]）。
//!
//! 安装插件的 pnpm 也由主进程起，角色是 [`Role::PackageManager`]：它跑完就退出，不连宿主，没有票据。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_framework::ServiceKey;
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::{FutureExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

/// 进程起来到连上宿主的上限，也是票据的有效期。冷启动时系统可能要先检查可执行文件，不能太短。
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// 连上之后多久内要出示票据。
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// 等主进程把进程起起来；主进程忙着时会慢，但不能一直等：监管要能退避重试，安装要能报错。
const START_TIMEOUT: Duration = Duration::from_secs(60);
/// 请主进程结束一个进程之后等它退出的上限。
const KILL_TIMEOUT: Duration = Duration::from_secs(5);

/// 运行时进程的角色，由宿主在起它时定下。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Role {
    /// 随应用分发的一方插件：能用内部服务。
    FirstParty,
    /// 用户装的插件。
    ThirdParty,
    /// `ftai app` 起的外部应用：只作用于它自己的会话。
    ExternalApp,
    /// 安装插件用的 pnpm。
    PackageManager,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Role::FirstParty => "first-party",
            Role::ThirdParty => "third-party",
            Role::ExternalApp => "external-app",
            Role::PackageManager => "package-manager",
        }
    }
}

/// 请主进程起的一个进程。
#[derive(Debug, Serialize)]
pub struct Spawn {
    pub id: u64,
    pub role: Role,
    /// 连宿主用的端口与票据；不连宿主的没有。
    pub link: Option<LinkTicket>,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// 进程的全部环境变量。
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
pub struct LinkTicket {
    pub port: u16,
    pub ticket: String,
}

/// 起停进程的一方：桌面端主进程（`crates/host` 经父子通道转交）。
pub trait RuntimeSpawner: Send + Sync {
    /// 起进程，返回它的 pid。
    fn start(&self, spawn: Spawn) -> BoxFuture<'static, anyhow::Result<u32>>;
    /// 立即强行结束。已经退出的不用管。
    fn stop(&self, id: u64);
}

/// 一条连接：对端发来的每一帧，与发给它的去处。两头都丢掉时连接关闭。
pub struct Link {
    pub incoming: BoxStream<'static, String>,
    pub outgoing: mpsc::UnboundedSender<String>,
}

/// 发出去还没用的票据。
struct Pending {
    process: u64,
    expires: Instant,
    accept: oneshot::Sender<Link>,
}

struct Running {
    output: mpsc::UnboundedSender<Vec<u8>>,
    exited: oneshot::Sender<i32>,
}

pub const RUNTIME_PROCESSES: ServiceKey<RuntimeProcesses> = ServiceKey::new("runtimeProcesses");

pub struct RuntimeProcesses {
    port: u16,
    spawner: Arc<dyn RuntimeSpawner>,
    /// 编号从 1 起：`ftai_ext::Caller::process` 里 0 是宿主自己。
    next: AtomicU64,
    tickets: Mutex<HashMap<String, Pending>>,
    running: Mutex<HashMap<u64, Running>>,
}

#[derive(Deserialize)]
struct Hello {
    method: String,
    params: HelloParams,
}

#[derive(Deserialize)]
struct HelloParams {
    ticket: String,
}

impl RuntimeProcesses {
    /// `port` 是宿主协议的端口。
    pub fn new(port: u16, spawner: Arc<dyn RuntimeSpawner>) -> RuntimeProcesses {
        RuntimeProcesses {
            port,
            spawner,
            next: AtomicU64::new(1),
            tickets: Mutex::default(),
            running: Mutex::default(),
        }
    }

    /// 起一个进程。返回值丢掉时强行结束它。
    pub(crate) async fn start(
        self: &Arc<Self>,
        role: Role,
        args: Vec<String>,
        cwd: Option<PathBuf>,
        env: BTreeMap<String, String>,
    ) -> anyhow::Result<RuntimeProcess> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (output, received) = mpsc::unbounded_channel();
        let (exited, exit) = oneshot::channel();
        // 先登记再请主进程起：它的输出与退出可能先于应答到
        self.running.lock().insert(id, Running { output, exited });
        let (link, accepted) = match role {
            Role::PackageManager => (None, None),
            _ => {
                let ticket = random_ticket()?;
                let (accept, accepted) = oneshot::channel();
                let pending = Pending {
                    process: id,
                    expires: Instant::now() + CONNECT_TIMEOUT,
                    accept,
                };
                self.tickets.lock().insert(ticket.clone(), pending);
                let port = self.port;
                (Some(LinkTicket { port, ticket }), Some(accepted))
            }
        };
        let mut process = RuntimeProcess {
            id,
            pid: 0,
            owner: self.clone(),
            output: Some(received),
            exit: exit.map(|code| code.unwrap_or(-1)).boxed().shared(),
            link: accepted,
        };
        let spawn = Spawn {
            id,
            role,
            link,
            args,
            cwd,
            env,
        };
        process.pid = tokio::time::timeout(START_TIMEOUT, self.spawner.start(spawn))
            .await
            .map_err(|_| anyhow::anyhow!("the desktop app did not start the plugin process"))??;
        ftai_process_guard::adopt(process.pid);
        Ok(process)
    }

    /// 进程写到标准输出、标准错误的一段字节，base64。
    pub fn output(&self, id: u64, data: &str) {
        if let Some(running) = self.running.lock().get(&id)
            && let Ok(bytes) = STANDARD.decode(data)
        {
            let _ = running.output.send(bytes);
        }
    }

    /// 进程退出了，它的输出已经转完。
    pub fn exited(&self, id: u64, code: i32) {
        self.revoke(id);
        if let Some(running) = self.running.lock().remove(&id) {
            let _ = running.exited.send(code);
        }
    }

    /// `/runtime` 上来了一条连接：第一帧的票据对得上时交给起它的一方，否则丢掉连接。
    pub async fn connect(&self, mut link: Link) {
        let first = tokio::time::timeout(HELLO_TIMEOUT, link.incoming.next()).await;
        let hello = match first {
            Ok(Some(frame)) => serde_json::from_str::<Hello>(&frame).ok(),
            _ => None,
        };
        let accept = hello
            .filter(|hello| hello.method == "hello")
            .and_then(|hello| self.redeem(&hello.params.ticket));
        match accept {
            Some(accept) => {
                let _ = accept.send(link);
            }
            // 本机的任何程序都连得到这个端口：只记日志，不当成本应用的故障
            None => tracing::warn!("refused a plugin runtime connection without a valid ticket"),
        }
    }

    /// 兑票据：对得上就作废它。
    fn redeem(&self, ticket: &str) -> Option<oneshot::Sender<Link>> {
        let pending = self.tickets.lock().remove(ticket)?;
        (pending.expires >= Instant::now()).then_some(pending.accept)
    }

    fn revoke(&self, id: u64) {
        self.tickets
            .lock()
            .retain(|_, pending| pending.process != id);
    }
}

/// 起着的一个进程；丢掉时强行结束。
pub(crate) struct RuntimeProcess {
    pub(crate) id: u64,
    pub(crate) pid: u32,
    owner: Arc<RuntimeProcesses>,
    output: Option<mpsc::UnboundedReceiver<Vec<u8>>>,
    exit: futures::future::Shared<BoxFuture<'static, i32>>,
    link: Option<oneshot::Receiver<Link>>,
}

impl RuntimeProcess {
    /// 标准输出与标准错误，按写出的先后；进程退出后读到结尾。只能取一次。
    pub(crate) fn take_output(&mut self) -> mpsc::UnboundedReceiver<Vec<u8>> {
        self.output.take().expect("the output is taken once")
    }

    /// 等它连上来。没在时限内连上、或先退出了时为 None。
    pub(crate) async fn connected(&mut self) -> Option<Link> {
        let link = self.link.take()?;
        tokio::time::timeout(CONNECT_TIMEOUT, link).await.ok()?.ok()
    }

    /// 它的退出码；主进程不在了时是 -1。
    pub(crate) fn exited(&self) -> impl Future<Output = i32> + Send + 'static + use<> {
        self.exit.clone()
    }

    /// 强行结束，等它退出。
    pub(crate) async fn kill(&self) {
        self.owner.spawner.stop(self.id);
        let _ = tokio::time::timeout(KILL_TIMEOUT, self.exited()).await;
    }
}

impl Drop for RuntimeProcess {
    fn drop(&mut self) {
        self.owner.revoke(self.id);
        // 已经退出的在 `exited` 里除了名
        if self.owner.running.lock().remove(&self.id).is_some() {
            self.owner.spawner.stop(self.id);
        }
    }
}

/// 发给插件进程的一帧最多多大。Node 自带的 WebSocket 收到超过 128 MiB 的消息会直接断开，而插件协议的一条消息可以带整个会话的事件。
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

/// 把一条消息拆成可以发给插件进程的几帧：后面还有的以 `+` 开头，对端接起来（packages/plugin-runtime/src/host-link.ts）。消息都是
/// JSON 对象，不会自己以 `+` 开头。
pub fn split_frame(message: String) -> Vec<String> {
    split_at_most(message, MAX_FRAME_BYTES)
}

fn split_at_most(message: String, limit: usize) -> Vec<String> {
    if message.len() <= limit {
        return vec![message];
    }
    let mut frames = Vec::new();
    let mut rest = message.as_str();
    while rest.len() > limit {
        let end = rest.floor_char_boundary(limit);
        frames.push(format!("+{}", &rest[..end]));
        rest = &rest[end..];
    }
    frames.push(rest.to_owned());
    frames
}

/// 32 字节随机数的十六进制。
fn random_ticket() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| anyhow::anyhow!("random ticket: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 宿主自己的环境变量，交给它起的进程；不是 UTF-8 的不带。
pub(crate) fn host_environment() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

/// 用随应用分发的 pnpm 跑一条命令（[`ftai_plugin_packages::RunPnpm`]）。
pub(crate) fn pnpm(processes: Option<Arc<RuntimeProcesses>>) -> ftai_plugin_packages::RunPnpm {
    Arc::new(move |cwd, args| {
        let processes = processes.clone();
        async move {
            let processes = processes.ok_or_else(|| {
                anyhow::anyhow!("plugins can only be installed in the desktop app")
            })?;
            let mut env = host_environment();
            system_certificates(&mut env);
            let mut process = processes
                .start(Role::PackageManager, args, Some(cwd), env)
                .await?;
            let mut chunks = process.take_output();
            let mut output = Vec::new();
            while let Some(chunk) = chunks.recv().await {
                output.extend(chunk);
            }
            Ok(ftai_plugin_packages::PnpmExit {
                code: process.exited().await,
                output: String::from_utf8_lossy(&output).into_owned(),
            })
        }
        .boxed()
    })
}

/// 与宿主一样认系统信任库里的证书（crates/tls）：Node 默认只认自带的。
pub(crate) fn system_certificates(env: &mut BTreeMap<String, String>) {
    env.insert("NODE_USE_SYSTEM_CA".to_owned(), "1".to_owned());
}

/// 第一条发给插件运行时的消息。
pub(crate) fn welcome(params: Value) -> String {
    serde_json::json!({ "method": "welcome", "params": params }).to_string()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 记下要起的进程，由测试扮演主进程。
    #[derive(Default)]
    struct Desktop {
        started: Mutex<Vec<Spawn>>,
        stopped: Mutex<Vec<u64>>,
    }

    impl RuntimeSpawner for Desktop {
        fn start(&self, spawn: Spawn) -> BoxFuture<'static, anyhow::Result<u32>> {
            self.started.lock().push(spawn);
            async { Ok(u32::MAX) }.boxed()
        }

        fn stop(&self, id: u64) {
            self.stopped.lock().push(id);
        }
    }

    fn processes() -> (Arc<RuntimeProcesses>, Arc<Desktop>) {
        let desktop = Arc::new(Desktop::default());
        (Arc::new(RuntimeProcesses::new(1, desktop.clone())), desktop)
    }

    async fn start(processes: &Arc<RuntimeProcesses>, role: Role) -> RuntimeProcess {
        processes
            .start(role, Vec::new(), None, BTreeMap::new())
            .await
            .unwrap()
    }

    /// 以这张票据连上来；返回对端收得到的帧（连接被丢掉时读到结尾）。
    async fn connect(
        processes: &RuntimeProcesses,
        ticket: &str,
    ) -> mpsc::UnboundedReceiver<String> {
        let hello = json!({ "method": "hello", "params": { "ticket": ticket } }).to_string();
        let (outgoing, sent) = mpsc::unbounded_channel();
        processes
            .connect(Link {
                incoming: futures::stream::iter([hello]).boxed(),
                outgoing,
            })
            .await;
        sent
    }

    fn ticket_of(desktop: &Desktop, index: usize) -> String {
        let started = desktop.started.lock();
        started[index].link.as_ref().unwrap().ticket.clone()
    }

    #[test]
    fn long_messages_are_split_on_character_boundaries() {
        assert_eq!(split_at_most("{}".into(), 4), ["{}"]);
        let frames = split_at_most("{\"甲\":\"乙丙\"}".into(), 4);
        assert!(frames.iter().all(|frame| frame.len() <= 5));
        let (last, others) = frames.split_last().unwrap();
        let joined: String = others
            .iter()
            .map(|frame| frame.strip_prefix('+').unwrap())
            .chain([last.as_str()])
            .collect();
        assert_eq!(joined, "{\"甲\":\"乙丙\"}");
    }

    #[tokio::test]
    async fn a_ticket_admits_its_own_process_once() {
        let (processes, desktop) = processes();
        let mut first = start(&processes, Role::FirstParty).await;
        let mut third = start(&processes, Role::ThirdParty).await;
        let ticket = ticket_of(&desktop, 1);
        let mut sent = connect(&processes, &ticket).await;
        third
            .connected()
            .await
            .unwrap()
            .outgoing
            .send("hi".into())
            .unwrap();
        assert_eq!(sent.recv().await.as_deref(), Some("hi"));
        // 用过的票据再来一次、不认识的票据：连接直接丢掉，另一个进程也没有因此连上
        assert_eq!(connect(&processes, &ticket).await.recv().await, None);
        assert_eq!(connect(&processes, "forged").await.recv().await, None);
        assert!(first.link.as_mut().unwrap().try_recv().is_err());
    }

    #[tokio::test]
    async fn tickets_expire_and_die_with_their_process() {
        let (processes, desktop) = processes();
        let expired = start(&processes, Role::ThirdParty).await;
        for pending in processes.tickets.lock().values_mut() {
            pending.expires = Instant::now() - Duration::from_millis(1);
        }
        assert_eq!(
            connect(&processes, &ticket_of(&desktop, 0))
                .await
                .recv()
                .await,
            None
        );
        drop(expired);
        let gone = start(&processes, Role::ThirdParty).await;
        drop(gone);
        assert!(processes.tickets.lock().is_empty());
        assert_eq!(*desktop.stopped.lock(), [1, 2]);
    }

    /// pnpm 不连宿主：没有票据；输出与退出码由主进程转来，退出了的不再去结束它。
    #[tokio::test]
    async fn a_package_manager_run_collects_output_and_exit_code() {
        let (processes, desktop) = processes();
        let run = pnpm(Some(processes.clone()));
        let running = tokio::spawn(run("/plugins".into(), vec!["add".into()]));
        while desktop.started.lock().is_empty() {
            tokio::task::yield_now().await;
        }
        assert!(desktop.started.lock()[0].link.is_none());
        processes.output(1, &STANDARD.encode("one "));
        processes.output(1, &STANDARD.encode("two"));
        processes.exited(1, 3);
        let exit = running.await.unwrap().unwrap();
        assert_eq!((exit.code, exit.output.as_str()), (3, "one two"));
        assert!(desktop.stopped.lock().is_empty());
    }
}
