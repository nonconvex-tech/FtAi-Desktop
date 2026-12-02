//! 服务层与本机假代理（由 0.12 的 `packages/plugins/network/tests/service.test.ts` 翻译）：环境变量里的代理从启动起生效；
//! 不合法的设置被拒；自己握手的连接经 CONNECT 隧道，凭据只进 CONNECT 请求头；测试连接的各个结论。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use ftai_framework::{App, PluginStatus};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_network::client::build_probe_client;
use ftai_plugin_network::probe::probe;
use ftai_plugin_network::resolve::{ProxyEntry, ProxyPlan, route_for};
use ftai_plugin_network::types::{
    ProbeResult, ProbeVerdict, ProxyConfigInput, ProxyMode, ProxyScope, ProxySource,
};
use ftai_plugin_network::{Config, FTAI_NETWORK, FtaiNetwork};
use ftai_remote::{REMOTE, Remote};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

#[derive(Debug, Clone, PartialEq)]
struct Seen {
    url: String,
    auth: Option<String>,
}

/// 读一个请求头：请求行与 Proxy-Authorization。
async fn read_head(stream: &mut TcpStream) -> Option<(String, Option<String>)> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if stream.read(&mut byte).await.ok()? == 0 {
            return None;
        }
        head.push(byte[0]);
    }
    let text = String::from_utf8_lossy(&head).into_owned();
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?.to_owned();
    let auth = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("proxy-authorization")
            .then(|| value.trim().to_owned())
    });
    Some((request_line, auth))
}

fn basic(credentials: &str) -> String {
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(credentials)
    )
}

/// 假的 HTTP 代理：普通请求记下地址与凭据后回 `via-proxy`（要求的凭据对不上时回 407）；CONNECT 一律回 407。
async fn spawn_proxy(required_auth: Option<String>) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let recorder = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let (seen, required_auth) = (recorder.clone(), required_auth.clone());
            tokio::spawn(async move {
                let Some((line, auth)) = read_head(&mut stream).await else {
                    return;
                };
                let mut parts = line.split(' ');
                let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
                if method == "CONNECT" {
                    seen.lock().unwrap().push(Seen {
                        url: format!("CONNECT {target}"),
                        auth,
                    });
                    let _ = stream
                        .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\n\r\n")
                        .await;
                    return;
                }
                seen.lock().unwrap().push(Seen {
                    url: target.to_owned(),
                    auth: auth.clone(),
                });
                let response: &[u8] = if required_auth.is_some() && auth != required_auth {
                    b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nvia-proxy"
                };
                let _ = stream.write_all(response).await;
            });
        }
    });
    (url, seen)
}

/// 直连的目标：回 `direct`。
async fn spawn_origin() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://127.0.0.1:{}/page",
        listener.local_addr().unwrap().port()
    );
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            tokio::spawn(async move {
                if read_head(&mut stream).await.is_some() {
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndirect")
                        .await;
                }
            });
        }
    });
    url
}

/// 一个已经关掉的端口。
async fn closed_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    listener.local_addr().unwrap().port()
}

struct Harness {
    _dir: tempfile::TempDir,
    _app: App,
    network: Arc<FtaiNetwork>,
}

async fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("desktop").join("fetch-proxy.json");
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote).unwrap();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: dir.path().into(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context().provide(CREDENTIALS, credentials).unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.compose(&[("network", serde_json::json!({ "configPath": config_path }))])
        .unwrap();
    assert_eq!(app.settled("network").await.unwrap(), PluginStatus::Active);
    let network = app.context().get(FTAI_NETWORK).unwrap();
    Harness {
        _dir: dir,
        _app: app,
        network,
    }
}

fn manual(
    url: &str,
    username: Option<&str>,
    password: Option<&str>,
    no_proxy: &str,
) -> ProxyConfigInput {
    ProxyConfigInput {
        mode: ProxyMode::Manual,
        url: Some(url.to_owned()),
        username: username.map(str::to_owned),
        no_proxy: no_proxy.to_owned(),
        password: password.map(str::to_owned),
    }
}

fn url(text: &str) -> Url {
    Url::parse(text).unwrap()
}

async fn get_text(network: &FtaiNetwork, target: &str) -> String {
    network
        .client()
        .get(target)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
}

