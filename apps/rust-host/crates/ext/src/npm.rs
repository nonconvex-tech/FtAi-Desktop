//! npm 下载源（docs/features/ts-plugin-market.md 的「下载源」、docs/features/data-source-market.md）：TS 插件与数据源共用设置
//! 「网络」里的同一项，由 TS 插件宿主记在插件目录并提供。只给核心插件用，不进 TS 插件的服务表。

use ftai_framework::ServiceKey;

/// 下载源的保存方（TS 插件宿主提供）。
pub trait NpmRegistry: Send + Sync {
    /// 现在用的源地址：开发用的源（`FTAI_PLUGIN_REGISTRY`）优先，否则是设置页选的。
    fn url(&self) -> String;
}

pub const NPM_REGISTRY: ServiceKey<dyn NpmRegistry> = ServiceKey::new("npmRegistry");

/// 设置的默认值 npmmirror；没有 TS 插件宿主（只有命令行的宿主、测试）时也用它。
pub const DEFAULT_NPM_REGISTRY: &str = "https://registry.npmmirror.com/";
