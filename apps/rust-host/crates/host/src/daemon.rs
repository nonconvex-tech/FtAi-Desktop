//! 一个数据目录一个宿主。桌面端主进程直接起它（`--managed`），跟着应用退出；没有桌面端时它是命令行 `ftai` 起的后台服务，有就连、没有
//! 就拉起。两种都在这里认领数据目录，下面讲拉起与替换的部分只说后台服务。宿主数据目录下的 `daemon/` 里有三个文件：
//!
//! - `host.lock`：在跑的宿主一直持有它的独占锁（Unix 的 flock、Windows 的 LockFileEx），进程结束（包括被强杀）时系统自动释放。
//!   拿到锁的才是这个数据目录的宿主，同一个数据目录不会有两个宿主。
//! - `host.json`：登记（[`Registry`]）：pid、宿主协议的端口与令牌、版本，以及起它的可执行文件（路径与文件身份，
//!   [`Executable`]）。宿主就绪后写下（只给当前用户读写），开始退出时删掉；新拿到锁的宿主先删掉上一个留下的。所以锁被人持有时，
//!   登记要么不在（持锁的宿主还在启动或正在退出），要么就是它的。
//! - `exiting.json`：撤掉登记的同时写下的退出记录（[`Leaving`]）。登记撤掉之后，等锁的一方靠它知道占着的是谁：退出途中卡住的宿主
//!   满 [`WAIT`] 还不放锁时才能强行结束它，否则重开多少次都接管不了。
//!
//! 一条规则贯穿始终：**有效的宿主不会被隐式替换。** 宿主有效，是说起它的那个可执行文件在磁盘上还是同一个文件；文件被换掉或
//! 删掉（原地升级、重新编译、应用被替换或删除），它就过期了，自己会退出（[`replaced`]），谁来拉起也可以催它退出。两个有效的
//! 宿主谁也无权让对方退出，所以同一个数据目录上的两份安装不会互相替换：以前只要「构建」不同就请对方退出，两边各有一个会
//! 重新拉起的进程（如 `ftai serve`）时就来回抢个没完。启动环境里的 `FTAI_*` 也不再算进身份：宿主用什么设置启动由起它的
//! 一方定，后来的客户端只是连上。
//!
//! 客户端不读这两个文件，一律拉起宿主可执行文件、读它 stdout 上的第一条消息。可执行文件起一个脱离客户端的 `--serve` 进程
//! （main.rs 的 `launch`），由它认领数据目录（[`claim`]）：
//! - 拿到锁：自己就是宿主，照常启动；
//! - 锁在别人手里，登记在、健康检查通过，起它的就是本可执行文件：把在跑的宿主的地址作为 `ready` 交给客户端，自己退出；
//! - 在跑的宿主过期了（[`Standing::Stale`]）：请它退出，等锁释放后自己当宿主；
//! - 在跑的宿主有效，却是另一份安装起的：不动它，以 `occupied` 告诉客户端是谁占着，自己退出。客户端明确要改用这一份
//!   （`--takeover`：`ftai setup` 里用户确认、桌面端的对话框里用户确认）时才请它退出；
//! - 登记在、健康检查却一直不通过（卡死，或宿主协议已经停了），满 [`UNRESPONSIVE`]：强行结束它（[`kill`]），等锁释放后自己当
//!   宿主。以前退出应用就能让卡住的宿主重来，后台服务不随应用退出，由这里接替这件事；
//! - 其余情况（宿主还在启动、正在退出）：等，最多 [`WAIT`]。到时还没放锁，而占着的是请退出过的、或自己写下退出记录的那个进程
//!   （按启动时刻核对，不会误认复用了 pid 的别人），强行结束它、再等 [`RELEASE_WAIT`]；说不清是谁时不动手，报错。
//!
//! 请宿主退出有两种（server.rs）：`POST /stop` 是明确要它停（`--stop`、`--takeover`），一定照办；`POST /shutdown` 是「你过期了」，
//! 宿主自己核对过确实过期才退出，否则拒绝。这一版之前的宿主只认 `/shutdown`、一律照办，登记里也没有可执行文件：它们按过期
//! 处理；它们的拉起者照旧规则来请这一版的宿主退出时会被拒绝，换不掉有效的宿主。
//!
//! `--find`（[`find`]）只看不动：有宿主在跑就交出它的地址，另一份安装的占着就说是谁，没有就说没有；不拉起、不接替、不结束谁。
//! `ftai status` 用它，查状态不该把没在跑的服务拉起来。
//!
//! 几个客户端同时拉起时只有一个拿到锁，其余的等它就绪后转交，拉起因此按数据目录串行。桌面端起的宿主
//! （`--managed`）照样持锁、登记，同机的命令行因此连得上它，但它跟着桌面端启动、退出，认领的规则另写（[`claim_managed`]）。`--stop` 请在跑的宿主退出并等到锁释放，不响应的同样
//! 强行结束（[`stop`]）。
//!
//! 后台服务退出时（被请退出：过期、`--stop`、被接管、桌面端装更新前；或可执行文件被换掉，见 [`replaced`]）先撤登记，再等此刻在跑的
//! 轮次跑完，最多 [`TURN_WAIT`]，之后照常收尾（main.rs）。等它的一方（[`claim`]、[`stop`]）因此最多等 [`WAIT`]。
//!
//! 文件只给当前用户（登记里的令牌能操作宿主）：Unix 上目录 0700、登记 0600；Windows 上目录是受保护的 ACL，只有一条给当前用户
//! 的完全控制、向下继承到文件。数据目录放在用户目录以外时（如 `C:\` 下），上级默认给所有用户读、给已登录用户改，不能沿用。

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};

