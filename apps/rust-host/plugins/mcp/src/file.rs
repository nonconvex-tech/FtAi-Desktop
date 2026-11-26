//! `FTAI_HOST_HOME/mcp.json`，同 0.12 的 config-file.ts：
//!
//! ```json
//! {
//!   "mcpServers": { "<名字>": { …旧版 mcp_servers 的字段… } },
//!   "packServers": { "<能力包 id>": { "<名字>": { "enabled": false, "tools": { … } } } },
//!   "providedServers": { "<插件 id>": { "<名字>": { "tools": { … } } } },
//!   "mcp_oauth_callback_port": 8765
//! }
//! ```
//!
//! `packServers` 是用户对能力包自带服务器的开关与审批（只存覆盖项，见 pack.rs）；`providedServers` 是用户对插件登记的
//! 服务器的审批；顶层的 `mcp_oauth_callback_port` / `mcp_oauth_callback_url` 是旧版同名的全局设置。
//!
//! 写入经插件串行进行，每次先读文件再改一项，用户手改过的其他内容（包括不认识的顶层键）原样保留，键序不变。
//! 文件里可能有请求头与环境变量里的机密，权限 0600。整个文件读不了或不是合法 JSON 时拒绝写入，免得覆盖用户手改的内容。

use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde_json::{Map, Value};

use crate::config::{McpConfigError, McpServerConfig, assert_server_name, parse_server_config};

/// 文件里的一个服务器：配置有效，或无效及原因。
#[derive(Debug, Clone, PartialEq)]
pub enum FileServer {
    Valid {
        name: String,
        config: McpServerConfig,
    },
    Invalid {
        name: String,
        error: String,
    },
}

impl FileServer {
    pub fn name(&self) -> &str {
        match self {
            FileServer::Valid { name, .. } | FileServer::Invalid { name, .. } => name,
        }
    }
}

/// 读出的文件内容。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct McpFile {
    pub servers: Vec<FileServer>,
    /// 能力包 id → 服务器名 → 覆盖项（原样，用到时再校验）。
    pub pack_servers: Map<String, Value>,
    /// 插件 id → 服务器名 → 覆盖项（原样，用到时再校验）。
    pub provided_servers: Map<String, Value>,
    pub oauth_callback_port: Option<u16>,
    pub oauth_callback_url: Option<String>,
}

impl McpFile {
    /// 一节里某个服务器的覆盖项原文；没有时为 None。
    pub fn override_of(&self, section: OverrideSection, owner: &str, name: &str) -> Option<&Value> {
        let owners = match section {
            OverrideSection::PackServers => &self.pack_servers,
            OverrideSection::ProvidedServers => &self.provided_servers,
        };
        owners.get(owner)?.get(name)
    }
}

/// 存覆盖项的两节：能力包自带的服务器、插件登记的服务器。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverrideSection {
    PackServers,
    ProvidedServers,
}

impl OverrideSection {
    fn key(self) -> &'static str {
        match self {
            OverrideSection::PackServers => "packServers",
            OverrideSection::ProvidedServers => "providedServers",
        }
    }
}

/// 文件存在却读不了，或不是合法的 JSON 对象。说明原样给界面（同 0.12）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpFileError(pub String);

impl std::fmt::Display for McpFileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for McpFileError {}

/// 读出原始 JSON 对象；文件不存在时为空对象。
fn read_raw(path: &Path) -> Result<Map<String, Value>, McpFileError> {
    let shown = path.display();
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(McpFileError(format!("cannot read {shown}: {error}"))),
    };
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| McpFileError(format!("{shown} is not valid JSON: {error}")))?;
    let Value::Object(raw) = value else {
        return Err(McpFileError(format!("{shown} must contain a JSON object")));
    };
    if raw
        .get("mcpServers")
        .is_some_and(|servers| !servers.is_object())
    {
        return Err(McpFileError(format!(
            "{shown}: mcpServers must be an object"
        )));
    }
    let owners = |key: &str| {
        raw.get(key).is_none_or(|owners| {
            owners
                .as_object()
                .is_some_and(|owners| owners.values().all(Value::is_object))
        })
    };
    if !owners("packServers") {
        return Err(McpFileError(format!(
            "{shown}: packServers must map pack ids to objects"
        )));
    }
    if !owners("providedServers") {
        return Err(McpFileError(format!(
            "{shown}: providedServers must map plugin ids to objects"
        )));
    }
    Ok(raw)
}

