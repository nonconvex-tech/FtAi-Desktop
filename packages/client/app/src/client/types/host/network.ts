// 由 Rust 宿主 ftai-plugin-network 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-network --test typescript

/**
 * 界面提交的整份设置（不与已存的合并）。`password` 为 null 表示保留已存密码，空串表示清除。
 */
export type ProxyConfigInput = { mode: ProxyMode, url?: string | null, username?: string | null, noProxy: string, password?: string | null, };

/**
 * 三种模式互不渗透：关闭时连环境变量都不认，跟随系统只看环境变量与系统设置，手动只看用户填的。
 */
export type ProxyMode = "off" | "system" | "manual";

/**
 * 设置页读到的设置。密码只写不读，只说有没有存。
 */
export type ProxyConfigView = { mode: ProxyMode, url: string | null, username: string | null, noProxy: string, hasPassword: boolean, 
/**
 * 系统用了 PAC 或自动发现，按没有系统代理处理。
 */
systemUsesPac: boolean, 
/**
 * 设置或系统里的代理是 SOCKS，没有用上。
 */
socksUnsupported: boolean, 
/**
 * 按已保存的设置推导出的 0～2 条代理。
 */
resolved: Array<ResolvedProxyView>, };

/**
 * 代理管哪个协议的目标。
 */
export type ProxyScope = "http" | "https" | "both";

/**
 * 生效代理的来源。
 */
export type ProxySource = "manual" | "env" | "system";

/**
 * 当前生效的一条代理，给设置页看（地址不带凭据）。
 */
export type ResolvedProxyView = { 
/**
 * `host:port`；地址解析不了时为 null。
 */
address: string | null, source: ProxySource, scope: ProxyScope, };

export type ProbeResult = { verdict: ProbeVerdict, 
/**
 * 经过的代理（`host:port`，不带凭据）；直连时为 null。
 */
proxy: string | null, source: ProxySource | null, 
/**
 * 结论与代理有关，界面据此引导用户去改代理设置。
 */
proxyRelated: boolean, };

/**
 * 测试连接的结论码（同旧版）。
 */
export type ProbeVerdict = "reachable" | "proxy_unreachable" | "proxy_auth_failed" | "target_unreachable" | "timeout" | "undetermined";