/// 后台服务退出前最多等在跑的轮次跑完多久（main.rs，`ftai_agent::turn::finish_before_exit`）。
pub const TURN_WAIT: Duration = Duration::from_secs(60);
/// 等数据目录的上限：在跑的宿主启动完（读登录 shell 最多 10 秒），或退出完（等轮次跑完最多 [`TURN_WAIT`]，再收尾、
/// 结束插件进程，留 30 秒）。
pub const WAIT: Duration = Duration::from_secs(TURN_WAIT.as_secs() + 30);
/// 强行结束占着数据目录的宿主之后，最多等它放锁多久。桌面端主进程等的时限要比 [`WAIT`] 加上它长（host-manager.ts 的
/// `WAITING_TIMEOUT_MS`）。
const RELEASE_WAIT: Duration = Duration::from_secs(5);
/// 多久核对一次可执行文件有没有被换掉（[`replaced`]）。
const INSTALL_CHECK: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(100);
/// 桌面端起的宿主在桌面端没了之后多久内应当已经退出。
const MANAGED_EXIT: Duration = Duration::from_secs(5);
/// 健康检查与请宿主退出的连接、读写上限。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// 登记在、锁也还被持有，健康检查却一直不通过多久算宿主不响应、强行结束它（[`Waiting::next`]）。留几次探测的余量：一次探测最多
/// 要几个 [`PROBE_TIMEOUT`]，偶尔一次答慢不算。
const UNRESPONSIVE: Duration = Duration::from_secs(10);
/// `--find` 等宿主答得上的上限：够等一个正在启动的宿主（读登录 shell 最多 10 秒）就绪，查状态不陪着等退出。
const FIND_WAIT: Duration = Duration::from_secs(15);

/// 在跑的宿主的登记（`daemon/host.json`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Registry {
    pub pid: u32,
    /// 宿主协议在 `127.0.0.1` 上的端口。
    pub port: u16,
    /// 宿主协议的令牌。
    pub token: String,
    /// 安装说明里的版本；没有安装说明的宿主（测试、cargo 直接起的）为 None。
    pub version: Option<String>,
    /// 起这个宿主的可执行文件。这一版之前的宿主写下的登记里没有，读出来是 None（按过期处理，见模块说明）。
    #[serde(default)]
    pub executable: Option<Executable>,
    /// 桌面端起的宿主，跟着桌面端启动、退出。
    #[serde(default)]
    pub managed: bool,
}

impl Registry {
    /// 客户端连的宿主协议地址，带令牌；生命周期通道在同一端口的 `/lifecycle`，用同一个令牌。
    pub fn url(&self) -> String {
        format!("ws://127.0.0.1:{}/ws?token={}", self.port, self.token)
    }

    fn address(&self) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], self.port))
    }

    fn connect(&self) -> Option<TcpStream> {
        let stream = TcpStream::connect_timeout(&self.address(), PROBE_TIMEOUT).ok()?;
        stream.set_read_timeout(Some(PROBE_TIMEOUT)).ok()?;
        stream.set_write_timeout(Some(PROBE_TIMEOUT)).ok()?;
        Some(stream)
    }

    /// 带令牌发一个没有正文的请求，返回状态码与响应的正文；连不上、超时、读不懂都是 None。
    fn request(&self, method: &str, path: &str) -> Option<(u16, String)> {
        let mut stream = self.connect()?;
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            self.token
        );
        stream.write_all(request.as_bytes()).ok()?;
        // 读到宿主关掉连接为止：答复读完再断开，不会因为留着没读的数据让系统发出 RST
        let mut response = String::new();
        stream.take(4096).read_to_string(&mut response).ok()?;
        let (head, body) = response.split_once("\r\n\r\n")?;
        let status = head.strip_prefix("HTTP/1.1 ")?.get(..3)?.parse().ok()?;
        Some((status, body.to_owned()))
    }

    /// 健康检查：`GET /health` 在限时内答 200、报的 pid 就是登记的那个。
    fn healthy(&self) -> bool {
        #[derive(Deserialize)]
        struct Health {
            pid: u32,
        }
        self.request("GET", "/health")
            .is_some_and(|(status, body)| {
                status == 200
                    && serde_json::from_str::<Health>(&body)
                        .is_ok_and(|health| health.pid == self.pid)
            })
    }

    /// 告诉宿主它过期了（`POST /shutdown`）：这一版的宿主自己核对过才退出，认为自己有效时拒绝（返回 false）；之前的宿主一律
    /// 照办。不经生命周期通道：连上通道就算有客户端，宿主会为这一下恢复暂停的插件（tier.rs）。连不上、没答好都当作它会退出：
    /// 调用方接着等锁，到时还没释放就报错。
    fn retire(&self) -> bool {
        !matches!(self.request("POST", "/shutdown"), Some((409, _)))
    }

    /// 明确要宿主停（`POST /stop`，`--stop` 与 `--takeover`），它一定照办。这一版之前的宿主没有这个路径，改发 `/shutdown`。
    fn stop(&self) {
        if !matches!(self.request("POST", "/stop"), Some((200, _))) {
            let _ = self.request("POST", "/shutdown");
        }
    }
}

/// 起宿主的可执行文件：路径（解析过符号链接）与那一刻的文件身份。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Executable {
    pub path: PathBuf,
    identity: FileIdentity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExecutableCheck {
    Unchanged,
    Gone,
    Changed,
    IoError(std::io::ErrorKind),
}

impl Executable {
    /// 本进程的可执行文件。
    pub fn current() -> anyhow::Result<Executable> {
        let path = std::env::current_exe()?;
        let path = path.canonicalize().unwrap_or(path);
        let identity = FileIdentity::of(&path)?;
        Ok(Executable { path, identity })
    }

    fn check(&self) -> ExecutableCheck {
        match FileIdentity::of(&self.path) {
            Ok(now) if now == self.identity => ExecutableCheck::Unchanged,
            Ok(_) => ExecutableCheck::Changed,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => ExecutableCheck::Gone,
            Err(error) => ExecutableCheck::IoError(error.kind()),
        }
    }

