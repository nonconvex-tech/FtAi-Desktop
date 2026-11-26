// 由 Rust 宿主 ftai-plugin-host 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-host --test typescript

/**
 * 一个受管控功能的可用性。
 */
export type FeatureAvailability = { 
/**
 * 当前账号、版本与平台能不能用；不能用时整行停用，「功能」页不列。
 */
available: boolean, 
/**
 * 配置的受众只有内部用户：入口与页标题旁显示「内部」标记。
 */
internalOnly: boolean, };
