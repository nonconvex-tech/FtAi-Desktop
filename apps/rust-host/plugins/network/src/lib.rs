//! 出网代理（服务 `ftaiNetwork`，宿主协议方法 `ftaiNetwork.*`），照 0.12 的 `@ftai/plugin-network`：
//!
//! - **设置新旧共用**（[`config`]）：`$FTAI_HOME/desktop/fetch-proxy.json` 与钥匙串里的密码（凭据引用
//!   `FTAI_FETCH_PROXY_PASSWORD`，凭据插件把它映射到旧版的条目），格式与条目不变。
//! - **生效代理**（[`resolve`]、[`system`]）：关闭 / 手动 / 跟随系统（先环境变量，再系统设置）。跟随系统且读的是系统设置时
//!   定期重读，变了才重建。
//! - **出网客户端**（[`client`]）：宿主里要出网的插件从 [`FtaiNetwork::client`] 取按当前代理配好的客户端，每次请求现取；
//!   命令行子进程不受影响，照旧用用户自己的环境变量。
//! - **隧道**（[`tunnel`]）：HTTP 客户端之外自己握手的连接经 [`FtaiNetwork::tunnel`] 走同一份代理；宿主进程之外的
//!   （TS 插件进程）经本机隧道代理（[`local_proxy`]）。
//! - **宿主协议**：读设置、整份覆盖保存、测试连接（[`probe`]）；错误给稳定的错误码 `ftai-network/*`，由界面翻译。

pub mod change;
pub mod client;
pub mod config;
pub mod local_proxy;
pub mod no_proxy;
pub mod probe;
pub mod resolve;
pub mod system;
pub mod tunnel;
pub mod types;

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_remote::{REMOTE, RemoteError};
use serde::Deserialize;
use url::Url;

use crate::config::{
    PasswordAction, ProxyConfig, prepare_config, read_proxy_config, write_proxy_config,
};
use crate::local_proxy::{LocalProxy, LocalTunnel};
use crate::resolve::{
    EnvReader, ProxyEntry, ProxyPlan, display_address, needs_system_proxy, plan_summary,
    resolve_proxy_plan, route_for, route_summary,
};
use crate::system::{SystemProxy, read_system_proxy};
use crate::tunnel::{TunnelStream, open_tunnel};
use crate::types::{ProbeResult, ProxyConfigInput, ProxyConfigView, ResolvedProxyView};

/// 出网代理服务。名字沿用 0.12 的 `ctx.ftaiNetwork`。
pub const FTAI_NETWORK: ServiceKey<FtaiNetwork> = ServiceKey::new("ftaiNetwork");

const DEFAULT_PASSWORD_REF: &str = "FTAI_FETCH_PROXY_PASSWORD";
const DEFAULT_SYSTEM_POLL: Duration = Duration::from_secs(15);
const NETWORK_CHANGE_CHANNEL_CAPACITY: usize = 16;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// 设置文件，组合里是 `$FTAI_HOME/desktop/fetch-proxy.json`（开发版 `fetch-proxy-dev.json`，同旧版）。
    pub config_path: PathBuf,
    /// 代理密码的凭据引用；默认 `FTAI_FETCH_PROXY_PASSWORD`。
    #[serde(default)]
    pub password_ref: Option<String>,
    /// 跟随系统设置时重读系统代理的间隔；默认 15 秒。
    #[serde(default)]
    pub system_poll_ms: Option<u64>,
    /// 操作系统网络变化事件的防抖窗口（毫秒）；默认 2000 毫秒。
    #[serde(default)]
    pub network_change_debounce_ms: Option<u64>,
    /// 是否启用操作系统网络变化监听；默认开启（测试可关闭后手动触发）。
    #[serde(default)]
    pub watch_network_changes: Option<bool>,
}