    /// 那个路径上还是同一个文件：没被换掉，也没被删掉。
    fn unchanged(&self) -> bool {
        self.check() == ExecutableCheck::Unchanged
    }
}

/// 本进程当宿主时起它的可执行文件，认领时记下（[`claim`]）；桌面端起的不记，它跟着桌面端，不自己判断过期。
static STARTED_FROM: OnceLock<Executable> = OnceLock::new();

/// 本宿主过期了没有：起它的可执行文件已被换掉或删掉。没记下可执行文件的（桌面端起的）不算过期。
pub fn stale() -> bool {
    STARTED_FROM
        .get()
        .is_some_and(|executable| !executable.unchanged())
}

/// 在跑的宿主相对来拉起的一方（`me`）的处境。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    /// 有效，起它的就是 `me`：连上它。
    Same,
    /// 过期：起它的可执行文件已被换掉或删掉，或者它是这一版之前的宿主（登记里没有可执行文件）。
    Stale,
    /// 有效，是另一份安装起的。
    Other,
}

fn standing(running: &Registry, me: &Executable) -> Standing {
    match &running.executable {
        None => Standing::Stale,
        Some(theirs) if theirs == me => Standing::Same,
        // 同一个路径上的文件已经不是起它的那个（此刻是 `me`），或文件没了
        Some(theirs) if !theirs.unchanged() => Standing::Stale,
        Some(_) => Standing::Other,
    }
}

/// 文件身份：大小、修改时间（纳秒），Unix 上加设备与 inode。同一路径上的文件被换掉时会变。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct FileIdentity {
    len: u64,
    modified: u64,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl FileIdentity {
    fn of(path: &Path) -> std::io::Result<FileIdentity> {
        let metadata = std::fs::metadata(path)?;
        let modified = metadata
            .modified()?
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos() as u64;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(FileIdentity {
            len: metadata.len(),
            modified,
            #[cfg(unix)]
            dev: metadata.dev(),
            #[cfg(unix)]
            ino: metadata.ino(),
        })
    }
}

/// 等到本进程的可执行文件被换掉或删掉：应用更新整包换掉（macOS 的 ShipIt）、用户拖入新版或删掉应用、开发版重新编译。
/// 照着旧文件跑下去，之后起的插件进程与读到的资源都是新包里的、跟宿主不配套（实测），所以后台服务随后退出，下一个
/// 客户端拉起新版本。每 [`INSTALL_CHECK`] 按启动时的路径看一次文件身份；Windows 上运行中的可执行文件换不掉，装更新前由
/// 安装器先停宿主（resources/installer.nsh）。没记下启动时的可执行文件（桌面端起的）就不核对。
pub async fn replaced() {
    if STARTED_FROM.get().is_none() {
        return std::future::pending().await;
    }
    let mut transient_errors = 0u32;
    loop {
        tokio::time::sleep(INSTALL_CHECK).await;
        let check = tokio::task::spawn_blocking(|| {
            STARTED_FROM
                .get()
                .map_or(ExecutableCheck::Unchanged, Executable::check)
        })
        .await
        .unwrap_or(ExecutableCheck::Unchanged);
        match check {
            ExecutableCheck::Unchanged => transient_errors = 0,
            ExecutableCheck::Gone => {
                tracing::warn!("host executable no longer exists (not_found); retiring host");
                return;
            }
            ExecutableCheck::Changed => {
                tracing::warn!("host executable identity changed; retiring host");
                return;
            }
            ExecutableCheck::IoError(kind) => {
                transient_errors += 1;
                tracing::warn!(
                    ?kind,
                    transient_errors,
                    "host executable metadata check failed transiently"
                );
                // 单次 AV 锁/瞬态 I/O 失败不立即退出，连续两次失败再认定失效
                if transient_errors >= 2 {
                    return;
                }
            }
        }
    }
}

/// 认领数据目录的结果。
pub enum Claim {
    /// 本进程拿到了锁，是这个数据目录的宿主。`replaced` 是请它退出的上一个宿主的 pid（过期，或被接管），`killed` 是因不响应
    /// 而强行结束的。
    Host {
        hold: Hold,
        replaced: Option<u32>,
        killed: Option<u32>,
    },
    /// 本可执行文件起的宿主已经在跑。
    Running(Registry),
    /// 另一份安装起的宿主在用这个数据目录，它有效，没动它。
    Occupied(Registry),
}

/// `--stop` 的结果。
pub enum Stopped {
    /// 没有宿主在跑。
    NotRunning,
    /// 宿主应请求退出了。
    Exited(u32),
    /// 宿主不响应，被强行结束了。
    Killed(u32),
}

/// `--find` 的结果。
pub enum Found {
    /// 没有宿主在跑。
    NotRunning,
    /// 这一份安装起的宿主在跑（过期的也算：它照样答得上，下一次拉起会换掉它）。
    Running(Registry),
    /// 另一份安装起的宿主在用这个数据目录。
    Occupied(Registry),
}

/// 本进程持有数据目录的锁，直到进程结束。
pub struct Hold {
    lock: File,
    dir: PathBuf,
}

impl Drop for Hold {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.dir.join(EXITING));
        // 显式解锁：仅靠 close(fd) 在多线程进程里遇到其他线程正处于 fork->exec 窗口时，
        // 子进程尚未触发 CLOEXEC 会短暂共享同一个打开文件描述，导致 flock 延迟释放。
        let _ = self.lock.unlock();
    }
}

impl Hold {
    /// 写下登记：别的客户端从此能连上本宿主。
    pub fn publish(&self, registry: &Registry) -> anyhow::Result<()> {
        let content = serde_json::to_vec_pretty(registry)?;
        write_file_atomic(
            &self.dir.join(REGISTRY),
            &content,
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )?;
        Ok(())
    }

