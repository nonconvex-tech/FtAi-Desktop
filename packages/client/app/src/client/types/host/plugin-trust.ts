// 由 Rust 宿主 ftai-plugin-host 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-host --test typescript

/**
 * 一条授权：用户允许这个插件（包名）用这项危险的能力。
 */
export type PluginGrant = { plugin: string, capability: Capability, 
/**
 * 给哪位 FtAi 用户（用户 id）：只有随登录的用户而变的能力（[`per_user`]）带，其余为 None。
 */
user?: string, };

/**
 * 一项能力。名字就是插件在 `ftai.capabilities` 里写的字符串。位集合是 u16（[`Capabilities`]），最多 16 项。
 */
export type Capability = "tools.intercept" | "approval.observe" | "prompt.rewrite" | "llm.rewrite" | "permissions.set" | "credentials.shared" | "web.routes" | "sessions.history" | "presets.register" | "permissions.full-access" | "approval.answer" | "ftshare.token";

/**
 * 「插件权限」的设置，也是文件的格式。
 */
export type PluginTrust = { 
/**
 * 用户给插件的授权，按插件名与能力排序；只有危险的能力（[`Capability::dangerous`]）。
 */
grants: Array<PluginGrant>, 
/**
 * 可信的 Host，规范化后的写法（小写；`host`、`host:port` 或 `*.example.com`），按添加的顺序。
 */
trustedHosts: Array<string>, };

/**
 * 等用户答的一条授权请求，桌面端按到达的顺序一次弹一个。
 */
export type GrantRequest = { id: string, 
/**
 * 发起的插件（包名）。
 */
plugin: string, 
/**
 * 请求的危险能力：切到完全访问，或取 FTShare 令牌。
 */
capability: Capability, 
/**
 * 要切到完全访问的会话；与会话无关的请求（FTShare 令牌）没有。
 */
sessionId?: string, };

/**
 * 用户对一条请求的答复：只允许这一次、以后都允许这个插件、拒绝。
 */
export type GrantAnswer = "once" | "always" | "deny";
