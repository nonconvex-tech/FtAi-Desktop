//! Magpie 本机网关。只在用户配置提供方时探测，不启动应用，也不读取或保存上游账号。

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use ftai_ext::ModelApi;
use ftai_remote::RemoteError;
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;
use tokio::io::AsyncReadExt;

use crate::discovery;

/// 回环网关用这个公开标识归集 FtAi 的用量。它不是用户的 API Key。
pub const CLIENT: &str = "magpie-ftai";
const DEFAULT_PORT: u16 = 3425;

#[derive(Serialize)]
pub struct Gateway {
    port: u16,
    version: String,
}

fn config_dir() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::home_dir().map(|home| home.join(".config")))
        .map(|dir| dir.join("magpie"))
}

async fn read_config(path: PathBuf) -> Option<Value> {
    let file = tokio::fs::File::open(path).await.ok()?;
    if !file.metadata().await.ok()?.is_file() {
        return None;
    }
    let mut data = Vec::new();
    file.take(1024 * 1024).read_to_end(&mut data).await.ok()?;
    serde_json::from_slice(&data).ok()
}

fn candidates(running: Option<&Value>, settings: Option<&Value>) -> Vec<u16> {
    // gateway.json 可能已经过期，settings.json 也可能与启动参数不同。只取端口，绝不跟随文件中的主机名。
    let active = running
        .and_then(|v| v["addr"].as_str()?.parse::<SocketAddr>().ok())
        .map(|addr| addr.port());
    let configured = settings.and_then(|v| u16::try_from(v["port"].as_u64()?).ok());
    let mut ports = Vec::new();
    for port in [active, configured, Some(DEFAULT_PORT)]
        .into_iter()
        .flatten()
    {
        if port != 0 && !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports
}

/// 发现、保存和从磁盘加载共用同一条地址约束，手工编辑配置也不能把预设转到外站。
pub fn port(base: &str) -> Result<u16, String> {
    base.strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.strip_suffix("/v1"))
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p > 0 && base == format!("http://127.0.0.1:{p}/v1"))
        .ok_or_else(|| "invalid local Magpie endpoint".to_owned())
}

pub fn validate(endpoints: &[(ModelApi, String)]) -> Result<u16, String> {
    let Some((ModelApi::OpenaiCompletions, primary)) = endpoints.first() else {
        return Err("Magpie needs a Chat Completions endpoint".into());
    };
    let port = port(primary)?;
    for (api, base) in endpoints {
        let suffix = match api {
            ModelApi::OpenaiCompletions | ModelApi::OpenaiResponses => "/v1",
            ModelApi::AnthropicMessages => "",
            ModelApi::GoogleGenerativeAi => return Err("unsupported Magpie protocol".into()),
        };
        if *base != format!("http://127.0.0.1:{port}{suffix}") {
            return Err("Magpie endpoints must use the same local gateway".into());
        }
    }
    Ok(port)
}

fn client() -> Result<Client, RemoteError> {
    ftai_tls::http_client()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(RemoteError::internal)
}

fn offline() -> RemoteError {
    RemoteError::new(
        "providers/magpie-offline",
        "Could not reach the local Magpie gateway",
    )
}

