//! 到 ft-ai-server 的长连接（`/api/v1/desktop/remote/servers/ws`），照 0.12 的 relay.ts（它照搬旧版 Rust 的 `websocket.rs` 与
//! `enroll.rs`）：
//!
//! - 连接前先登记（同一服务端与账号只登记一次，结果记在内存里）；握手头带上服务端给的 id、安装标识、名字（base64）、
//!   协议版本 3 与登录请求头，最近一次的订阅游标经 `x-ftai-subscribe-cursor` 带回去。
//! - 握手 404 说明服务端已没有这条登记，下次重连前重新登记。
//! - 每 10 秒发一个 WebSocket ping，60 秒收不到 pong 就断开重连；服务端 45 秒收不到任何帧会断开我们。
//! - 断开（含握手失败）后按 200ms 起翻倍、最长 30 秒、加 ±10% 抖动重连。连接活够 60 秒才清零：连上就清零的话，
//!   连上后很快又被断开时退避永远停在最短。
//! - 同一账号同一安装标识（server_id 相同）只能有一条连接，后连上的顶掉先连上的，被顶的收到 4000。4000 也来自服务端退出与
//!   注销登记，所以收到后先查自己还在不在线：在线说明另一个实例拿着连接，只查不连，等它让出来；不在线才重连。
//! - 该走代理时经出网插件的隧道连，TLS 在隧道或直连的 TCP 上自己做。

use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_plugin_ftai_account::types::FtaiConnection;
use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{self, Message};
use ts_rs::TS;
use url::{Host, Url};

use crate::api::{self, DesktopIdentity};
use crate::envelope::{ClientEnvelope, PROTOCOL_VERSION, ServerEnvelope, parse_client_envelope};

/// 长连接走的字节流：直连的 TCP、代理隧道，或二者之上的 TLS。
pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RelayTiming {
    pub ping: Duration,
    pub pong_timeout: Duration,
    pub connect_timeout: Duration,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    /// 连接活够这么久，断开后退避才从头算。要大于 `max_backoff` 与服务端的空闲超时（45 秒）。
    pub stable_after: Duration,
    /// 被顶掉后多久查一次连接让出来没有。
    pub replaced_poll: Duration,
}

impl Default for RelayTiming {
    fn default() -> RelayTiming {
        RelayTiming {
            ping: Duration::from_secs(10),
            pong_timeout: Duration::from_secs(60),
            connect_timeout: Duration::from_secs(30),
            initial_backoff: Duration::from_millis(200),
            max_backoff: Duration::from_secs(30),
            stable_after: Duration::from_secs(60),
            replaced_poll: Duration::from_secs(10),
        }
    }
}

/// 到服务端的长连接状态（界面显示）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteControlConnection")]
pub enum LinkStatus {
    Disabled,
    Connecting,
    Connected,
    Errored,
    /// 同一 server_id 的另一个实例拿着连接，这里等它让出来。
    Replaced,
}

/// 长连接要宿主一侧做的事。
pub trait RelayHost: Send + Sync + 'static {
    fn identity(&self) -> &DesktopIdentity;
    /// 当前登录身份；未登录时为 None（此时不该在运行）。
    fn connection(&self) -> Option<FtaiConnection>;
    /// 登记用的 HTTP 客户端（按设置页的代理，不跟随跳转）。
    fn http(&self) -> reqwest::Client;
    /// 该走代理时给出到目标的隧道，直连时为 None。
    fn tunnel<'a>(&'a self, url: &'a Url) -> BoxFuture<'a, anyhow::Result<Option<Box<dyn Io>>>>;
    /// 重连时带回去的订阅游标。
    fn cursor(&self) -> Option<String>;
    /// 长连接（重新）连上：重发没确认的帧。
    fn opened(&self);
    fn envelope(&self, envelope: ClientEnvelope);
    fn status(&self, status: LinkStatus);
}

/// 已登记的结果，按服务端与账号区分（换了账号要重新登记）。
struct Enrollment {
    key: String,
    server_id: String,
}

