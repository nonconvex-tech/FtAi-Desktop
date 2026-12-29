//! 旧版的明文凭据改存凭据服务（同 0.12 导入器的 `import-credentials.ts`）。都经持有它们的插件写，
//! 记录的格式与认法是各插件自己的：
//!
//! - 登录令牌：旧正式版存在页面的 localStorage 里，经宿主入口请主进程读出（[`LegacyDesktop`]），交给 ftai-account 向服务端校验
//!   后登录，只用来省去第一次登录。新版里登录着、或登录过的不导入，这一项就此了结：用户退出登录后，旧账号不能又登回来。没有令牌、
//!   服务端不认的跳过，每次启动重新判断（一直没在新版登录、回退旧版登录过，再升级时导入）。
//! - 下游发行版扩展的凭据（可选）：经 [`LegacyImportExtension`] 追加到 `credential` 步骤中。
//! - 数据源凭据的回退文件：经数据源插件写进钥匙串里新旧共用的那一条。钥匙串里已有的不导：旧版先读钥匙串，文件里的本来就不生效。
//!   已有的是另外的字段时就此了结，用户之后清空也不补进来。
//! - MCP 的 OAuth 令牌：经 mcp 插件写，要在 MCP 服务器导入之后（只导给同名、同地址的服务器），所以单独一类（[`mcp_oauth_step`]）。
//!   同一个服务器名可能有几份（旧版改过地址），按服务器现在的地址认，旧版不用的令牌不导。
//!   新版里另授权过的就此了结，用户之后退出授权也不补进来。
//! - 新版不读的（`auth.json`、`secrets/*.age`、Tauri 版的 localStorage 快照）：存在时各记一项跳过，导入报告据此列出，内容不读。
//!
//! 登录令牌、数据源与不导入的几样在 `credential` 一类，排在所有类别之前：后面的配置项按凭据名引用它们。

use std::sync::Arc;

use ftai_plugin_ftai_account::types::LegacyTokenImport;
use ftai_plugin_mcp::oauth::{LegacyOAuthGrant, LegacyOAuthImport};
use indexmap::IndexMap;

use crate::errors::ImportError;
use crate::legacy::credential_files::{
    LegacyMcpToken, legacy_auth_stored, legacy_secrets_present,
    read_legacy_data_source_credentials, read_legacy_mcp_tokens, tauri_snapshot_present,
    usable_mcp_token,
};
use crate::legacy::js::trim;
use crate::legacy_files::LegacyFiles;
use crate::runner::{ImportStep, ImportUnit, UnitOutcome};
use crate::targets::{Account, DataSources, LegacyDesktop, LegacyImportExtension, Lookup, Mcp};

/// 导入凭据用到的宿主服务。
#[derive(Clone)]
pub struct CredentialTarget {
    pub account: Arc<dyn Account>,
    pub desktop: Arc<dyn LegacyDesktop>,
    pub data_sources: Lookup<dyn DataSources>,
    pub extra: Option<Arc<dyn LegacyImportExtension>>,
}

/// 新版里登录着，或登录过。
const SIGNED_IN: &str = "signed-in";
/// 新版里配过这个数据源。
const DATA_SOURCE_SET: &str = "data-source-credential-set";
/// 新版里授权过这个 MCP 服务器。
const MCP_OAUTH_SET: &str = "mcp-oauth-exists";

async fn import_user_token(target: &CredentialTarget) -> Result<UnitOutcome, ImportError> {
    // 已经登录就不必请主进程开窗口读
    target.account.restored().await;
    if target.account.current_user_id().is_some() {
        return Ok(UnitOutcome::skipped(SIGNED_IN));
    }
    let token = target
        .desktop
        .read_user_token()
        .await
        .map_err(|error| ImportError::unexpected(format!("{error:#}")))?;
    let token = token.as_deref().map(trim).unwrap_or("");
    if token.is_empty() {
        return Ok(UnitOutcome::skipped("legacy-token-missing"));
    }
    Ok(match target.account.import_legacy_token(token).await? {
        LegacyTokenImport::Imported => UnitOutcome::done(),
        LegacyTokenImport::Exists => UnitOutcome::skipped(SIGNED_IN),
        LegacyTokenImport::Rejected => UnitOutcome::skipped("legacy-token-rejected"),
    })
}

