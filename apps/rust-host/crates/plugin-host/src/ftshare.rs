//! 服务 `ftshare`：插件取当前用户的 FTShare 短期访问令牌（docs/rust-host/plugin-capabilities.md）。
//!
//! 声明（`ftshare.token`）由插件进程桥在分派前核对（`Capability::for_method`），这里只管危险能力的授权与取令牌：
//! - 一方插件、外部应用（`ftai app`）里命令行装的插件不要授权，同另外两项危险能力；经 `agent.ctx` 的调用不归属插件，没有可以
//!   授权的对象，一律不给。
//! - 第三方插件要用户按「插件 × FtAi 用户」授权（[`crate::trust`]）：没授权时问桌面端的用户，答「始终允许」才记下；换了用户
//!   登录要重新问。
//! - 令牌由账号插件用登录令牌换来（[`FtaiAccount::ftshare_token`]），带 FTShare 的受众，登录令牌不出账号插件。

use std::sync::Arc;

use ftai_ext::{ApiError, Caller, Capability, FtshareAccessToken, FtshareApi};
use ftai_plugin_ftai_account::FtaiAccount;
use futures::FutureExt;
use futures::future::BoxFuture;

use crate::trust::Trust;

const NOT_ALLOWED: &str = "ftshare/not-allowed";
const SIGNED_OUT: &str = "ftshare/signed-out";
const UNAVAILABLE: &str = "ftshare/unavailable";

pub(crate) struct Ftshare {
    pub(crate) account: Arc<FtaiAccount>,
    pub(crate) trust: Arc<Trust>,
}

fn failure(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    ApiError::new(code, message.into()).into()
}

impl FtshareApi for Ftshare {
    fn access_token(
        &self,
        caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<FtshareAccessToken>> {
        let account = self.account.clone();
        let trust = self.trust.clone();
        let caller = caller.clone();
        async move {
            let Some(plugin) = caller.plugin.clone() else {
                return Err(failure(
                    NOT_ALLOWED,
                    "calls not owned by a plugin cannot be granted the FTShare token",
                ));
            };
            account.restored().await;
            let Some(user) = account.current_user_id() else {
                return Err(failure(SIGNED_OUT, "no FtAi user is signed in"));
            };
            let allowed = caller.first_party
                || caller.app.is_some()
                || trust.granted(&plugin, Capability::FtshareToken, Some(&user))
                || trust
                    .ask(
                        plugin.clone(),
                        Capability::FtshareToken,
                        None,
                        Some(user.clone()),
                    )
                    .await;
            if !allowed {
                return Err(failure(
                    NOT_ALLOWED,
                    format!("{plugin} is not allowed to get the FTShare token"),
                ));
            }
            let token = account.ftshare_token().await.map_err(|error| {
                if error.code == "ftai-account/signed-out" {
                    failure(SIGNED_OUT, "no FtAi user is signed in")
                } else {
                    failure(UNAVAILABLE, format!("{}: {}", error.code, error.message))
                }
            })?;
            // 问用户的时候换了用户登录：授权给的是上一位，不能把这一位的令牌交出去
            if token.user_id != user {
                return Err(failure(
                    NOT_ALLOWED,
                    "the signed-in user changed while asking for permission",
                ));
            }
            Ok(FtshareAccessToken {
                token: token.token,
                expires_at: token.expires_at,
            })
        }
        .boxed()
    }
}