/// 插件：等凭据服务与宿主协议就绪，装好第一份代理后提供 [`FTAI_NETWORK`] 并登记宿主协议方法。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("network", |ctx: Context, config: Config| async move {
        let credentials = ctx
            .get(CREDENTIALS)
            .ok_or_else(|| anyhow::anyhow!("credentials is not provided"))?;
        let poll = config
            .system_poll_ms
            .map_or(DEFAULT_SYSTEM_POLL, Duration::from_millis);
        let debounce = config
            .network_change_debounce_ms
            .map_or(change::DEFAULT_DEBOUNCE, Duration::from_millis);
        let watch_changes = config.watch_network_changes.unwrap_or(true);
        let network = Arc::new(FtaiNetwork::new(config, credentials, launch_environment())?);
        // 第一份代理装好再提供服务：依赖它的插件拿到的从一开始就是按设置出网的客户端
        network.reload_queued().await?;
        // 本机隧道代理随插件停用关掉，连同进行中的隧道
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        ctx.spawn(network.local.clone().serve(listener)?);
        ctx.provide(FTAI_NETWORK, network.clone())?;
        register_remote(&ctx, &network)?;
        if watch_changes {
            let (raw_changes, guard) = change::start_watcher();
            // 随插件作用域撤销释放系统监听句柄，避免宿主停用插件时残留后台线程或系统回调。
            ctx.effect(move || drop(guard));
            let changed = network.clone();
            ctx.spawn(async move {
                change::debounce_events(raw_changes, debounce, move || {
                    let changed = changed.clone();
                    async move {
                        if changed.follows_system_settings()
                            && let Err(error) = changed.reload_queued().await
                        {
                            tracing::warn!(
                                "ftai-network: reloading the system proxy on network change failed: {error:#}"
                            );
                        }
                        tracing::info!("ftai-network: OS network change detected");
                        changed.notify_network_change();
                    }
                })
                .await;
            });
        }
        let polled = network.clone();
        ctx.spawn(async move {
            loop {
                tokio::time::sleep(poll).await;
                if polled.follows_system_settings()
                    && let Err(error) = polled.reload_queued().await
                {
                    tracing::warn!("ftai-network: reloading the system proxy failed: {error:#}");
                }
            }
        });
        Ok(())
    })
    .inject(&[CREDENTIALS.name(), REMOTE.name()])
}

/// 启动时的环境变量快照（同 0.12 用启动环境，不读运行中被改写的进程环境）。
fn launch_environment() -> EnvReader {
    let snapshot: HashMap<String, String> = std::env::vars().collect();
    Arc::new(move |name| snapshot.get(name).cloned())
}

fn register_remote(ctx: &Context, network: &Arc<FtaiNetwork>) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    let handle = network.clone();
    remote.call(ctx, "ftaiNetwork.config", move |(): ()| {
        let network = handle.clone();
        async move { network.config().await.map_err(RemoteError::from) }
    })?;
    let handle = network.clone();
    remote.call(
        ctx,
        "ftaiNetwork.setConfig",
        move |input: ProxyConfigInput| {
            let network = handle.clone();
            async move { network.set_config(input).await }
        },
    )?;
    let handle = network.clone();
    remote.call(ctx, "ftaiNetwork.probe", move |params: ProbeParams| {
        let network = handle.clone();
        async move { network.probe(&params.origin).await }
    })?;
    Ok(())
}

#[derive(Deserialize)]
struct ProbeParams {
    origin: String,
}

/// 推导代理用到的全部输入；与上次相同就不重建客户端（定期重读系统设置时大多没变）。
#[derive(Clone, PartialEq)]
struct Inputs {
    config: ProxyConfig,
    system: SystemProxy,
    password: Option<String>,
}

struct Installed {
    inputs: Inputs,
    plan: ProxyPlan,
    client: reqwest::Client,
    no_redirect: reqwest::Client,
}

pub struct FtaiNetwork {
    config_path: PathBuf,
    password_ref: CredentialRef,
    credentials: Arc<dyn CredentialProvider>,
    env: EnvReader,
    installed: Mutex<Installed>,
    /// 上一次记进日志的生效代理，变了才再记一条。
    logged: Mutex<Option<String>>,
    /// 读设置、保存、重建串行：两次保存不交错，重建不与保存抢。
    queue: tokio::sync::Mutex<()>,
    /// 插件开始服务时在回环地址上监听；直接 [`FtaiNetwork::new`] 出来的没有。
    local: Arc<LocalProxy>,
    /// 操作系统网络变化广播通道：防抖后的系统级 network change 事件通知给订阅者（如断网失败对话自动重试）。
    changes: tokio::sync::broadcast::Sender<()>,
}

impl FtaiNetwork {
    /// 先按默认设置（跟随系统、还没读系统设置）建好；插件在提供服务之前重读一次，装好第一份代理。
    pub fn new(
        config: Config,
        credentials: Arc<dyn CredentialProvider>,
        env: EnvReader,
    ) -> anyhow::Result<FtaiNetwork> {
        let password_ref = CredentialRef::new(
            config
                .password_ref
                .unwrap_or_else(|| DEFAULT_PASSWORD_REF.to_owned()),
        )?;
        let inputs = Inputs {
            config: ProxyConfig::default(),
            system: SystemProxy::default(),
            password: None,
        };
        // 这一份也由输入推导：重读到同样的输入时不重建，所以默认设置下环境变量里的代理要从这里就算进去
        let plan = resolve_proxy_plan(&inputs.config, &env, &inputs.system, None);
        let (changes, _) = tokio::sync::broadcast::channel(NETWORK_CHANGE_CHANNEL_CAPACITY);
        Ok(FtaiNetwork {
            config_path: config.config_path,
            password_ref,
            credentials,
            env,
            installed: Mutex::new(Installed {
                inputs,
                client: client::build_client(&plan)?,
                no_redirect: client::build_probe_client(&plan)?,
                plan,
            }),
            logged: Mutex::new(None),
            queue: tokio::sync::Mutex::new(()),
            local: Arc::default(),
            changes,
        })
    }

