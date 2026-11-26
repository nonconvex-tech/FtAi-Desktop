//! 插件在 package.json 的 `ftai.capabilities` 里声明的能力（docs/rust-host/plugin-capabilities.md）。
//!
//! - 敏感的能力声明过就能用；危险的（[`Capability::dangerous`]）声明过才能发起，还要用户按插件授权（插件宿主的「插件权限」）。
//! - 只对契约下限不低于 [`STRICT_CONTRACT`] 的插件强制；更早的插件当作声明了全部能力（[`Capabilities::ALL`]），危险项照样要授权。
//! - 宿主在接口这一层按声明放行：调用方插件名由插件进程按作用域标明，同一进程里的插件之间没有隔离，所以这不是隔离，
//!   插件仍是用户信任的代码（plugin-contract.md 的「安全前提」）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 从这个契约版本起，插件要声明用到的能力（契约下限，即 `ftai.contract` 的 `^X.Y.Z`）。
pub const STRICT_CONTRACT: (u64, u64, u64) = (2, 3, 0);

/// 没声明就用时的错误码。
pub const CAPABILITY_NOT_DECLARED: &str = "plugin/capability-not-declared";

/// 一项能力。名字就是插件在 `ftai.capabilities` 里写的字符串。位集合是 u16（[`Capabilities`]），最多 16 项。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub enum Capability {
    /// 监听 `tools/pre-execute`；`ctx.tools.guard`。
    #[serde(rename = "tools.intercept")]
    ToolsIntercept,
    /// 监听 `approval/request`。
    #[serde(rename = "approval.observe")]
    ApprovalObserve,
    /// 监听 `system-prompt/assemble`。
    #[serde(rename = "prompt.rewrite")]
    PromptRewrite,
    /// 监听 `llm/stream`。
    #[serde(rename = "llm.rewrite")]
    LlmRewrite,
    /// `permissionPresets.set`（完全访问以外的预设）、`approval.setPolicy`。
    #[serde(rename = "permissions.set")]
    PermissionsSet,
    /// 读别人保管的凭据（另外仍要按「插件 × 引用名」的允许）。
    #[serde(rename = "credentials.shared")]
    CredentialsShared,
    /// 插件的网页路由（`ctx.webServer`、`ctx.connection.fetch`），在插件进程里核对。
    #[serde(rename = "web.routes")]
    WebRoutes,
    /// 读用户全部的会话，含不在内存里的（`sessionPersistence`，插件进程据此给的 `sessionQuery`）。
    #[serde(rename = "sessions.history")]
    SessionsHistory,
    /// 注册 Agent 预设（`agentPresets.register`）：换掉这个预设的会话的身份段与工具。
    #[serde(rename = "presets.register")]
    PresetsRegister,
    /// 危险：`permissionPresets.set` 切到完全访问。
    #[serde(rename = "permissions.full-access")]
    PermissionsFullAccess,
    /// 危险：`approval/request` 答 `allowed-once`，`tools/pre-execute` 答 `allow` 代答默认询问。
    #[serde(rename = "approval.answer")]
    ApprovalAnswer,
    /// 危险：`ftshare.accessToken` 取当前用户的 FTShare 短期访问令牌（docs/rust-host/plugin-capabilities.md）。
    #[serde(rename = "ftshare.token")]
    FtshareToken,
}