    /// 删掉登记：宿主开始退出，新来的客户端改为等锁释放后拉起新的宿主。先写退出记录，中间没有说不清是谁占着的空档。
    pub fn withdraw(&self) {
        if let Err(error) = self.announce_exit() {
            tracing::warn!("could not record that this host is exiting: {error:#}");
        }
        remove_registry(&self.dir);
    }

    fn announce_exit(&self) -> anyhow::Result<()> {
        let Some(me) = Leaving::of(std::process::id()) else {
            return Ok(());
        };
        write_file_atomic(
            &self.dir.join(EXITING),
            &serde_json::to_vec(&me)?,
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )?;
        Ok(())
    }
}

/// 应当退出的宿主进程：请它退出过，或它自己写下了退出记录（`daemon/exiting.json`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Leaving {
    pid: u32,
    /// 进程的启动时刻（[`ftai_process_guard::identity`]）。
    started: String,
}

impl Leaving {
    fn of(pid: u32) -> Option<Leaving> {
        ftai_process_guard::identity(pid).map(|started| Leaving { pid, started })
    }

    /// 还是那个进程，还没退出。
    fn alive(&self) -> bool {
        Leaving::of(self.pid).as_ref() == Some(self)
    }
}

const LOCK: &str = "host.lock";
const REGISTRY: &str = "host.json";
const EXITING: &str = "exiting.json";

/// 以守护方式认领 `data_home`，见本模块的说明。`me` 是本进程的可执行文件；`takeover` 是客户端明确要改用这一份安装：
/// 另一份安装起的有效宿主也请它退出。
pub fn claim(data_home: &Path, me: &Executable, takeover: bool) -> anyhow::Result<Claim> {
    let (dir, lock) = open(data_home)?;
    let mut waiting = Waiting::new();
    loop {
        match waiting.next(&dir, &lock)? {
            Holder::Free => {
                forget_previous(&dir);
                // 之后的过期核对（[`stale`]、[`replaced`]）都照这一份
                let _ = STARTED_FROM.set(me.clone());
                return Ok(Claim::Host {
                    hold: Hold { lock, dir },
                    replaced: waiting.asked,
                    killed: waiting.killed,
                });
            }
            // 已经请它退出了：等它放掉锁
            Holder::Healthy(_) if waiting.asked.is_some() => {}
            Holder::Healthy(running) => match standing(&running, me) {
                Standing::Same => return Ok(Claim::Running(running)),
                // 桌面端开着时应用被换成了新版：宿主跟着桌面端，等用户重开应用时一起换
                Standing::Stale if running.managed => return Ok(Claim::Running(running)),
                Standing::Stale => {
                    let leaving = Leaving::of(running.pid);
                    // 它不认为自己过期（两边看到的文件身份不一致）：照有效的对待，不硬来
                    if !running.retire() {
                        return Ok(Claim::Occupied(running));
                    }
                    waiting.asked(running.pid, leaving);
                }
                Standing::Other if takeover => {
                    let leaving = Leaving::of(running.pid);
                    running.stop();
                    waiting.asked(running.pid, leaving);
                }
                Standing::Other => return Ok(Claim::Occupied(running)),
            },
            Holder::Busy => {}
        }
        if let Some(error) = waiting.overdue(data_home, &dir) {
            return Err(error);
        }
        std::thread::sleep(POLL);
    }
}

/// 桌面端认领数据目录的结果。
pub enum ManagedClaim {
    Host {
        hold: Hold,
        /// 请它退出的上一个宿主。
        replaced: Option<u32>,
        /// 因不响应而强行结束的上一个宿主。
        killed: Option<u32>,
    },
    /// 另一份安装在用这个数据目录，没动它。
    Occupied(Registry),
    /// 等到时限，占着数据目录的宿主还没退出。
    Busy(anyhow::Error),
    /// 等的途中主进程不要宿主了。
    Abandoned,
}

/// 桌面端认领 `data_home`。与 [`claim`] 不同，桌面端的宿主要由它自己起，不连别人的：过期的（升级之前留在后台的旧版本）与本安装
/// 起的后台服务都请退出；另一份安装的宿主不动，除非用户确认改用这一份（`takeover`）。开始等一个宿主退出时调一次 `waiting_for`，
/// 主进程据此改用更长的时限：请它退出时，或它占着锁却没有登记（多半正在退出）满 [`MANAGED_EXIT`] 时，后者说不出是谁。等的途中
/// `wanted` 答否就放弃。
pub fn claim_managed(
    data_home: &Path,
    me: &Executable,
    takeover: bool,
    waiting_for: impl Fn(Option<&Registry>),
    mut wanted: impl FnMut() -> bool,
) -> anyhow::Result<ManagedClaim> {
    let (dir, lock) = open(data_home)?;
    let started = Instant::now();
    let mut waiting = Waiting::new();
    let mut told = false;
    loop {
        match waiting.next(&dir, &lock)? {
            Holder::Free => {
                forget_previous(&dir);
                return Ok(ManagedClaim::Host {
                    hold: Hold { lock, dir },
                    replaced: waiting.asked,
                    killed: waiting.killed,
                });
            }
            Holder::Healthy(_) if waiting.asked.is_some() => {}
            // 上一次运行的宿主可能正在退出（应用崩溃后马上重开）：稍等，还在就是另一个开着的桌面端
            Holder::Healthy(running)
                if running.managed && !takeover && started.elapsed() < MANAGED_EXIT => {}
            Holder::Healthy(running) => {
                let ours = !running.managed && standing(&running, me) != Standing::Other;
                if !ours && !takeover {
                    return Ok(ManagedClaim::Occupied(running));
                }
                let leaving = Leaving::of(running.pid);
                running.stop();
                waiting_for(Some(&running));
                told = true;
                waiting.asked(running.pid, leaving);
            }
            Holder::Busy if !told && started.elapsed() >= MANAGED_EXIT => {
                waiting_for(None);
                told = true;
            }
            Holder::Busy => {}
        }
        if !wanted() {
            return Ok(ManagedClaim::Abandoned);
        }
        if let Some(error) = waiting.overdue(data_home, &dir) {
            return Ok(ManagedClaim::Busy(error));
        }
        std::thread::sleep(POLL);
    }
}

