//! 旧版存在明文文件里的凭据（同 0.12 导入器的 `credential-files.ts`）：
//! - `~/.ftai/.credentials.json`：MCP 的 OAuth 令牌（旧版 `rmcp-client/src/oauth.rs` 的 `FallbackTokenEntry`）。旧桌面版的 Rust
//!   版本号是 `0.0.0`，令牌的存法被强制为文件，所以都在这里，钥匙串里没有。文件的键不作数：旧版读时逐条按 `server_name`、
//!   `server_url` 认。
//! - `~/.ftai/.data-source-credentials.json`：钥匙串不可用时数据源凭据的回退，源 id → `{ 字段名: 明文 }`。
//!
//! 不是合法 JSON 时为 `legacy-malformed`（这一类记为失败、下次再读）；形状不对的条目略过。另有几样新版不读、不导入的，只看在不在，
//! 供导入报告列出：`auth.json`、`secrets/*.age`、Tauri 版的 localStorage 快照。

use indexmap::IndexMap;
use serde_json::Value;

use crate::errors::ImportError;
use crate::legacy_files::LegacyFiles;

/// 旧版的一份 MCP OAuth 令牌。
#[derive(Debug, Clone, PartialEq)]
pub struct LegacyMcpToken {
    pub server: String,
    pub url: String,
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// 访问令牌的过期时间（毫秒时间戳）。
    pub expires_at: Option<f64>,
    pub scopes: Vec<String>,
}

/// 旧版提前这么久就当作过期、改用刷新令牌（`REFRESH_SKEW_MILLIS`）。
const REFRESH_SKEW_MS: f64 = 30_000.0;

/// 旧版会不会用这份令牌（`oauth_tokens_are_usable`）：要有客户端 id；访问令牌快过期时要有刷新令牌，否则要有访问令牌。旧版不用的
/// （只能重新登录）不导。
pub fn usable_mcp_token(token: &LegacyMcpToken, now: f64) -> bool {
    if token.client_id.trim().is_empty() {
        return false;
    }
    if let Some(expires_at) = token.expires_at
        && now + REFRESH_SKEW_MS >= expires_at
    {
        return !token
            .refresh_token
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty();
    }
    !token.access_token.trim().is_empty()
}

/// 旧版的 MCP 令牌；文件不存在时为空列表。
pub async fn read_legacy_mcp_tokens(
    legacy: &LegacyFiles,
) -> Result<Vec<LegacyMcpToken>, ImportError> {
    let Some(Value::Object(file)) = legacy.read_json(".credentials.json").await? else {
        return Ok(Vec::new());
    };
    let mut tokens = Vec::new();
    for entry in file.values() {
        let text = |key: &str| entry.get(key).and_then(Value::as_str).map(str::to_owned);
        let (Some(server), Some(url), Some(client_id), Some(access_token)) = (
            text("server_name"),
            text("server_url"),
            text("client_id"),
            text("access_token"),
        ) else {
            continue;
        };
        tokens.push(LegacyMcpToken {
            server,
            url,
            client_id,
            access_token,
            refresh_token: text("refresh_token"),
            expires_at: entry.get("expires_at").and_then(Value::as_f64),
            scopes: entry
                .get("scopes")
                .and_then(Value::as_array)
                .map(|scopes| {
                    scopes
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
        });
    }
    Ok(tokens)
}

/// 源 id → 非空的字段；文件不存在时为空。
pub async fn read_legacy_data_source_credentials(
    legacy: &LegacyFiles,
) -> Result<IndexMap<String, IndexMap<String, String>>, ImportError> {
    let mut credentials = IndexMap::new();
    let Some(Value::Object(file)) = legacy.read_json(".data-source-credentials.json").await? else {
        return Ok(credentials);
    };
    for (source_id, fields) in file {
        let Value::Object(fields) = fields else {
            continue;
        };
        let values: IndexMap<String, String> = fields
            .into_iter()
            .filter_map(|(name, value)| match value {
                Value::String(text) if !text.is_empty() => Some((name, text)),
                _ => None,
            })
            .collect();
        if !values.is_empty() {
            credentials.insert(source_id, values);
        }
    }
    Ok(credentials)
}

/// `auth.json` 里有没有凭据：有任何不为空的字段（登录方式与刷新时间不算）。读不了也算有，报告里照样列出。
pub async fn legacy_auth_stored(legacy: &LegacyFiles) -> bool {
    let file = match legacy.read_json("auth.json").await {
        Ok(file) => file,
        Err(_) => return true,
    };
    match file {
        Some(Value::Object(fields)) => fields.iter().any(|(key, value)| {
            key != "auth_mode"
                && key != "last_refresh"
                && !value.is_null()
                && value != &Value::String(String::new())
        }),
        None | Some(Value::Null) => false,
        Some(_) => true,
    }
}

/// `secrets/` 下有没有 age 加密的文件。
pub async fn legacy_secrets_present(legacy: &LegacyFiles) -> Result<bool, ImportError> {
    Ok(legacy
        .list("secrets")
        .await?
        .iter()
        .any(|name| name.ends_with(".age")))
}

/// Tauri 版的 localStorage 快照还在不在。
pub async fn tauri_snapshot_present(legacy: &LegacyFiles) -> Result<bool, ImportError> {
    Ok(legacy
        .list("desktop")
        .await?
        .iter()
        .any(|name| name == "tauri-local-storage-migration-v1.json"))
}
