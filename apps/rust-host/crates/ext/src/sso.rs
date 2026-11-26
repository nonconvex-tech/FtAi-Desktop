//! 可选的企业 SSO 访问口（只给核心插件用，不进 TS 插件的服务表）。
//!
//! 宿主未注册 SSO 插件时，`ctx.get(SSO_ACCESS)` 为 `None`，消费方（如 `data-sources`）按未连接处理，
//! 不需要编译期依赖具体的 SSO 实现 crate。

use ftai_framework::ServiceKey;
use futures::future::BoxFuture;

/// SSO 插件向其他核心插件公开的只读能力：origin 授权判定、现换访问令牌，以及数据源清单里允许映射到企业 SSO 的历史 `auth.type` 别名。
pub trait SsoAccess: Send + Sync {
    /// 目标 URL 的 origin 是否在用户已授权的名单内。
    fn is_authorized(&self, url: &str) -> bool;

    /// 换取当前有效的访问令牌；未连接、过期或失败时返回稳定错误原因。
    fn access_token(&self) -> BoxFuture<'_, Result<String, String>>;

    /// 数据源 `manifest.json` 中除标准 `"enterpriseSso"` 外，仍应识别为企业 SSO 的兼容 `auth.type` 别名。
    ///
    /// 默认为空；下游发行版的 SSO 插件可覆写以兼容历史数据源包，而不必在协议层硬编码专有名称。
    fn auth_type_aliases(&self) -> &'static [&'static str] {
        &[]
    }
}

/// 可选的 SSO 服务键。
pub const SSO_ACCESS: ServiceKey<dyn SsoAccess> = ServiceKey::new("ssoAccess");