/// `--stop`：请 `data_home` 的宿主退出（不响应的强行结束），等到它退出、锁释放。
pub fn stop(data_home: &Path) -> anyhow::Result<Stopped> {
    let (dir, lock) = open(data_home)?;
    let mut waiting = Waiting::new();
    loop {
        match waiting.next(&dir, &lock)? {
            // 拿得到锁就说明没有宿主在跑；锁随 `lock` 关闭放掉
            Holder::Free => {
                return Ok(match (waiting.killed, waiting.asked) {
                    (Some(pid), _) => Stopped::Killed(pid),
                    (None, Some(pid)) => Stopped::Exited(pid),
                    (None, None) => Stopped::NotRunning,
                });
            }
            Holder::Healthy(running) => {
                if waiting.asked.is_none() {
                    let leaving = Leaving::of(running.pid);
                    running.stop();
                    waiting.asked(running.pid, leaving);
                }
            }
            Holder::Busy => {}
        }
        if let Some(error) = waiting.overdue(data_home, &dir) {
            return Err(error);
        }
        std::thread::sleep(POLL);
    }
}

/// `--find`：只看这个数据目录上有没有宿主在跑，不拉起、不接替、不结束谁（模块说明）。宿主还在启动、正在退出或一时答不上
/// 时等它，最多 [`FIND_WAIT`]；不像 [`claim`] 那样强行结束不响应的宿主，等不到就报错。
pub fn find(data_home: &Path, me: &Executable) -> anyhow::Result<Found> {
    let (dir, lock) = open(data_home)?;
    let deadline = Instant::now() + FIND_WAIT;
    loop {
        // 拿得到锁就说明没有宿主在跑；锁随 `lock` 关闭放掉，同时拉起的客户端最多多等一轮
        if try_lock(&lock)? {
            return Ok(Found::NotRunning);
        }
        if let Some(running) = read_registry(&dir)
            && running.healthy()
        {
            return Ok(match standing(&running, me) {
                Standing::Other => Found::Occupied(running),
                Standing::Same | Standing::Stale => Found::Running(running),
            });
        }
        if Instant::now() >= deadline {
            anyhow::bail!(
                "the host of {} is starting, exiting or not responding",
                data_home.display()
            );
        }
        std::thread::sleep(POLL);
    }
}

/// 等锁的一轮看到的持锁一方（[`Waiting::next`]）。
enum Holder {
    /// 锁到手了：没有宿主在跑，或它已经退出。
    Free,
    /// 健康的宿主，登记是它的。
    Healthy(Registry),
    /// 还在启动或正在退出（没有登记）、不响应还没满 [`UNRESPONSIVE`]，或已强行结束、等它放掉锁。
    Busy,
}

/// 等锁期间对持锁的宿主做过的事，[`claim`]、[`claim_managed`] 与 [`stop`] 共用。
struct Waiting {
    /// 等到什么时候。
    deadline: Instant,
    /// 请退出过的宿主。
    asked: Option<u32>,
    /// 请退出过的宿主的进程，动手之前据此核对。
    leaving: Option<Leaving>,
    /// 因不响应、或到时不退出强行结束过的宿主。一次等待只结束一个：结束之后还拿不到锁，就等到时限报错。
    killed: Option<u32>,
    /// 登记在、健康检查不通过：这份登记，与它从何时起一直不通过。
    failing: Option<(Registry, Instant)>,
}

impl Waiting {
    fn new() -> Waiting {
        Waiting {
            deadline: Instant::now() + WAIT,
            asked: None,
            leaving: None,
            killed: None,
            failing: None,
        }
    }

    /// 记下请 `pid` 退出过。`leaving` 要在请它退出之前取：它可能立刻就不在了，pid 又被别人用上。
    fn asked(&mut self, pid: u32, leaving: Option<Leaving>) {
        self.asked = Some(pid);
        self.leaving = leaving;
    }

    /// 到时还占着数据目录、又说得清是谁的宿主：自己写下退出记录的，或请退出过的。已经结束过一个就不再找。
    fn overstaying(&self, dir: &Path) -> Option<Leaving> {
        if self.killed.is_some() {
            return None;
        }
        [read_exiting(dir), self.leaving.clone()]
            .into_iter()
            .flatten()
            .find(Leaving::alive)
    }

    /// 等得太久了没有。到时先强行结束说得清是谁的那个宿主，多等 [`RELEASE_WAIT`]；说不清，或结束了它还拿不到锁，返回报错。
    fn overdue(&mut self, data_home: &Path, dir: &Path) -> Option<anyhow::Error> {
        if Instant::now() < self.deadline {
            return None;
        }
        let Some(holder) = self.overstaying(dir) else {
            return Some(self.timed_out(data_home));
        };
        if let Err(error) = kill(holder.pid) {
            let pid = holder.pid;
            return Some(anyhow::anyhow!(
                "cannot end the host (pid {pid}) that did not exit in time: {error}"
            ));
        }
        self.killed = Some(holder.pid);
        self.deadline = Instant::now() + RELEASE_WAIT;
        None
    }