pub struct Relay {
    timing: RelayTiming,
    /// 连着时发帧的队列；没连上时为 None，帧丢掉（虚拟客户端层留着没确认的帧，重连后重发）。
    outgoing: Mutex<Option<mpsc::UnboundedSender<String>>>,
    enrollment: Mutex<Option<Enrollment>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

/// 连接失败的原因。
pub(crate) enum Failure {
    /// 握手被拒的 HTTP 状态。
    Rejected(u16),
    Other(String),
}

/// 服务端关闭长连接时用的关闭码，顶号、服务端退出与注销登记都是它。
const REPLACED_CLOSE_CODE: u16 = 4000;

/// 长连接结束的原因。
enum Closed {
    Replaced,
    Other(String),
}

/// 加 ±10% 抖动。
fn jittered(duration: Duration) -> Duration {
    let random = getrandom::u32().unwrap_or(u32::MAX / 2) as f64 / u32::MAX as f64;
    duration.mul_f64(0.9 + random * 0.2)
}

fn tls_connector() -> TlsConnector {
    static CONFIG: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    let config = CONFIG.get_or_init(|| {
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("ring supports the default protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
        Arc::new(config)
    });
    TlsConnector::from(config.clone())
}

impl Relay {
    pub fn new(timing: RelayTiming) -> Arc<Relay> {
        Arc::new(Relay {
            timing,
            outgoing: Mutex::new(None),
            enrollment: Mutex::new(None),
            task: Mutex::new(None),
        })
    }

    /// 服务端给这台桌面端的 id；还没登记上时为 None。
    pub fn server_id(&self) -> Option<String> {
        self.enrollment
            .lock()
            .unwrap()
            .as_ref()
            .map(|enrollment| enrollment.server_id.clone())
    }

    /// 开始连接并保持；已经在运行时什么也不做。
    pub fn start(self: &Arc<Self>, host: Weak<dyn RelayHost>) {
        let mut task = self.task.lock().unwrap();
        if task.is_some() {
            return;
        }
        *task = Some(tokio::spawn(self.clone().run(host)));
    }

    /// 断开并停止重连。返回之前是否在运行。
    pub fn stop(&self) -> bool {
        let Some(task) = self.task.lock().unwrap().take() else {
            return false;
        };
        task.abort();
        *self.outgoing.lock().unwrap() = None;
        true
    }

    /// 发一帧；没连上时丢掉。
    pub fn send(&self, envelope: &ServerEnvelope) {
        if let Some(outgoing) = self.outgoing.lock().unwrap().as_ref() {
            let _ = outgoing.send(envelope.to_text());
        }
    }

    fn backoff(&self, failures: u32) -> Duration {
        let base = self
            .timing
            .initial_backoff
            .saturating_mul(2u32.saturating_pow(failures.saturating_sub(1)))
            .min(self.timing.max_backoff);
        jittered(base)
    }

    async fn run(self: Arc<Self>, weak: Weak<dyn RelayHost>) {
        let mut failures = 0;
        loop {
            if failures > 0 {
                tokio::time::sleep(self.backoff(failures)).await;
            }
            let Some(host) = weak.upgrade() else {
                return;
            };
            let Some(connection) = host.connection() else {
                return;
            };
            host.status(LinkStatus::Connecting);
            let key = format!("{}\u{0}{}", connection.base_url, connection.user_id);
            let enrolled = self
                .enrollment
                .lock()
                .unwrap()
                .as_ref()
                .filter(|enrollment| enrollment.key == key)
                .map(|enrollment| enrollment.server_id.clone());
            let server_id = match enrolled {
                Some(server_id) => server_id,
                None => match api::enroll(&host.http(), &connection, host.identity()).await {
                    Ok(server_id) => {
                        *self.enrollment.lock().unwrap() = Some(Enrollment {
                            key,
                            server_id: server_id.clone(),
                        });
                        server_id
                    }
                    Err(error) => {
                        tracing::warn!("remote-control: enroll failed: {error}");
                        host.status(LinkStatus::Errored);
                        failures += 1;
                        continue;
                    }
                },
            };
            match self.connect(&*host, &connection, &server_id).await {
                Ok(socket) => {
                    tracing::info!(
                        "remote-control: connected to {} as {server_id}",
                        connection.base_url
                    );
                    host.status(LinkStatus::Connected);
                    let opened = Instant::now();
                    let closed = self.serve(&*host, socket).await;
                    if opened.elapsed() >= self.timing.stable_after {
                        failures = 0;
                    }
                    match closed {
                        Closed::Replaced => {
                            tracing::warn!(
                                "remote-control: connection closed: {REPLACED_CLOSE_CODE} replaced"
                            );
                            // 也计入退避：服务端答得不准、一直说不在线时，不能退回高频重连
                            failures += 1;
                            drop(host);
                            if !self.wait_for_release(&weak, &server_id).await {
                                return;
                            }
                            continue;
                        }
                        Closed::Other(reason) => {
                            tracing::warn!("remote-control: connection closed: {reason}");
                        }
                    }
                }
                Err(Failure::Rejected(status)) => {
                    // 服务端已没有这条登记（被手机端注销等）：下次重连前重新登记
                    if status == 404 {
                        *self.enrollment.lock().unwrap() = None;
                    }
                    tracing::warn!(
                        "remote-control: connection error: the server rejected the handshake with HTTP {status}"
                    );
                }
                Err(Failure::Other(message)) => {
                    tracing::warn!("remote-control: connection error: {message}");
                }
            }
            host.status(LinkStatus::Errored);
            failures += 1;
        }
    }

    /// 收到 4000 后等连接让出来，返回该不该重连（false：宿主已释放或已退出登录）。
    /// 只查不连：重连会把对方顶掉，对方再重连又顶回来，手机端的流每次都被切断。
    async fn wait_for_release(&self, host: &Weak<dyn RelayHost>, server_id: &str) -> bool {
        let mut shown = None;
        loop {
            let Some(host) = host.upgrade() else {
                return false;
            };
            let Some(connection) = host.connection() else {
                return false;
            };
            // 第一次查不等：是服务端退出或注销登记时不显示「被接管」，也不多等
            let online = api::server_online(&host.http(), &connection, server_id).await;
            let (status, note) = match online {
                Ok(Some(true)) => (
                    LinkStatus::Replaced,
                    "another instance holds the connection".to_owned(),
                ),
                Ok(Some(false)) => return true,
                // 登记已被注销：同握手 404，下次重连前重新登记
                Ok(None) => {
                    *self.enrollment.lock().unwrap() = None;
                    return true;
                }
                Err(error) => (
                    LinkStatus::Errored,
                    format!("checking who holds the connection failed: {error}"),
                ),
            };
            // 可能一等几小时：状态变了才通知界面、写日志
            if shown != Some(status) {
                tracing::warn!("remote-control: {note}");
                host.status(status);
                shown = Some(status);
            }
            drop(host);
            tokio::time::sleep(jittered(self.timing.replaced_poll)).await;
        }
    }

    async fn connect(
        &self,
        host: &dyn RelayHost,
        connection: &FtaiConnection,
        server_id: &str,
    ) -> Result<tokio_tungstenite::WebSocketStream<Box<dyn Io>>, Failure> {
        let other = |error: &dyn std::fmt::Display| Failure::Other(error.to_string());
        let mut url = Url::parse(&format!(
            "{}/api/v1/desktop/remote/servers/ws",
            connection.base_url
        ))
        .map_err(|error| other(&error))?;
        let secure = url.scheme() == "https";
        url.set_scheme(if secure { "wss" } else { "ws" })
            .map_err(|()| Failure::Other(format!("cannot connect to {url}")))?;
        let identity = host.identity();
        let mut headers: Vec<(String, String)> = connection.headers.clone();
        headers.extend([
            ("x-ftai-server-id".into(), server_id.to_owned()),
            (
                "x-ftai-installation-id".into(),
                identity.installation_id.clone(),
            ),
            ("x-ftai-account-id".into(), connection.user_id.clone()),
            ("x-ftai-protocol-version".into(), PROTOCOL_VERSION.into()),
            (
                "x-ftai-name".into(),
                STANDARD.encode(identity.name.as_bytes()),
            ),
        ]);
        if let Some(cursor) = host.cursor() {
            headers.push(("x-ftai-subscribe-cursor".into(), cursor));
        }
        let handshake = async {
            let tunnel = host.tunnel(&url).await.map_err(|error| other(&error))?;
            dial(tunnel, &url, &headers, None).await
        };
        tokio::time::timeout(self.timing.connect_timeout, handshake)
            .await
            .unwrap_or_else(|_| Err(Failure::Other("the handshake timed out".into())))
    }

    /// 连着时收发帧与心跳，断开后返回原因。
    async fn serve(
        &self,
        host: &dyn RelayHost,
        socket: tokio_tungstenite::WebSocketStream<Box<dyn Io>>,
    ) -> Closed {
        let (mut write, mut read) = socket.split();
        let (sender, mut outgoing) = mpsc::unbounded_channel::<String>();
        *self.outgoing.lock().unwrap() = Some(sender);
        host.opened();
        let mut heartbeat =
            tokio::time::interval_at(Instant::now() + self.timing.ping, self.timing.ping);
        let mut last_pong = Instant::now();
        let closed = loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    if last_pong.elapsed() > self.timing.pong_timeout {
                        tracing::warn!("remote-control: no pong from the server, reconnecting");
                        break Closed::Other("no pong from the server".to_owned());
                    }
                    if let Err(error) = write.send(Message::Ping(Default::default())).await {
                        break Closed::Other(error.to_string());
                    }
                }
                frame = read.next() => match frame {
                    Some(Ok(Message::Text(text))) => match parse_client_envelope(&text) {
                        Some(envelope) => host.envelope(envelope),
                        None => tracing::warn!("remote-control: skipped a frame that is not an envelope"),
                    },
                    Some(Ok(Message::Pong(_))) => last_pong = Instant::now(),
                    Some(Ok(Message::Close(frame))) => {
                        break match frame {
                            Some(frame) if u16::from(frame.code) == REPLACED_CLOSE_CODE => Closed::Replaced,
                            frame => Closed::Other(frame.map_or_else(String::new, |frame| format!("{} {}", frame.code, frame.reason))),
                        };
                    }
                    Some(Ok(_)) => {}
                    Some(Err(error)) => break Closed::Other(error.to_string()),
                    None => break Closed::Other("the server closed the connection".to_owned()),
                },
                Some(text) = outgoing.recv() => {
                    if let Err(error) = write.send(Message::Text(text.into())).await {
                        break Closed::Other(error.to_string());
                    }
                }
            }
        };
        *self.outgoing.lock().unwrap() = None;
        closed
    }
}