// 从没保存过设置（默认跟随系统）时，环境变量里的代理从启动起就生效
#[tokio::test]
async fn environment_proxies_apply_before_any_setting_is_saved() {
    let (proxy_url, seen) = spawn_proxy(None).await;
    let dir = tempfile::tempdir().unwrap();
    let app = App::new();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: dir.path().into(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    let variable = proxy_url.clone();
    let network = FtaiNetwork::new(
        Config {
            config_path: dir.path().join("desktop").join("fetch-proxy.json"),
            password_ref: None,
            system_poll_ms: None,
            network_change_debounce_ms: None,
            watch_network_changes: Some(false),
        },
        credentials,
        Arc::new(move |name| (name == "HTTP_PROXY").then(|| variable.clone())),
    )
    .unwrap();
    // 同插件启动时的第一次重读
    let view = network.config().await.unwrap();
    assert_eq!(view.mode, ProxyMode::System);
    assert_eq!(view.resolved.len(), 1);
    assert_eq!(
        view.resolved[0].address.as_deref(),
        Some(&proxy_url["http://".len()..])
    );
    assert_eq!(view.resolved[0].source, ProxySource::Env);
    assert_eq!(view.resolved[0].scope, ProxyScope::Http);
    assert_eq!(
        get_text(&network, "http://origin.test/hello").await,
        "via-proxy"
    );
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn invalid_settings_are_rejected_and_the_saved_ones_stay() {
    let (proxy_url, _) = spawn_proxy(None).await;
    let harness = harness().await;
    harness
        .network
        .set_config(manual(&proxy_url, None, None, ""))
        .await
        .unwrap();
    let error = harness
        .network
        .set_config(manual("socks5://127.0.0.1:1080", None, None, ""))
        .await
        .unwrap_err();
    assert_eq!(error.code, "ftai-network/unsupported-scheme");
    let error = harness
        .network
        .set_config(manual(&proxy_url, Some("a:b"), None, ""))
        .await
        .unwrap_err();
    assert_eq!(error.code, "ftai-network/invalid-username");
    assert_eq!(
        harness.network.config().await.unwrap().url,
        Some(format!("{proxy_url}/"))
    );
    let error = harness
        .network
        .probe("ftp://example.com")
        .await
        .unwrap_err();
    assert_eq!(error.code, "ftai-network/invalid-origin");
}

/// 回声服务，返回端口。
async fn spawn_echo() -> u16 {
    let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let echo_port = echo.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = echo.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let (mut reader, mut writer) = stream.split();
                let _ = tokio::io::copy(&mut reader, &mut writer).await;
            });
        }
    });
    echo_port
}

/// 要 `alice:secret` 的假代理：不管 CONNECT 的是谁都接到 `echo_port` 上，并记下请求的目标。返回端口与记下的目标。
async fn spawn_connect_proxy(echo_port: u16) -> (u16, Arc<Mutex<Vec<String>>>) {
    let tunnels: Arc<Mutex<Vec<String>>> = Arc::default();
    let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = proxy.local_addr().unwrap().port();
    let recorder = tunnels.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut client, _)) = proxy.accept().await else {
                return;
            };
            let recorder = recorder.clone();
            tokio::spawn(async move {
                let Some((line, auth)) = read_head(&mut client).await else {
                    return;
                };
                recorder
                    .lock()
                    .unwrap()
                    .push(line.split(' ').nth(1).unwrap_or("").to_owned());
                if auth != Some(basic("alice:secret")) {
                    let _ = client
                        .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                        .await;
                    return;
                }
                let mut upstream = TcpStream::connect(("127.0.0.1", echo_port)).await.unwrap();
                client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await
                    .unwrap();
                let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            });
        }
    });
    (proxy_port, tunnels)
}

