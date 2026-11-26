//! 系统公告（remote 命名空间 `ftaiAnnouncement`），照 0.12 的 `@ftai/plugin-announcement`。
//!
//! 取对当前用户生效的公告、上报展示与关闭。请求经账号插件带登录头发出（出网按设置页的代理），原样交回 JSON，解析与「同一时刻
//! 显示哪一条」由界面做。账号插件不在时按不可用处理，不随它的生命周期启停（用时再取，不注入）。定向用的版本由组合给出，平台用
//! Node 的写法（服务端按 `process.platform` 的取值定向）。关掉的公告由服务端按（公告, 用户）记录并过滤，本地不存状态。
//!
//! 界面一半用的类型由 tests/typescript.rs 生成。

use std::sync::Arc;

use ftai_framework::{Context, PluginSpec};
use ftai_plugin_ftai_account::ftai_api::{FtaiRequestInit, RequestBody};
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, node_platform};
use ftai_remote::{REMOTE, RemoteError};
use serde::Deserialize;
use serde_json::{Value, json};
use ts_rs::TS;

pub const ANNOUNCEMENTS_PATH: &str = "/api/v1/desktop/announcements";

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 应用版本（主进程给的 package.json 版本）。不经主进程启动宿主时没有，服务端便不下发带版本约束的公告。
    #[serde(default)]
    pub app_version: Option<String>,
}

/// 触达的种类：展示过、用户关掉了。
#[derive(Debug, Clone, Copy, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "AnnouncementReceiptAction")]
pub enum ReceiptAction {
    Impression,
    Dismiss,
}

impl ReceiptAction {
    fn as_str(self) -> &'static str {
        match self {
            ReceiptAction::Impression => "impression",
            ReceiptAction::Dismiss => "dismiss",
        }
    }
}

fn unavailable(message: impl Into<String>) -> RemoteError {
    RemoteError::new("ftai-announcement/unavailable", message)
}

fn signed_out() -> RemoteError {
    RemoteError::new("ftai-announcement/signed-out", "not signed in")
}

/// 同 JS 的 `encodeURIComponent`：字母数字与 `-_.!~*'()` 原样，其余按 UTF-8 逐字节编码。
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub struct FtaiAnnouncement {
    ctx: Context,
    app_version: Option<String>,
}

impl FtaiAnnouncement {
    /// 对当前用户生效的公告。服务端已按 priority 降序排好，并剔除了该用户关掉过的。
    pub async fn active(&self) -> Result<Value, RemoteError> {
        let query = {
            let mut query = url::form_urlencoded::Serializer::new(String::new());
            query.append_pair("platform", node_platform());
            if let Some(version) = self
                .app_version
                .as_deref()
                .filter(|version| !version.is_empty())
            {
                query.append_pair("version", version);
            }
            query.finish()
        };
        let path = format!("{ANNOUNCEMENTS_PATH}/active?{query}");
        let response = self.send(&path, FtaiRequestInit::default()).await?;
        let body = response
            .bytes()
            .await
            .map_err(|error| unavailable(error.to_string()))?;
        // 网关错误页等
        serde_json::from_slice(&body).map_err(|_| unavailable("response is not JSON"))
    }

    /// 上报一次触达。服务端幂等，重复上报没有副作用。
    pub async fn receipt(&self, id: &str, action: ReceiptAction) -> Result<(), RemoteError> {
        let path = format!("{ANNOUNCEMENTS_PATH}/{}/receipts", encode_uri_component(id));
        let init = FtaiRequestInit {
            method: Some(reqwest::Method::POST),
            body: Some(RequestBody::Json(json!({ "action": action.as_str() }))),
            ..FtaiRequestInit::default()
        };
        self.send(&path, init).await?;
        Ok(())
    }

    /// 以当前登录身份发请求；非 2xx 归为两类错误，响应体不进错误。
    async fn send(
        &self,
        path: &str,
        init: FtaiRequestInit,
    ) -> Result<reqwest::Response, RemoteError> {
        let account = self
            .ctx
            .get(FTAI_ACCOUNT)
            .ok_or_else(|| unavailable("the account service is not running"))?;
        // 启动时等保存的登录恢复完，免得把「还没恢复」当成未登录
        account.restored().await;
        if account.current_user_id().is_none() {
            return Err(signed_out());
        }
        let response = account
            .request(path, init, false)
            .await
            .map_err(|error| unavailable(error.message))?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(signed_out());
        }
        Err(unavailable(format!("HTTP {}", status.as_u16())))
    }
}

#[derive(Deserialize)]
struct ReceiptParams {
    id: String,
    action: ReceiptAction,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("announcement", |ctx: Context, config: Config| async move {
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let service = Arc::new(FtaiAnnouncement {
            ctx: ctx.clone(),
            app_version: config.app_version,
        });
        let shared = service.clone();
        remote.call(&ctx, "ftaiAnnouncement.active", move |(): ()| {
            let service = shared.clone();
            async move { service.active().await }
        })?;
        let shared = service;
        remote.call(
            &ctx,
            "ftaiAnnouncement.receipt",
            move |params: ReceiptParams| {
                let service = shared.clone();
                async move { service.receipt(&params.id, params.action).await }
            },
        )?;
        Ok(())
    })
    .inject(&[REMOTE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_encoded_like_encode_uri_component() {
        assert_eq!(encode_uri_component("a/1"), "a%2F1");
        assert_eq!(encode_uri_component("a b?&=#"), "a%20b%3F%26%3D%23");
        assert_eq!(encode_uri_component("A-z_0.9!~*'()"), "A-z_0.9!~*'()");
        assert_eq!(encode_uri_component("公告"), "%E5%85%AC%E5%91%8A");
    }
}
