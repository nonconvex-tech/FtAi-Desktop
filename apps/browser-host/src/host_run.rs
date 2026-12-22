//! 宿主主流程。
//!
//! 顺序就是核对时机：定档位 → ①核对拉起方 → 连 socket → ②核对 socket 对方 → 才开始双向搬运。
//! ①不过：根本不去连 socket；②不过：一个字节都不转发。stdin/stdout、连接器与签名查询都可注入，
//! 单元测试用内存里的一对 socket 断言这两条「不连」「不转发」。
//! ②核对必须把 `connector` 返回的**那一条** socket 交给查询（对端身份只能从这条连接上取），
//! 再连一条拿到的就不是同一个对端了。

use crate::identity::{self, Counterpart, PeerConnection, SignatureQuery, VerifyFailure};
use crate::{lines_to_native, native_to_lines};
use std::io::{self, BufReader, Read, Write};
#[cfg(unix)]
use std::net::Shutdown;
use std::sync::{Arc, Mutex};
use std::thread;

/// 宿主失败的分类；stderr 只写一行，stdout 专门留给 Native Messaging。
#[derive(Debug)]
pub enum HostFailure {
    /// ①拉起方不是正版 Chrome：此时还没连过 socket。
    Launcher(identity::VerifyFailure),
    /// socket 连接失败。
    Connect(io::Error),
    /// ②socket 另一端不是正版 FtAi：此时一个字节都没转发。
    Peer(identity::VerifyFailure),
    /// 双向搬运过程中出错。
    Forward(io::Error),
}

impl HostFailure {
    /// 写到 stderr 的那一行：必须写明是哪一条核对没通过。
    ///
    /// 只用稳定的原因标识（`VerifyFailure::reason`）加一句说明，不写面向用户的完整句子：
    /// 宿主是被 Chrome 拉起的，没有窗口也没有日志文件，这一行只给排障的人看。
    pub fn stderr_message(&self) -> String {
        match self {
            HostFailure::Launcher(failure) => {
                format!(
                    "{}: launcher is not genuine Google Chrome",
                    failure.reason()
                )
            }
            HostFailure::Connect(error) => format!("socket_connect_failed: {error}"),
            HostFailure::Peer(failure) => {
                format!("{}: socket peer is not genuine FtAi", failure.reason())
            }
            HostFailure::Forward(error) => format!("forward_failed: {error}"),
        }
    }
}

/// 宿主主流程。`caller` 是 Chrome 传进来的调用方参数（`chrome-extension://<扩展 ID>/`）。
/// `connector` 只在①核对通过、且这一档需要连 socket 时才调用一次，它的返回值既用于
/// ②核对也用于后续转发，两者是同一条连接。
pub fn run_host(
    input: impl Read + Send + 'static,
    output: impl Write,
    caller: Option<&str>,
    connector: impl FnOnce() -> io::Result<PeerConnection>,
    query: &dyn SignatureQuery,
) -> Result<(), HostFailure> {
    run_verified_host(input, output, caller, connector, |counterpart, socket| {
        identity::verify_counterpart(counterpart, socket, query)
    })
}

/// 可指定期望团队 ID 的宿主主流程（供单测在不设置编译期环境变量时锁定核对规则）。
#[cfg(unix)]
pub fn run_host_for_team(
    input: impl Read + Send + 'static,
    output: impl Write,
    caller: Option<&str>,
    connector: impl FnOnce() -> io::Result<PeerConnection>,
    query: &dyn SignatureQuery,
    expected_team_id: Option<&str>,
) -> Result<(), HostFailure> {
    run_verified_host(input, output, caller, connector, |counterpart, socket| {
        identity::verify_counterpart_for_team(counterpart, socket, query, expected_team_id)
    })
}

fn run_verified_host(
    input: impl Read + Send + 'static,
    output: impl Write,
    caller: Option<&str>,
    connector: impl FnOnce() -> io::Result<PeerConnection>,
    verify: impl Fn(Counterpart, Option<&PeerConnection>) -> Result<(), VerifyFailure>,
) -> Result<(), HostFailure> {
    let channel = identity::channel_for_caller_extension_id(caller);
    // ①核对发生在连 socket **之前**：不通过就连都不连，也就没有「先连上、对端已经能发数据」的窗口。
    if identity::verifies(Counterpart::Launcher, channel) {
        verify(Counterpart::Launcher, None).map_err(HostFailure::Launcher)?;
    }
    let socket = connector().map_err(HostFailure::Connect)?;
    // ②核对发生在连上 socket **之后、转发任何字节之前**：这一条连接就是后面对端要用的那条，
    // 对端身份（审计令牌或管道服务端进程号）也只能从这条连接上取，所以把 `socket` 交给查询，不能让它自己再连一次。
    if identity::verifies(Counterpart::Peer, channel) {
        verify(Counterpart::Peer, Some(&socket)).map_err(HostFailure::Peer)?;
    }
    forward(input, output, socket).map_err(HostFailure::Forward)
}

/// 双向搬运：Chrome（stdin/stdout，Native Messaging 帧）↔ socket（一行一条 NDJSON）。
///
/// 两个方向必须同时进行，而两边都可能是阻塞读，所以：
/// - 「Chrome → socket」放在独立线程里跑（`input` 因此要求 `Send + 'static`）；
/// - 「socket → Chrome」留在当前线程，因为它要写借来的 `output`（借用送不进 `'static` 线程）。
///
/// 任一方向结束就返回，不 join 另一个线程：Chrome 关掉原生端口时，「Chrome → socket」那个线程
/// 通常永远等不到数据，等它会让宿主僵着不退出（App 退出后 Chrome 会以为原生端口还活着）。
/// 先结束的方向在退出前 `shutdown` 掉这条连接，另一个方向的阻塞读随即返回；进程退出回收剩下那个线程。
fn forward(
    input: impl Read + Send + 'static,
    output: impl Write,
    socket: PeerConnection,
) -> io::Result<()> {
    let writer = socket.try_clone()?;
    let reader = socket.try_clone()?;
    let waker = socket.try_clone()?;
    // 先结束的方向把结果放在这里；另一个方向是被我们自己唤醒的，要靠它判断是「收工」还是真出错。
    let inbound: Arc<Mutex<Option<io::Result<()>>>> = Arc::new(Mutex::new(None));
    let slot = Arc::clone(&inbound);
    thread::spawn(move || {
        let result = native_to_lines(input, writer);
        // 锁中毒（另一个方向 panic 过）不影响这里的取舍：拿不到结果就按 socket 方向的结果收尾。
        if let Ok(mut slot) = slot.lock() {
            *slot = Some(result);
        }
        #[cfg(unix)]
        let _ = waker.shutdown(Shutdown::Both);
        #[cfg(windows)]
        waker.shutdown();
    });
    let outbound = lines_to_native(BufReader::new(reader), output);
    let inbound_result = match inbound.lock() {
        Ok(mut slot) => slot.take(),
        Err(_) => None,
    };
    match inbound_result {
        // 「Chrome → socket」先结束（它自己 shutdown 唤醒了当前线程）：以它的结果为准，
        // 此时 socket 方向的错误多半就是这次 shutdown 造成的，不能当成转发故障。
        Some(result) => result,
        // socket 方向先结束：以它的结果为准，另一个线程还在阻塞读，交给进程退出回收。
        None => outbound,
    }
}