    /// 订阅操作系统网络变化事件（已做防抖，仅在网络存在活动路由时触发）。
    pub fn subscribe_network_change(&self) -> tokio::sync::broadcast::Receiver<()> {
        self.changes.subscribe()
    }

    /// 主动广播一次网络变化事件（由系统监听回调触发，亦供测试确定性注入）。
    pub fn notify_network_change(&self) {
        let _ = self.changes.send(());
    }

    /// 当前按代理配好的 HTTP 客户端。每次请求现取：设置变了，下一次请求就用新的。
    pub fn client(&self) -> reqwest::Client {
        self.installed.lock().unwrap().client.clone()
    }

    /// 同 [`FtaiNetwork::client`]，但不跟随跳转：带登录令牌的请求用它，自定义的登录头在跨站跳转时不会被剥掉，
    /// 跟过去就把令牌交给了别处（同 0.12 的 `redirect: 'error'`，由调用方把跳转当作失败）。
    pub fn no_redirect_client(&self) -> reqwest::Client {
        self.installed.lock().unwrap().no_redirect.clone()
    }

    /// 这个地址按当前设置经哪个代理出网（代理地址，可能带环境变量里写的凭据，不要打进日志）；直连时为 None。
    /// 派生的网页抓取据此决定由代理解析域名，还是自己解析、校验并钉住地址。
    pub fn route_for(&self, url: &Url) -> Option<String> {
        route_for(&self.installed.lock().unwrap().plan, url).map(|entry| entry.url.clone())
    }

    /// 这个地址按当前设置怎么出网，给日志看：`direct`，或代理的 `host:port` 与来源（不带凭据）。
    pub fn route_summary(&self, url: &Url) -> String {
        route_summary(&self.installed.lock().unwrap().plan, url)
    }

    /// 按当前设置给 HTTP 客户端之外的连接出网：该走代理时经它打一条到目标的 CONNECT 隧道，直连时为 None（调用方自己连）。
    /// `ws:` / `wss:` 按 `http:` / `https:` 选代理与默认端口。代理不可达、超时或拒绝时报错。
    pub async fn tunnel(&self, url: &Url) -> anyhow::Result<Option<Box<dyn TunnelStream>>> {
        let Some((entry, target)) = self.tunnel_route(url)? else {
            return Ok(None);
        };
        Ok(Some(open_tunnel(&entry, &target).await?))
    }

    /// 同 [`FtaiNetwork::tunnel`]，给宿主进程之外的连接：该走代理时发一张本机隧道代理的票（见 [`local_proxy`]），
    /// 直连时为 None。代理按领票时的设置选定。
    pub fn local_tunnel(&self, url: &Url) -> anyhow::Result<Option<LocalTunnel>> {
        let Some((entry, target)) = self.tunnel_route(url)? else {
            return Ok(None);
        };
        self.local.issue(target, entry).map(Some)
    }

    /// 按当前设置这个地址经哪个代理、CONNECT 到哪里（`host:port`）；直连时为 None。
    /// `ws:` / `wss:` 按 `http:` / `https:` 选代理与默认端口。
    fn tunnel_route(&self, url: &Url) -> anyhow::Result<Option<(ProxyEntry, String)>> {
        let target = match url.scheme() {
            "ws" => Url::parse(&format!("http{}", &url.as_str()[2..]))?,
            "wss" => Url::parse(&format!("https{}", &url.as_str()[3..]))?,
            _ => url.clone(),
        };
        let Some(entry) = route_for(&self.installed.lock().unwrap().plan, &target).cloned() else {
            return Ok(None);
        };
        let host = target
            .host_str()
            .ok_or_else(|| anyhow::anyhow!("tunnel target has no host"))?;
        let port = no_proxy::effective_port(&target);
        Ok(Some((entry, format!("{host}:{port}"))))
    }

    fn follows_system_settings(&self) -> bool {
        needs_system_proxy(&self.installed.lock().unwrap().inputs.config, &self.env)
    }

    /// 密码读不了时按没有密码处理（同旧版），不反复打扰。
    async fn read_password(&self) -> Option<String> {
        match self.credentials.resolve(&self.password_ref).await {
            Ok(resolved) => resolved.map(|resolved| resolved.value),
            Err(error) => {
                tracing::warn!("ftai-network: reading the proxy password failed: {error:#}");
                None
            }
        }
    }

    async fn reload_queued(&self) -> anyhow::Result<()> {
        let _queued = self.queue.lock().await;
        self.reload().await
    }