async fn import_data_source_credentials(
    target: &CredentialTarget,
    source_id: &str,
    values: IndexMap<String, String>,
) -> Result<UnitOutcome, ImportError> {
    let Some(data_sources) = (target.data_sources)() else {
        return Ok(UnitOutcome::skipped("plugin-unavailable"));
    };
    let configured = match data_sources.configured_fields(source_id).await {
        Ok(configured) => configured,
        Err(error) if error.code == "ftai-data-sources/invalid-argument" => {
            return Ok(UnitOutcome::skipped("data-source-id-invalid"));
        }
        Err(error) => return Err(error.into()),
    };
    if !configured.is_empty() {
        // 钥匙串里已有这几个字段：上次写完还没记台账就退出了，或者旧版本自己存进过钥匙串
        return Ok(if values.keys().all(|field| configured.contains(field)) {
            UnitOutcome::done()
        } else {
            UnitOutcome::skipped(DATA_SOURCE_SET)
        });
    }
    data_sources
        .set_credentials(source_id, values.into_iter().collect())
        .await?;
    Ok(UnitOutcome::done())
}

/// 存在时只记一项跳过的单元。
fn unsupported(key: &str, reason: &'static str) -> ImportUnit {
    ImportUnit::new(
        key,
        move |_| async move { Ok(UnitOutcome::skipped(reason)) },
    )
}

pub fn credential_step(legacy: Arc<LegacyFiles>, target: CredentialTarget) -> ImportStep {
    ImportStep::new("credential", move |_signal, _recorded| {
        let (legacy, target) = (legacy.clone(), target.clone());
        async move {
            let login = target.clone();
            let mut units = vec![
                ImportUnit::new("login-token", move |_| async move {
                    import_user_token(&login).await
                })
                .with_final_skip(SIGNED_IN),
            ];
            if let Some(extra) = &target.extra {
                units.extend(extra.credential_units(legacy.clone()).await?);
            }
            for (source_id, values) in read_legacy_data_source_credentials(&legacy).await? {
                let target = target.clone();
                units.push(
                    ImportUnit::new(format!("data-source:{source_id}"), move |_| async move {
                        import_data_source_credentials(&target, &source_id, values).await
                    })
                    .with_final_skip(DATA_SOURCE_SET),
                );
            }
            if legacy_auth_stored(&legacy).await {
                units.push(unsupported("auth-json", "auth-json-unsupported"));
            }
            if legacy_secrets_present(&legacy).await? {
                units.push(unsupported("secrets", "secrets-unsupported"));
            }
            if tauri_snapshot_present(&legacy).await? {
                units.push(unsupported("tauri-snapshot", "tauri-snapshot-unsupported"));
            }
            Ok(units)
        }
    })
}

/// 导入 MCP 令牌用到的宿主服务。
#[derive(Clone)]
pub struct McpOAuthTarget {
    pub mcp: Arc<dyn Mcp>,
    /// 判断令牌是否过期用的当前时间（毫秒）；测试里固定。
    pub now: fn() -> f64,
}

async fn import_mcp_tokens(
    target: &McpOAuthTarget,
    server: &str,
    tokens: &[LegacyMcpToken],
) -> Result<UnitOutcome, ImportError> {
    let now = (target.now)();
    let usable: Vec<&LegacyMcpToken> = tokens
        .iter()
        .filter(|token| usable_mcp_token(token, now))
        .collect();
    if usable.is_empty() {
        return Ok(UnitOutcome::skipped("mcp-oauth-unusable"));
    }
    for token in usable {
        let grant = LegacyOAuthGrant {
            url: token.url.clone(),
            client_id: token.client_id.clone(),
            access_token: token.access_token.clone(),
            refresh_token: token.refresh_token.clone(),
            scopes: token.scopes.clone(),
        };
        match target.mcp.import_legacy_oauth(server, &grant).await? {
            LegacyOAuthImport::Imported => return Ok(UnitOutcome::done()),
            LegacyOAuthImport::Exists => return Ok(UnitOutcome::skipped(MCP_OAUTH_SET)),
            LegacyOAuthImport::NoServer => {}
        }
    }
    Ok(UnitOutcome::skipped("mcp-oauth-server-missing"))
}

pub fn mcp_oauth_step(legacy: Arc<LegacyFiles>, target: McpOAuthTarget) -> ImportStep {
    ImportStep::new("mcp-oauth", move |_signal, _recorded| {
        let (legacy, target) = (legacy.clone(), target.clone());
        async move {
            let mut by_server: IndexMap<String, Vec<LegacyMcpToken>> = IndexMap::new();
            for token in read_legacy_mcp_tokens(&legacy).await? {
                by_server
                    .entry(token.server.clone())
                    .or_default()
                    .push(token);
            }
            Ok(by_server
                .into_iter()
                .map(|(server, tokens)| {
                    let target = target.clone();
                    ImportUnit::new(server.clone(), move |_| async move {
                        import_mcp_tokens(&target, &server, &tokens).await
                    })
                    .with_final_skip(MCP_OAUTH_SET)
                })
                .collect())
        }
    })
}
