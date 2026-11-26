//! 本机隧道代理：宿主进程之外、要自己握手的连接（TS 插件进程里行情的 WebSocket）也按设置页的代理出网。0.12 里插件直接
//! 拿 [`crate::FtaiNetwork::tunnel`] 打通的 socket，活的 socket 跨不了进程，所以改成：插件按目标地址领一张票
//! （[`crate::FtaiNetwork::local_tunnel`]；直连时没有票，插件自己连），再向 127.0.0.1 上的这个代理 CONNECT 到票上的目标，
//! 在打通的连接上自己做 TLS 握手。
//!
//! 票只能用一次、领后半分钟内有效、只能 CONNECT 到领票时的目标，口令放在 `Proxy-Authorization: Bearer <口令>`：本机别的
//! 进程拿不到口令，借不了用户的代理。上游按领票时选好的代理打隧道（[`open_tunnel`]），代理凭据只进上游的 CONNECT 头。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use crate::resolve::ProxyEntry;
use crate::tunnel::open_tunnel;

/// 票的有效期：领票后马上就连，半分钟足够。
const TICKET_TTL: Duration = Duration::from_secs(30);
/// 连上来迟迟不发完请求头时放弃。
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// CONNECT 请求头不会这么长；超过说明对面不是要打隧道的插件。
const MAX_REQUEST_HEAD: usize = 16 * 1024;
/// accept 失败（如文件描述符用完）后稍等再接，免得空转。
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// 一张票：向 `127.0.0.1:<port>` 发 `CONNECT <target>`，带 `Proxy-Authorization: Bearer <token>`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalTunnel {
    pub port: u16,
    /// `host:port`，IPv6 带方括号。
    pub target: String,
    pub token: String,
}

struct Ticket {
    target: String,
    entry: ProxyEntry,
    expires: Instant,
}

#[derive(Default)]
pub(crate) struct LocalProxy {
    /// 开始服务时定下；之前领票失败。
    port: OnceLock<u16>,
    tickets: Mutex<HashMap<String, Ticket>>,
}

impl LocalProxy {
    /// 发一张经 `entry` 到 `target` 的票。顺手清掉过期没用的票。
    pub(crate) fn issue(&self, target: String, entry: ProxyEntry) -> anyhow::Result<LocalTunnel> {
        let port = *self
            .port
            .get()
            .ok_or_else(|| anyhow::anyhow!("the local tunnel proxy is not running"))?;
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("system randomness");
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let now = Instant::now();
        let mut tickets = self.tickets.lock().unwrap();
        tickets.retain(|_, ticket| ticket.expires > now);
        tickets.insert(
            token.clone(),
            Ticket {
                target: target.clone(),
                entry,
                expires: now + TICKET_TTL,
            },
        );
        Ok(LocalTunnel {
            port,
            target,
            token,
        })
    }

    /// 兑票：口令对得上、没过期、目标一致时给出上游代理。票无论成败都作废。
    fn redeem(&self, token: &str, target: &str) -> Option<ProxyEntry> {
        let ticket = self.tickets.lock().unwrap().remove(token)?;
        (ticket.expires > Instant::now() && ticket.target == target).then_some(ticket.entry)
    }

    /// 在 `listener` 上服务。返回的 future 一直运行，丢掉它（插件停用）就关掉代理，连同进行中的隧道。
    pub(crate) fn serve(
        self: Arc<Self>,
        listener: TcpListener,
    ) -> anyhow::Result<impl Future<Output = ()> + Send + 'static> {
        let port = listener.local_addr()?.port();
        self.port
            .set(port)
            .map_err(|_| anyhow::anyhow!("the local tunnel proxy is already running"))?;
        Ok(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => match accepted {
                        Ok((client, _)) => {
                            connections.spawn(self.clone().handle(client));
                        }
                        Err(error) => {
                            tracing::warn!("ftai-network: local tunnel proxy accept failed: {error}");
                            tokio::time::sleep(ACCEPT_BACKOFF).await;
                        }
                    },
                    // 回收结束了的连接
                    Some(_) = connections.join_next() => {}
                }
            }
        })
    }

    async fn handle(self: Arc<Self>, mut client: TcpStream) {
        // 超时、断开或头太长：直接关掉，不回应答
        let Ok(Ok(head)) = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut client)).await else {
            return;
        };
        let Some((target, token)) = parse_connect(&head) else {
            let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
            return;
        };
        let Some(entry) = token.and_then(|token| self.redeem(&token, &target)) else {
            let _ = client
                .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                .await;
            return;
        };
        let mut upstream = match open_tunnel(&entry, &target).await {
            Ok(upstream) => upstream,
            Err(error) => {
                // 代理不可达或拒绝是预期路径（断网、代理维护），插件按连接失败重试
                tracing::info!("ftai-network: local tunnel to {target} failed: {error:#}");
                let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                return;
            }
        };
        if client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await
            .is_err()
        {
            return;
        }
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    }
}

/// 逐字节读到请求头结束：插件等到 200 才开始握手，头之后本不该有字节，但也不多读。
async fn read_head(client: &mut TcpStream) -> anyhow::Result<Vec<u8>> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        anyhow::ensure!(head.len() < MAX_REQUEST_HEAD, "request headers too long");
        let mut byte = [0u8; 1];
        anyhow::ensure!(client.read(&mut byte).await? != 0, "client closed");
        head.push(byte[0]);
    }
    Ok(head)
}

/// 解析 `CONNECT <target> HTTP/1.x` 与 `Proxy-Authorization: Bearer <口令>`；不是 CONNECT 时为 None。
fn parse_connect(head: &[u8]) -> Option<(String, Option<String>)> {
    let text = std::str::from_utf8(head).ok()?;
    let mut lines = text.split("\r\n");
    let mut request = lines.next()?.split(' ');
    let (method, target, version) = (request.next()?, request.next()?, request.next()?);
    if method != "CONNECT" || !version.starts_with("HTTP/1.") || target.is_empty() {
        return None;
    }
    let token = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if !name.trim().eq_ignore_ascii_case("proxy-authorization") {
            return None;
        }
        let (scheme, token) = value.trim().split_once(' ')?;
        scheme
            .eq_ignore_ascii_case("bearer")
            .then(|| token.trim().to_owned())
    });
    Some((target.to_owned(), token))
}