/// 读文件。单个服务器的配置无效不影响其他服务器。
pub fn read_mcp_file(path: &Path) -> Result<McpFile, McpFileError> {
    let raw = read_raw(path)?;
    let mut servers = Vec::new();
    if let Some(Value::Object(entries)) = raw.get("mcpServers") {
        for (name, value) in entries {
            let parsed = assert_server_name(name).and_then(|()| parse_server_config(value));
            servers.push(match parsed {
                Ok(config) => FileServer::Valid {
                    name: name.clone(),
                    config,
                },
                Err(McpConfigError(error)) => FileServer::Invalid {
                    name: name.clone(),
                    error,
                },
            });
        }
    }
    let section = |key: &str| match raw.get(key) {
        Some(Value::Object(owners)) => owners.clone(),
        _ => Map::new(),
    };
    // 端口同 0.12：1～65535 的整数才用
    let port = raw
        .get("mcp_oauth_callback_port")
        .and_then(Value::as_u64)
        .filter(|port| (1..65536).contains(port))
        .map(|port| port as u16);
    let url = raw
        .get("mcp_oauth_callback_url")
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(str::to_owned);
    Ok(McpFile {
        servers,
        pack_servers: section("packServers"),
        provided_servers: section("providedServers"),
        oauth_callback_port: port,
        oauth_callback_url: url,
    })
}

/// 写回整个文件：两格缩进、末尾换行（同 0.12 的 `JSON.stringify(…, null, 2)`）。
fn write_raw(path: &Path, raw: Map<String, Value>) -> anyhow::Result<()> {
    let mut text = serde_json::to_string_pretty(&Value::Object(raw))?;
    text.push('\n');
    write_file_atomic(
        path,
        text.as_bytes(),
        WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        },
    )?;
    Ok(())
}

/// 改一个服务器：写入新配置，或删掉（`config` 为 None）。其余内容原样保留；新加的服务器排在最后。
pub fn write_mcp_server(
    path: &Path,
    name: &str,
    config: Option<&McpServerConfig>,
) -> anyhow::Result<()> {
    let mut raw = read_raw(path)?;
    let mut servers = match raw.get("mcpServers") {
        Some(Value::Object(servers)) => servers.clone(),
        _ => Map::new(),
    };
    match config {
        // 删除不改其余服务器的顺序（同 JS 的 delete）
        None => {
            servers.shift_remove(name);
        }
        Some(config) => {
            servers.insert(name.to_owned(), Value::Object(config.clone()));
        }
    }
    raw.insert("mcpServers".into(), Value::Object(servers));
    write_raw(path, raw)
}

/// 改一个能力包服务器或插件登记的服务器的覆盖项（`override_` 为空或 None 时删掉这一项）。其余内容原样保留。
pub fn write_server_override(
    path: &Path,
    section: OverrideSection,
    owner: &str,
    name: &str,
    override_: Option<&Map<String, Value>>,
) -> anyhow::Result<()> {
    let mut raw = read_raw(path)?;
    let mut owners = match raw.get(section.key()) {
        Some(Value::Object(owners)) => owners.clone(),
        _ => Map::new(),
    };
    let mut servers = match owners.get(owner) {
        Some(Value::Object(servers)) => servers.clone(),
        _ => Map::new(),
    };
    match override_.filter(|override_| !override_.is_empty()) {
        None => {
            servers.shift_remove(name);
        }
        Some(override_) => {
            servers.insert(name.to_owned(), Value::Object(override_.clone()));
        }
    }
    if servers.is_empty() {
        owners.shift_remove(owner);
    } else {
        owners.insert(owner.to_owned(), Value::Object(servers));
    }
    raw.insert(section.key().into(), Value::Object(owners));
    write_raw(path, raw)
}

/// 删掉一个能力包的全部覆盖项（卸载能力包时）。没有时不写文件。
pub fn delete_pack_overrides(path: &Path, pack: &str) -> anyhow::Result<()> {
    let mut raw = read_raw(path)?;
    let mut packs = match raw.get("packServers") {
        Some(Value::Object(packs)) => packs.clone(),
        _ => Map::new(),
    };
    if packs.shift_remove(pack).is_none() {
        return Ok(());
    }
    raw.insert("packServers".into(), Value::Object(packs));
    write_raw(path, raw)
}