/// 连上 `url`（`ws` 或 `wss`）的 WebSocket 并带上请求头：经代理隧道（`tunnel`，该走代理时出网插件给的），否则直连 TCP；
/// `wss` 时在上面自己做 TLS。长连接与控制端（[`crate::controller`]）共用；`config` 允许调用方按协议上限覆写默认帧长。
pub(crate) async fn dial(
    tunnel: Option<Box<dyn Io>>,
    url: &Url,
    headers: &[(String, String)],
    config: Option<WebSocketConfig>,
) -> Result<tokio_tungstenite::WebSocketStream<Box<dyn Io>>, Failure> {
    let other = |error: &dyn std::fmt::Display| Failure::Other(error.to_string());
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|error| other(&error))?;
    for (name, value) in headers {
        let name = tungstenite::http::HeaderName::try_from(name.as_str())
            .map_err(|error| other(&error))?;
        let value = HeaderValue::try_from(value.as_str()).map_err(|error| other(&error))?;
        request.headers_mut().insert(name, value);
    }
    let name = match url.host() {
        Some(Host::Domain(domain)) => domain.to_owned(),
        Some(Host::Ipv4(address)) => address.to_string(),
        Some(Host::Ipv6(address)) => address.to_string(),
        None => return Err(Failure::Other(format!("{url} has no host"))),
    };
    let stream: Box<dyn Io> = match tunnel {
        Some(tunnel) => tunnel,
        None => {
            let port = url.port_or_known_default().unwrap_or(80);
            Box::new(
                tokio::net::TcpStream::connect((name.as_str(), port))
                    .await
                    .map_err(|error| other(&error))?,
            )
        }
    };
    let stream: Box<dyn Io> = match url.scheme() == "wss" {
        true => {
            // 是 IP 地址时 rustls 不发 SNI（同 0.12）
            let server =
                rustls::pki_types::ServerName::try_from(name).map_err(|error| other(&error))?;
            Box::new(
                tls_connector()
                    .connect(server, stream)
                    .await
                    .map_err(|error| other(&error))?,
            )
        }
        false => stream,
    };
    match tokio_tungstenite::client_async_with_config(request, stream, config).await {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::Error::Http(response)) => {
            Err(Failure::Rejected(response.status().as_u16()))
        }
        Err(error) => Err(other(&error)),
    }
}

