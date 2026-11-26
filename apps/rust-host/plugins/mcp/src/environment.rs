//! 交给 MCP 服务器的环境与请求头，同 0.12 的 environment.ts（又照旧版 `rmcp-client/src/utils.rs`、`ftai-mcp/src/rmcp_client.rs`）：
//!
//! - stdio 子进程只继承一组白名单变量，加上配置点名的 `env_vars`，再叠上配置的 `env`：用户的其他令牌不会落到第三方进程里。
//!   宿主的环境在启动时已经合并了用户登录 shell 的变量，PATH 里有 Homebrew、nvm 等目录。
//! - HTTP 请求头是 `http_headers` 加上从环境变量取值的 `env_http_headers`（变量没设或为空时跳过），
//!   `bearer_token_env_var` 指向的变量必须存在且非空，否则这次连接失败。

use std::collections::BTreeMap;

use crate::config::{HttpTransport, StdioTransport};

/// 宿主环境：变量名 → 值。Windows 上变量名大小写不敏感，查找时另行处理。
pub type Environment = BTreeMap<String, String>;

/// 宿主当前的环境；不是 UTF-8 的变量跳过（配置里写的名字与值都是 JSON 字符串，用不到它们）。
pub fn host_environment() -> Environment {
    std::env::vars_os()
        .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

/// 旧版 macOS / Linux 的白名单。
const UNIX_ENV_VARS: [&str; 11] = [
    "HOME",
    "LOGNAME",
    "PATH",
    "SHELL",
    "USER",
    "__CF_USER_TEXT_ENCODING",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "TZ",
];

/// 旧版 Windows 的白名单（`protocol/src/shell_environment.rs` 的 `WINDOWS_CORE_ENV_VARS`）。
const WINDOWS_ENV_VARS: [&str; 22] = [
    "PATH",
    "PATHEXT",
    "SHELL",
    "COMSPEC",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "USERNAME",
    "USERDOMAIN",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PROGRAMDATA",
    "LOCALAPPDATA",
    "APPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
    "POWERSHELL",
    "PWSH",
];

/// 取一个变量：Windows 的变量名大小写不敏感，返回宿主里实际的写法，子进程看到的名字不变。
pub fn lookup<'a>(env: &'a Environment, name: &str, windows: bool) -> Option<(&'a str, &'a str)> {
    if let Some((key, value)) = env.get_key_value(name) {
        return Some((key, value));
    }
    if !windows {
        return None;
    }
    env.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(key, value)| (key.as_str(), value.as_str()))
}

/// stdio 子进程的完整环境（按变量名排序；子进程只认集合，不认顺序）。
pub fn stdio_environment(
    transport: &StdioTransport,
    env: &Environment,
    windows: bool,
) -> Environment {
    let whitelist: &[&str] = if windows {
        &WINDOWS_ENV_VARS
    } else {
        &UNIX_ENV_VARS
    };
    let mut result = Environment::new();
    let names = whitelist
        .iter()
        .copied()
        .chain(transport.env_vars.iter().map(String::as_str));
    for name in names {
        if let Some((key, value)) = lookup(env, name, windows) {
            result.insert(key.to_owned(), value.to_owned());
        }
    }
    for (key, value) in &transport.env {
        result.insert(key.clone(), value.clone());
    }
    result
}

/// HTTP 服务器的认证配置有问题：令牌变量没设或为空。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpCredentialError(pub String);

impl std::fmt::Display for McpCredentialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for McpCredentialError {}

/// HTTP 请求带的固定请求头（不含 OAuth 令牌），按配置里的顺序；同名的后者覆盖前者（同 JS 对象的赋值）。
pub fn http_headers(
    server: &str,
    transport: &HttpTransport,
    env: &Environment,
    windows: bool,
) -> Result<Vec<(String, String)>, McpCredentialError> {
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut set = |name: &str, value: &str| match headers.iter_mut().find(|(key, _)| key == name) {
        Some(entry) => entry.1 = value.to_owned(),
        None => headers.push((name.to_owned(), value.to_owned())),
    };
    for (name, value) in &transport.http_headers {
        set(name, value);
    }
    for (name, variable) in &transport.env_http_headers {
        if let Some((_, value)) = lookup(env, variable, windows)
            && !value.trim().is_empty()
        {
            set(name, value);
        }
    }
    if let Some(variable) = &transport.bearer_token_env_var {
        let token = lookup(env, variable, windows).map(|(_, value)| value);
        match token {
            None => {
                return Err(McpCredentialError(format!(
                    "Environment variable {variable} for MCP server '{server}' is not set"
                )));
            }
            Some("") => {
                return Err(McpCredentialError(format!(
                    "Environment variable {variable} for MCP server '{server}' is empty"
                )));
            }
            Some(token) => set("Authorization", &format!("Bearer {token}")),
        }
    }
    Ok(headers)
}

/// 认证方式里「令牌」这一种：配了令牌变量，或请求头里已有 Authorization（从环境变量取值的请求头只在变量有值时算，同旧版）。
pub fn uses_static_token(transport: &HttpTransport, env: &Environment, windows: bool) -> bool {
    if transport.bearer_token_env_var.is_some() {
        return true;
    }
    http_headers("", transport, env, windows).is_ok_and(|headers| {
        headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("authorization"))
    })
}
