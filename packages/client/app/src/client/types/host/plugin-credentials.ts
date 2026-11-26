// 由 Rust 宿主 ftai-plugin-host 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-host --test typescript

/**
 * 一个插件与它读的一个引用名：一条允许或一条请求。
 */
export type CredentialAccessEntry = { 
/**
 * 插件名（包名）。
 */
plugin: string, 
/**
 * 引用名（环境变量名）。
 */
reference: string, };

/**
 * 设置页看到的凭据访问：用户允许过的，与这次运行里插件读过、还没允许的（按插件与引用名排好）。
 */
export type CredentialAccessSnapshot = { grants: Array<CredentialAccessEntry>, requests: Array<CredentialAccessEntry>, };