    /// 一轮：先试锁；拿不到就看登记与健康检查，不响应满 [`UNRESPONSIVE`] 时强行结束持锁的宿主。
    fn next(&mut self, dir: &Path, lock: &File) -> anyhow::Result<Holder> {
        if try_lock(lock)? {
            return Ok(Holder::Free);
        }
        let Some(running) = read_registry(dir) else {
            self.failing = None;
            return Ok(Holder::Busy);
        };
        if running.healthy() {
            self.failing = None;
            return Ok(Holder::Healthy(running));
        }
        let since = match &self.failing {
            Some((seen, since)) if *seen == running => *since,
            _ => {
                self.failing = Some((running, Instant::now()));
                return Ok(Holder::Busy);
            }
        };
        if self.killed.is_none() && since.elapsed() >= UNRESPONSIVE {
            // 动手前再核对：锁仍被持有、登记没变。持锁期间登记只能是持锁者的（模块说明；新拿到锁的一方先删掉旧登记），所以这个
            // pid 就是此刻持锁的宿主，不会误杀 pid 被复用的别的进程。健康检查要几秒，宿主可能已在这期间自己退出了
            if try_lock(lock)? {
                return Ok(Holder::Free);
            }
            if read_registry(dir).as_ref() == Some(&running) {
                kill(running.pid).map_err(|error| {
                    anyhow::anyhow!(
                        "cannot end the unresponsive host (pid {}): {error}",
                        running.pid
                    )
                })?;
                self.killed = Some(running.pid);
            }
        }
        Ok(Holder::Busy)
    }

    /// 等到时限还没拿到锁。
    fn timed_out(&self, data_home: &Path) -> anyhow::Error {
        let wait = WAIT.as_secs();
        match (self.killed, self.asked, &self.failing) {
            (Some(pid), _, _) => anyhow::anyhow!(
                "the unresponsive host (pid {pid}) was killed but did not release {}",
                data_home.display()
            ),
            (None, Some(pid), _) => {
                anyhow::anyhow!(
                    "the host (pid {pid}) was asked to exit but did not exit within {wait}s"
                )
            }
            (None, None, Some((running, _))) => anyhow::anyhow!(
                "the host (pid {}) that holds {} does not respond",
                running.pid,
                data_home.display()
            ),
            (None, None, None) => anyhow::anyhow!(
                "another host holds {} and has not become ready within {wait}s (it cannot start or exit)",
                data_home.display()
            ),
        }
    }
}

/// 强行结束不响应的宿主：Unix 上 SIGKILL，Windows 上 TerminateProcess。不先发 SIGTERM：宿主不处理它，默认动作同样是立即结束，
/// 答不上健康检查的宿主也走不完正常退出；SIGKILL 对暂停着的进程（SIGSTOP、调试器）也有效。进程已经不在了不算失败。进行中的
/// 轮次下次打开时按崩溃补记；插件进程、MCP 服务器与终端随宿主的管道关闭各自退出。
fn kill(pid: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        // SAFETY: 只给这个 pid 发信号；调用方已核对它是持锁的宿主
        if unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) } == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        Err(error)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_TERMINATE, TerminateProcess,
        };
        // SAFETY: 进程句柄在本函数内打开、关闭；调用方已核对 pid 是持锁的宿主
        unsafe {
            let process = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                let error = std::io::Error::last_os_error();
                // 没有这个进程时 OpenProcess 答 ERROR_INVALID_PARAMETER
                if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                    return Ok(());
                }
                return Err(error);
            }
            let terminated = TerminateProcess(process, 1);
            let error = std::io::Error::last_os_error();
            CloseHandle(process);
            if terminated == 0 {
                return Err(error);
            }
            Ok(())
        }
    }
}

/// 没有宿主在用 `data_home` 时独占它，做一件事就放手；有宿主在用时失败。
pub fn exclusive(data_home: &Path) -> anyhow::Result<Hold> {
    let (dir, lock) = open(data_home)?;
    if !try_lock(&lock)? {
        anyhow::bail!("another host is using {}", data_home.display());
    }
    forget_previous(&dir);
    Ok(Hold { lock, dir })
}

/// 守护的宿主就绪之后，stdin、stdout 改接到空设备：拉起它的进程转交完 `ready` 就退出，客户端随即关掉管道，之后宿主与它再起的
/// 子进程往原来的管道写会出错（Unix 上子进程还会被 SIGPIPE 结束）。stderr 已由日志接走时（log.rs 的 `capture_stderr`）留着，
/// 否则一并改接。
pub fn detach_stdio(keep_stderr: bool) {
    #[cfg(unix)]
    // SAFETY: 只把空设备的描述符复制到 0、1（与 2）上，不涉及 Rust 持有的对象；std 每次写都按描述符号取，复制后照常可用
    unsafe {
        let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
        if null >= 0 {
            for fd in 0..=if keep_stderr { 1 } else { 2 } {
                libc::dup2(null, fd);
            }
            if null > 2 {
                libc::close(null);
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::IntoRawHandle;
        use windows_sys::Win32::System::Console::{
            STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
        };
        if let Ok(null) = OpenOptions::new().read(true).write(true).open("NUL") {
            let handle = null.into_raw_handle();
            replace_std_handle(STD_INPUT_HANDLE, handle);
            replace_std_handle(STD_OUTPUT_HANDLE, handle);
            if !keep_stderr {
                replace_std_handle(STD_ERROR_HANDLE, handle);
            }
        }
    }
}

/// Windows：把标准流 `which` 换成 `handle`，并关掉原来的句柄（拉起者的管道，见 launch.rs 的模块说明），同 Unix 上 dup2 覆盖时
/// 关掉原来的；原来的还被别的标准流用着时不关。`handle` 留给进程用到结束：std 每次写与拉起子进程（继承时另复制一份）都按
/// GetStdHandle 取，换过之后照常可用。
#[cfg(windows)]
pub fn replace_std_handle(
    which: windows_sys::Win32::System::Console::STD_HANDLE,
    handle: std::os::windows::io::RawHandle,
) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
    };
    // SAFETY: `handle` 有效且不再由 Rust 关闭；原来的句柄只在没有标准流再用它时关一次
    unsafe {
        let old = GetStdHandle(which);
        if SetStdHandle(which, handle) == 0 {
            return false;
        }
        let in_use = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
            .into_iter()
            .any(|slot| GetStdHandle(slot) == old);
        if !old.is_null() && old != INVALID_HANDLE_VALUE && old != handle && !in_use {
            CloseHandle(old);
        }
        true
    }
}