#[cfg(test)]
mod tests {
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::error::CapacityError;
    use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
    use url::Url;

    use super::dial;
    use crate::controller::controller_ws_config;

    /// 通过内存双向流验证 `dial` 的单帧上限行为：不依赖端口与真实网络。
    async fn roundtrip_frame(
        payload_bytes: usize,
        config: Option<WebSocketConfig>,
    ) -> Result<usize, tokio_tungstenite::tungstenite::Error> {
        let (client_io, server_io) = tokio::io::duplex(256 * 1024);
        let server_config = WebSocketConfig::default()
            .max_message_size(Some(payload_bytes + 1024))
            .max_frame_size(Some(payload_bytes + 1024));
        let server = tokio::spawn(async move {
            let mut ws =
                tokio_tungstenite::accept_async_with_config(server_io, Some(server_config))
                    .await
                    .expect("accept ws");
            let text = "x".repeat(payload_bytes);
            ws.send(Message::Text(text.into()))
                .await
                .expect("send large frame");
            let _ = ws.close(None).await;
        });

        let url = Url::parse("ws://127.0.0.1/api/v1/desktop/remote/servers/test/ws").unwrap();
        let mut client = dial(Some(Box::new(client_io)), &url, &[], config)
            .await
            .map_err(|_| panic!("dial failed"))
            .unwrap();
        let result = match client.next().await.expect("frame") {
            Ok(Message::Text(text)) => Ok(text.len()),
            Ok(other) => panic!("unexpected frame: {other:?}"),
            Err(error) => Err(error),
        };
        drop(client);
        let _ = server.await;
        result
    }

    #[tokio::test]
    async fn controller_ws_config_receives_frames_larger_than_default_16_mib() {
        // 超过 tungstenite 默认 16 MiB 单帧上限，模拟中转重组后的长会话历史消息。
        let payload_bytes = 17 * 1024 * 1024;
        let received = roundtrip_frame(payload_bytes, Some(controller_ws_config()))
            .await
            .expect("controller config should accept >16 MiB frame");
        assert_eq!(received, payload_bytes);
    }

    #[tokio::test]
    async fn default_dial_keeps_16_mib_frame_limit_for_chunked_relay_link() {
        let payload_bytes = 17 * 1024 * 1024;
        let err = roundtrip_frame(payload_bytes, None)
            .await
            .expect_err("default config should reject >16 MiB frame");
        assert!(matches!(
            err,
            tokio_tungstenite::tungstenite::Error::Capacity(CapacityError::MessageTooLong { .. })
        ));
    }
}