    /// 重读设置（及按需的密码、系统设置），推导出的代理变了才重建客户端。调用方持有队列。
    async fn reload(&self) -> anyhow::Result<()> {
        let config = read_proxy_config(&self.config_path);
        let password = if config.mode == types::ProxyMode::Manual && config.username.is_some() {
            self.read_password().await
        } else {
            None
        };
        let system = if needs_system_proxy(&config, &self.env) {
            read_system_proxy().await.unwrap_or_else(|error| {
                tracing::warn!("ftai-network: reading the system proxy failed: {error:#}");
                SystemProxy::default()
            })
        } else {
            SystemProxy::default()
        };
        let inputs = Inputs {
            config,
            system,
            password,
        };
        if self.installed.lock().unwrap().inputs != inputs {
            let plan = resolve_proxy_plan(
                &inputs.config,
                &self.env,
                &inputs.system,
                inputs.password.as_deref(),
            );
            let client = client::build_client(&plan)?;
            let no_redirect = client::build_probe_client(&plan)?;
            *self.installed.lock().unwrap() = Installed {
                inputs,
                plan,
                client,
                no_redirect,
            };
        }
        self.log_plan();
        Ok(())
    }

    /// 生效的代理第一次装好（启动时）与之后每次变化各记一条日志：出网失败的反馈靠它看出当时经哪条代理。
    fn log_plan(&self) {
        let summary = {
            let installed = self.installed.lock().unwrap();
            plan_summary(installed.inputs.config.mode, &installed.plan)
        };
        let mut logged = self.logged.lock().unwrap();
        if logged.as_deref() != Some(summary.as_str()) {
            tracing::info!("ftai-network: proxy in effect: {summary}");
            *logged = Some(summary);
        }
    }

    async fn view(&self) -> ProxyConfigView {
        let has_password = self.read_password().await.is_some();
        let installed = self.installed.lock().unwrap();
        let (config, plan) = (&installed.inputs.config, &installed.plan);
        ProxyConfigView {
            mode: config.mode,
            url: config.url.clone(),
            username: config.username.clone(),
            no_proxy: config.no_proxy.clone(),
            has_password,
            system_uses_pac: plan.pac,
            socks_unsupported: plan.socks,
            resolved: plan
                .entries
                .iter()
                .map(|entry| ResolvedProxyView {
                    address: display_address(&entry.url),
                    source: entry.source,
                    scope: entry.scope,
                })
                .collect(),
        }
    }

    /// 当前设置与按它生效的代理（重读一次，系统设置刚改过也能看到）。
    pub async fn config(&self) -> anyhow::Result<ProxyConfigView> {
        let _queued = self.queue.lock().await;
        self.reload().await?;
        Ok(self.view().await)
    }

    /// 整份覆盖保存设置，立即生效。手动那组字段在其他模式下也原样保留。
    pub async fn set_config(
        &self,
        input: ProxyConfigInput,
    ) -> Result<ProxyConfigView, RemoteError> {
        let _queued = self.queue.lock().await;
        let (config, password) = prepare_config(&input).map_err(|error| {
            RemoteError::new(
                format!("ftai-network/{}", error.code()),
                format!("invalid proxy setting: {}", error.code()),
            )
        })?;
        let saved = match password {
            PasswordAction::Keep => Ok(()),
            PasswordAction::Set(value) => self.credentials.set(&self.password_ref, &value).await,
            PasswordAction::Clear => self.credentials.unset(&self.password_ref).await,
        };
        saved.map_err(|error| {
            RemoteError::new(
                "ftai-network/credentials-failed",
                format!("cannot save the proxy password: {error:#}"),
            )
        })?;
        write_proxy_config(&self.config_path, &config).map_err(|error| {
            RemoteError::new(
                "ftai-network/save-failed",
                format!("cannot save the proxy setting: {error:#}"),
            )
        })?;
        self.reload().await?;
        Ok(self.view().await)
    }

    /// 按当前生效的代理请求一次目标地址。目标不是 http / https 地址时给 `ftai-network/invalid-origin`。
    pub async fn probe(&self, origin: &str) -> Result<ProbeResult, RemoteError> {
        let invalid = || RemoteError::new("ftai-network/invalid-origin", "invalid probe target");
        let target = Url::parse(origin.trim()).map_err(|_| invalid())?;
        if !matches!(target.scheme(), "http" | "https") {
            return Err(invalid());
        }
        let (plan, client) = {
            let installed = self.installed.lock().unwrap();
            (
                installed.plan.clone(),
                client::build_probe_client(&installed.plan),
            )
        };
        let client = client?;
        let route = route_for(&plan, &target);
        Ok(probe::probe(&target, &client, route, probe::PROBE_TIMEOUT).await)
    }
}