#[tokio::test]
async fn tunnels_go_through_connect_with_credentials_only_in_the_connect_header() {
    let (proxy_port, tunnels) = spawn_connect_proxy(spawn_echo().await).await;
    let harness = harness().await;
    let proxy_url = format!("http://127.0.0.1:{proxy_port}");
    harness
        .network
        .set_config(manual(
            &proxy_url,
            Some("alice"),
            Some("secret"),
            "bypass.test",
        ))
        .await
        .unwrap();
    let mut socket = harness
        .network
        .tunnel(&url("wss://quotes.test/stream"))
        .await
        .unwrap()
        .unwrap();
    socket.write_all(b"ping").await.unwrap();
    let mut echoed = [0u8; 4];
    socket.read_exact(&mut echoed).await.unwrap();
    assert_eq!(&echoed, b"ping");
    drop(socket);
    drop(
        harness
            .network
            .tunnel(&url("ws://quotes.test:8080/"))
            .await
            .unwrap(),
    );
    assert_eq!(
        *tunnels.lock().unwrap(),
        ["quotes.test:443", "quotes.test:8080"]
    );

    assert!(
        harness
            .network
            .tunnel(&url("wss://127.0.0.1:9/"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        harness
            .network
            .tunnel(&url("wss://www.bypass.test/"))
            .await
            .unwrap()
            .is_none()
    );

    harness
        .network
        .set_config(manual(&proxy_url, Some("alice"), Some("wrong"), ""))
        .await
        .unwrap();
    let error = harness
        .network
        .tunnel(&url("wss://quotes.test/"))
        .await
        .err()
        .unwrap();
    assert!(error.to_string().contains("HTTP 407"), "{error}");
}

fn plan_through(proxy: &str, source: ProxySource) -> ProxyPlan {
    ProxyPlan {
        entries: vec![ProxyEntry {
            url: proxy.to_owned(),
            scope: ProxyScope::Both,
            source,
            auth: None,
        }],
        ..ProxyPlan::default()
    }
}

async fn probe_with(plan: &ProxyPlan, target: &str, timeout: Duration) -> ProbeResult {
    let target = url(target);
    let client = build_probe_client(plan).unwrap();
    probe(&target, &client, route_for(plan, &target), timeout).await
}

#[tokio::test]
async fn probe_direct_reachable_or_target_unreachable() {
    let origin_url = spawn_origin().await;
    let direct = ProxyPlan::default();
    assert_eq!(
        probe_with(&direct, &origin_url, Duration::from_secs(10))
            .await
            .verdict,
        ProbeVerdict::Reachable
    );
    let port = closed_port().await;
    assert_eq!(
        probe_with(
            &direct,
            &format!("http://127.0.0.1:{port}/"),
            Duration::from_secs(10)
        )
        .await,
        ProbeResult {
            verdict: ProbeVerdict::TargetUnreachable,
            proxy: None,
            source: None,
            proxy_related: false
        }
    );
}

#[tokio::test]
async fn probe_through_proxy_reports_auth_failure_and_unreachable_proxy() {
    let (proxy_url, _) = spawn_proxy(Some("Basic nobody".into())).await;
    let plan = plan_through(&proxy_url, ProxySource::Manual);
    assert_eq!(
        probe_with(&plan, "http://origin.test/", Duration::from_secs(10)).await,
        ProbeResult {
            verdict: ProbeVerdict::ProxyAuthFailed,
            proxy: Some(proxy_url["http://".len()..].to_owned()),
            source: Some(ProxySource::Manual),
            proxy_related: true
        }
    );
    // https 目标经 CONNECT 隧道，代理回 407 也认
    assert_eq!(
        probe_with(&plan, "https://origin.test/", Duration::from_secs(10))
            .await
            .verdict,
        ProbeVerdict::ProxyAuthFailed
    );

    let port = closed_port().await;
    let dead = plan_through(&format!("http://127.0.0.1:{port}"), ProxySource::Env);
    assert_eq!(
        probe_with(&dead, "http://origin.test/", Duration::from_secs(10)).await,
        ProbeResult {
            verdict: ProbeVerdict::ProxyUnreachable,
            proxy: Some(format!("127.0.0.1:{port}")),
            source: Some(ProxySource::Env),
            proxy_related: true
        }
    );
}

#[tokio::test]
async fn probe_times_out_when_the_target_never_answers() {
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = silent.local_addr().unwrap().port();
    let held: Arc<Mutex<Vec<TcpStream>>> = Arc::default();
    let holder = held.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = silent.accept().await {
            holder.lock().unwrap().push(stream);
        }
    });
    assert_eq!(
        probe_with(
            &ProxyPlan::default(),
            &format!("http://127.0.0.1:{port}/"),
            Duration::from_millis(200)
        )
        .await
        .verdict,
        ProbeVerdict::Timeout
    );
}