impl Capability {
    pub const ALL: [Capability; 12] = [
        Capability::ToolsIntercept,
        Capability::ApprovalObserve,
        Capability::PromptRewrite,
        Capability::LlmRewrite,
        Capability::PermissionsSet,
        Capability::CredentialsShared,
        Capability::WebRoutes,
        Capability::SessionsHistory,
        Capability::PresetsRegister,
        Capability::PermissionsFullAccess,
        Capability::ApprovalAnswer,
        Capability::FtshareToken,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Capability::ToolsIntercept => "tools.intercept",
            Capability::ApprovalObserve => "approval.observe",
            Capability::PromptRewrite => "prompt.rewrite",
            Capability::LlmRewrite => "llm.rewrite",
            Capability::PermissionsSet => "permissions.set",
            Capability::CredentialsShared => "credentials.shared",
            Capability::WebRoutes => "web.routes",
            Capability::SessionsHistory => "sessions.history",
            Capability::PresetsRegister => "presets.register",
            Capability::PermissionsFullAccess => "permissions.full-access",
            Capability::ApprovalAnswer => "approval.answer",
            Capability::FtshareToken => "ftshare.token",
        }
    }

    pub fn parse(name: &str) -> Option<Capability> {
        Capability::ALL
            .into_iter()
            .find(|capability| capability.name() == name)
    }

    /// 危险的能力：声明过才能发起，还要用户按插件授权。
    pub fn dangerous(self) -> bool {
        matches!(
            self,
            Capability::PermissionsFullAccess
                | Capability::ApprovalAnswer
                | Capability::FtshareToken
        )
    }

    /// 监听这个扩展点要声明的能力；不要声明的点为 None。
    pub fn for_point(point: &str) -> Option<Capability> {
        match point {
            "tools/pre-execute" => Some(Capability::ToolsIntercept),
            "approval/request" => Some(Capability::ApprovalObserve),
            "system-prompt/assemble" => Some(Capability::PromptRewrite),
            "llm/stream" => Some(Capability::LlmRewrite),
            _ => None,
        }
    }

    /// 调用这个宿主服务方法要声明的能力；不要声明的为 None。切到完全访问与读别人保管的凭据由提供方另外核对；危险项的授权
    /// （如 `ftshare.accessToken`）也由提供方按调用方插件核对，这里只管声明。
    pub fn for_method(service: &str, method: &str) -> Option<Capability> {
        match (service, method) {
            ("tools", "guard") => Some(Capability::ToolsIntercept),
            ("permissionPresets", "set") | ("approval", "setPolicy") => {
                Some(Capability::PermissionsSet)
            }
            ("sessionPersistence", _) => Some(Capability::SessionsHistory),
            ("agentPresets", "register") => Some(Capability::PresetsRegister),
            ("ftshare", "accessToken") => Some(Capability::FtshareToken),
            _ => None,
        }
    }

    fn bit(self) -> u16 {
        1 << (self as u16)
    }
}

/// 一个插件声明的能力。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Capabilities(u16);

impl Capabilities {
    /// 全部能力：契约早于 [`STRICT_CONTRACT`] 的插件，以及不归属插件的调用。
    pub const ALL: Capabilities = Capabilities((1 << Capability::ALL.len()) - 1);

    pub fn has(self, capability: Capability) -> bool {
        self.0 & capability.bit() != 0
    }

    pub fn iter(self) -> impl Iterator<Item = Capability> {
        Capability::ALL
            .into_iter()
            .filter(move |capability| self.has(*capability))
    }
}

/// 线上是能力名的列表（交给插件进程：注册时据此提前报错，宿主照样核对）。
impl Serialize for Capabilities {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.iter())
    }
}

impl<'de> Deserialize<'de> for Capabilities {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Vec::<Capability>::deserialize(deserializer)?
            .into_iter()
            .collect())
    }
}

impl FromIterator<Capability> for Capabilities {
    fn from_iter<I: IntoIterator<Item = Capability>>(iter: I) -> Self {
        Capabilities(
            iter.into_iter()
                .fold(0, |bits, capability| bits | capability.bit()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_round_trip_and_match_serde() {
        for capability in Capability::ALL {
            assert_eq!(Capability::parse(capability.name()), Some(capability));
            assert_eq!(serde_json::to_value(capability).unwrap(), capability.name());
        }
        assert_eq!(Capability::parse("tools"), None);
    }

    #[test]
    fn reading_stored_sessions_needs_the_history_capability() {
        for method in ["list", "stat", "read"] {
            assert_eq!(
                Capability::for_method("sessionPersistence", method),
                Some(Capability::SessionsHistory)
            );
        }
        assert_eq!(Capability::for_method("sessions", "events"), None);
        assert!(!Capability::SessionsHistory.dangerous());
    }

    #[test]
    fn the_ftshare_token_is_dangerous_and_guards_its_service() {
        assert_eq!(
            Capability::for_method("ftshare", "accessToken"),
            Some(Capability::FtshareToken)
        );
        assert!(Capability::FtshareToken.dangerous());
        assert_eq!(
            Capability::parse("ftshare.token"),
            Some(Capability::FtshareToken)
        );
    }

    #[test]
    fn sets_hold_what_they_were_built_from() {
        let set: Capabilities = [Capability::ApprovalAnswer, Capability::ToolsIntercept]
            .into_iter()
            .collect();
        assert!(set.has(Capability::ApprovalAnswer));
        assert!(!set.has(Capability::PermissionsSet));
        assert_eq!(
            set.iter().collect::<Vec<_>>(),
            [Capability::ToolsIntercept, Capability::ApprovalAnswer]
        );
        assert!(Capability::ALL.iter().all(|c| Capabilities::ALL.has(*c)));
        assert!(
            Capability::ALL
                .iter()
                .all(|c| !Capabilities::default().has(*c))
        );
    }
}