/// 建好 `daemon/`、打开锁文件（不加锁）。
fn open(data_home: &Path) -> anyhow::Result<(PathBuf, File)> {
    let dir = data_home.join("daemon");
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir)?;
    #[cfg(windows)]
    windows_acl::restrict_to_user(&dir)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let lock = options.open(dir.join(LOCK))?;
    Ok((dir, lock))
}

fn try_lock(lock: &File) -> anyhow::Result<bool> {
    match lock.try_lock() {
        Ok(()) => Ok(true),
        Err(TryLockError::WouldBlock) => Ok(false),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// 读登记；不在或读不懂（正被替换的一瞬间不会出现：写入是改名替换）时为 None。
fn read_registry(dir: &Path) -> Option<Registry> {
    serde_json::from_slice(&std::fs::read(dir.join(REGISTRY)).ok()?).ok()
}

fn remove_registry(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(REGISTRY));
}

/// 读退出记录，同 [`read_registry`]。
fn read_exiting(dir: &Path) -> Option<Leaving> {
    serde_json::from_slice(&std::fs::read(dir.join(EXITING)).ok()?).ok()
}

/// 刚拿到锁：上一个宿主没来得及删的登记与退出记录都作废。
fn forget_previous(dir: &Path) {
    remove_registry(dir);
    let _ = std::fs::remove_file(dir.join(EXITING));
}

/// Windows 上 `daemon/` 的 ACL：同 Unix 的 0700。按用户的 SID 给（不用「所有者」）：以管理员身份运行时新建对象的所有者是
/// Administrators 组，之后以普通权限运行的宿主要照样能读写。
#[cfg(windows)]
mod windows_acl {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};

    use anyhow::{Context, bail};
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
    };
    use windows_sys::Win32::Security::{
        ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetTokenInformation,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    pub(super) fn wide(text: &std::ffi::OsStr) -> Vec<u16> {
        text.encode_wide().chain([0]).collect()
    }

    /// 本进程用户的 SID（`S-1-5-21-…`）。
    pub(super) fn current_user_sid() -> anyhow::Result<String> {
        // SAFETY: 句柄与缓冲区都在本函数内创建和释放；TOKEN_USER 的缓冲区按 u64 对齐，长度取自第一次查询
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(std::io::Error::last_os_error()).context("open the process token");
            }
            let mut len = 0u32;
            GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
            let mut buffer = vec![0u64; (len as usize).div_ceil(8)];
            let ok =
                GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), len, &mut len);
            let error = std::io::Error::last_os_error();
            CloseHandle(token);
            if ok == 0 {
                return Err(error).context("read the token user");
            }
            let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
            let mut text = null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
                return Err(std::io::Error::last_os_error()).context("format the user sid");
            }
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(
                text,
                (0..).take_while(|&i| *text.add(i) != 0).count(),
            ));
            LocalFree(text.cast());
            Ok(sid)
        }
    }

    /// 换成受保护的 DACL（不继承上级），只有一条给当前用户的完全控制，向下继承到文件；已有的文件随之改为继承这一条。
    pub(super) fn restrict_to_user(dir: &Path) -> anyhow::Result<()> {
        let sddl = wide(format!("D:P(A;OICI;FA;;;{})", current_user_sid()?).as_ref());
        let path = wide(dir.as_os_str());
        // SAFETY: 安全描述符由系统分配、在本函数内释放，DACL 指向其中；路径与 SDDL 都以 0 结尾
        unsafe {
            let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            ) == 0
            {
                return Err(std::io::Error::last_os_error())
                    .context("build the security descriptor");
            }
            let (mut present, mut defaulted) = (0, 0);
            let mut dacl: *mut ACL = null_mut();
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted);
            let status = SetNamedSecurityInfoW(
                path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null(),
            );
            LocalFree(descriptor);
            if status != ERROR_SUCCESS {
                bail!(
                    "restrict {} to the current user: {}",
                    dir.display(),
                    std::io::Error::from_raw_os_error(status as i32)
                );
            }
        }
        Ok(())
    }

    /// 读回 DACL 的 SDDL（测试用）。
    #[cfg(test)]
    pub(super) fn dacl(path: &Path) -> String {
        use windows_sys::Win32::Security::Authorization::{
            ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW,
        };
        let path = wide(path.as_os_str());
        // SAFETY: 安全描述符与字符串由系统分配、在本函数内释放
        unsafe {
            let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
            let mut dacl: *mut ACL = null_mut();
            let status = GetNamedSecurityInfoW(
                path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut descriptor,
            );
            assert_eq!(status, ERROR_SUCCESS);
            let mut text = null_mut();
            let ok = ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                null_mut(),
            );
            assert_ne!(ok, 0);
            let sddl = String::from_utf16_lossy(std::slice::from_raw_parts(
                text,
                (0..).take_while(|&i| *text.add(i) != 0).count(),
            ));
            LocalFree(text.cast());
            LocalFree(descriptor);
            sddl
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry(pid: u32) -> Registry {
        Registry {
            pid,
            port: 9,
            token: "t".to_owned(),
            version: Some("1.0.0".to_owned()),
            executable: None,
            managed: false,
        }
    }

    /// 锁在本进程的另一个句柄上也互斥（flock 按打开的文件算，不按进程）：持锁期间认领不到，放掉之后能认领，残留的登记被删掉。
    #[test]
    fn the_lock_decides_who_hosts_and_stale_registries_are_removed() {
        let home = tempfile::tempdir().unwrap();
        let first = exclusive(home.path()).unwrap();
        assert!(exclusive(home.path()).is_err());
        first.publish(&registry(1)).unwrap();
        drop(first);
        let second = exclusive(home.path()).unwrap();
        assert!(read_registry(&home.path().join("daemon")).is_none());
        drop(second);
    }

    /// 撤登记之后，等锁的一方仍说得清占着的是谁；放锁之后不留下。
    #[test]
    fn an_exiting_host_stays_identifiable_until_it_lets_go() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("daemon");
        let hold = exclusive(home.path()).unwrap();
        hold.publish(&registry(1)).unwrap();
        assert_eq!(Waiting::new().overstaying(&dir), None);
        hold.withdraw();
        let me = Leaving::of(std::process::id()).unwrap();
        assert_eq!(Waiting::new().overstaying(&dir), Some(me));
        drop(hold);
        assert_eq!(Waiting::new().overstaying(&dir), None);
    }

    /// 只有还是当初那个进程才动它：pid 被复用、进程已经不在、已经结束过一个的都不动。
    #[test]
    fn only_the_very_process_that_should_have_left_is_ended() {
        let home = tempfile::tempdir().unwrap();
        let me = Leaving::of(std::process::id()).unwrap();
        let reused = Leaving {
            started: "another time".to_owned(),
            ..me.clone()
        };
        let mut waiting = Waiting::new();
        waiting.asked(me.pid, Some(reused.clone()));
        assert_eq!(waiting.overstaying(home.path()), None);
        waiting.asked(me.pid, Some(me.clone()));
        assert_eq!(waiting.overstaying(home.path()), Some(me.clone()));
        // 上一个宿主崩溃时留下的退出记录不算数，照样认得出请退出过的
        std::fs::write(
            home.path().join(EXITING),
            serde_json::to_vec(&reused).unwrap(),
        )
        .unwrap();
        assert_eq!(waiting.overstaying(home.path()), Some(me));
        waiting.killed = Some(1);
        assert_eq!(waiting.overstaying(home.path()), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_registry_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let hold = exclusive(home.path()).unwrap();
        hold.publish(&registry(1)).unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let dir = home.path().join("daemon");
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join(REGISTRY)), 0o600);
        assert_eq!(mode(&dir.join(LOCK)), 0o600);
        assert_eq!(read_registry(&dir), Some(registry(1)));
        hold.withdraw();
        assert!(read_registry(&dir).is_none());
    }

    /// 目录是受保护的 ACL、只有一条给当前用户的 ACE；登记与锁文件只继承这一条。
    #[cfg(windows)]
    #[test]
    fn the_registry_is_private() {
        let home = tempfile::tempdir().unwrap();
        let hold = exclusive(home.path()).unwrap();
        hold.publish(&registry(1)).unwrap();
        let dir = home.path().join("daemon");
        let sid = windows_acl::current_user_sid().unwrap();
        let aces = |path: &Path| {
            let sddl = windows_acl::dacl(path);
            sddl[sddl.find('(').unwrap()..].to_owned()
        };
        assert!(
            windows_acl::dacl(&dir).starts_with("D:P"),
            "{}",
            windows_acl::dacl(&dir)
        );
        assert_eq!(aces(&dir), format!("(A;OICI;FA;;;{sid})"));
        assert_eq!(aces(&dir.join(REGISTRY)), format!("(A;ID;FA;;;{sid})"));
        assert_eq!(aces(&dir.join(LOCK)), format!("(A;ID;FA;;;{sid})"));
        assert_eq!(read_registry(&dir), Some(registry(1)));
        // 再认领一次（目录已在）照样设好
        hold.withdraw();
        drop(hold);
        drop(exclusive(home.path()).unwrap());
        assert_eq!(aces(&dir), format!("(A;OICI;FA;;;{sid})"));
    }

    /// 在跑的宿主的处境只看起它的可执行文件：就是来拉起的这一份、被换掉或删掉了、还是另一份安装的。
    #[test]
    fn a_running_host_stands_by_its_executable() {
        let dir = tempfile::tempdir().unwrap();
        let install = |name: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, name).unwrap();
            Executable {
                identity: FileIdentity::of(&path).unwrap(),
                path,
            }
        };
        let (mine, other) = (install("mine"), install("other"));
        let hosted_by = |executable: Option<&Executable>| Registry {
            executable: executable.cloned(),
            ..registry(1)
        };
        assert_eq!(standing(&hosted_by(Some(&mine)), &mine), Standing::Same);
        assert_eq!(standing(&hosted_by(Some(&other)), &mine), Standing::Other);
        // 这一版之前的宿主
        assert_eq!(standing(&hosted_by(None), &mine), Standing::Stale);

        // 同一路径换成了另一个文件（原地升级）：在跑的那个过期，来拉起的是新文件
        let before = mine.clone();
        std::fs::write(dir.path().join("mine.new"), "mine, upgraded").unwrap();
        std::fs::rename(dir.path().join("mine.new"), &mine.path).unwrap();
        let upgraded = Executable {
            identity: FileIdentity::of(&mine.path).unwrap(),
            path: mine.path.clone(),
        };
        assert_eq!(
            standing(&hosted_by(Some(&before)), &upgraded),
            Standing::Stale
        );
        // 另一份安装被删掉了
        std::fs::remove_file(&other.path).unwrap();
        assert_eq!(
            standing(&hosted_by(Some(&other)), &upgraded),
            Standing::Stale
        );
    }

    /// 这一版之前的登记没有可执行文件，照样读得出。
    #[test]
    fn a_registry_from_before_executables_were_recorded_still_reads() {
        let old = r#"{"pid":7,"port":9,"token":"t","version":"0.14.12","build":"abc"}"#;
        let registry: Registry = serde_json::from_str(old).unwrap();
        assert_eq!(registry.pid, 7);
        assert_eq!(registry.executable, None);
    }
}