async fn hello(http: &Client, port: u16) -> Result<Gateway, RemoteError> {
    let url = format!("http://127.0.0.1:{port}/api/hello");
    let response = http
        .get(&url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .map_err(|_| offline())?;
    let wrong_service = || {
        RemoteError::new(
            "providers/not-magpie",
            "The service did not identify itself as Magpie",
        )
    };
    let info = discovery::read_response(response, &url)
        .await
        .map_err(|_| wrong_service())?;
    if info["name"] != "magpie" {
        return Err(wrong_service());
    }
    Ok(Gateway {
        port,
        version: info["version"].as_str().unwrap_or_default().to_owned(),
    })
}

pub async fn detect() -> Result<Gateway, RemoteError> {
    let (running, settings) = match config_dir() {
        Some(dir) => tokio::join!(
            read_config(dir.join("gateway.json")),
            read_config(dir.join("settings.json"))
        ),
        None => (None, None),
    };
    let http = client()?;
    let mut first_error = None;
    for port in candidates(running.as_ref(), settings.as_ref()) {
        match hello(&http, port).await {
            Ok(gateway) => return Ok(gateway),
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    Err(first_error.unwrap_or_else(offline))
}

/// 手工添加模型可以绕过目录发现，首次保存或换端口时仍需确认网关。
pub async fn confirm(base: &str) -> Result<(), RemoteError> {
    hello(&client()?, port(base).map_err(crate::rejected)?).await?;
    Ok(())
}

pub async fn discover(base: &str) -> Result<Vec<crate::profile::ProviderModel>, RemoteError> {
    let http = client()?;
    // 包括手动修改端口、重新打开弹窗和刷新。先确认服务，再发调用方标识。
    hello(&http, port(base).map_err(crate::rejected)?).await?;
    let listing = discovery::fetch_listing(
        &http,
        "openai-completions",
        base,
        Some(CLIENT),
        &Default::default(),
    )
    .await
    .map_err(|message| RemoteError::new(crate::DISCOVERY_FAILED, message))?;
    discovery::read_listing_with_api(&listing, native_api)
        .map_err(|message| RemoteError::new(crate::DISCOVERY_FAILED, message))
}

/// 网关能转协议，已知原生端点时优先直通。没有声明的路由组不能按组名猜厂商。
fn native_api(entry: &Value) -> Option<String> {
    let paths = entry["native_endpoints"].as_array();
    let supports = |path: &str| paths.is_some_and(|paths| paths.iter().any(|p| p == path));
    let api = if supports("/v1/responses") {
        "openai-responses"
    } else if supports("/v1/messages") {
        "anthropic-messages"
    } else {
        "openai-completions"
    };
    Some(api.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn runtime_port_precedes_settings_and_default_without_duplicates() {
        let running = json!({"addr": "127.0.0.1:4356"});
        let settings = json!({"port": 9282});
        assert_eq!(
            candidates(Some(&running), Some(&settings)),
            [4356, 9282, 3425]
        );
        assert_eq!(
            candidates(Some(&running), Some(&json!({"port":4356}))),
            [4356, 3425]
        );
        assert_eq!(
            candidates(
                Some(&json!({"addr":"bad:88"})),
                Some(&json!({"port":65536}))
            ),
            [3425]
        );
        assert_eq!(candidates(None, Some(&json!({"port":0}))), [3425]);
    }

    #[test]
    fn only_local_endpoints_on_the_same_port_are_accepted() {
        for bad in [
            "http://127.0.0.1:0/v1",
            "http://127.0.0.1:65536/v1",
            "http://127.0.0.1:42@other/v1",
            "https://example.org/v1",
            "http://127.0.0.1:42/other/v1",
        ] {
            assert!(port(bad).is_err());
        }
        let mut endpoints = [
            (
                ModelApi::OpenaiCompletions,
                "http://127.0.0.1:4321/v1".to_owned(),
            ),
            (
                ModelApi::AnthropicMessages,
                "http://127.0.0.1:4321".to_owned(),
            ),
        ];
        assert_eq!(validate(&endpoints), Ok(4321));
        endpoints[1].1 = "http://127.0.0.1:4322".into();
        assert!(validate(&endpoints).is_err());
    }

    #[test]
    fn catalog_keeps_full_ids_and_respects_native_endpoints() {
        let listing = json!({"data":[
            {"id":"group/claude","display_name":"Auto"},
            {"id":"p/alias","native_endpoints":["/v1/messages"]},
            {"id":"p/org/model","native_endpoints":["/v1/responses"],"context_window":80000}
        ]});
        let rows = discovery::read_listing_with_api(&listing, native_api).unwrap();
        assert_eq!(rows[0].api.as_deref(), Some("openai-completions"));
        assert_eq!(rows[1].api.as_deref(), Some("anthropic-messages"));
        assert_eq!(rows[2].id, "p/org/model");
        assert_eq!(rows[2].context_window, Some(80000));
        assert_eq!(rows[2].api.as_deref(), Some("openai-responses"));
    }
}
