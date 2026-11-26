// 由 Rust 宿主 ftai-plugin-storage-usage 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-storage-usage --test typescript

/**
 * 一类数据的用量。
 */
export type StorageCategoryUsage = { 
/**
 * 其中文件的逻辑大小之和（字节）。
 */
bytes: number, } & ({ "kind": "core", id: StorageCoreCategory, } | { "kind": "feature", plugin: string, });

/**
 * 核心的一类，名称由界面翻译。
 */
export type StorageCoreCategory = "sessions" | "attachments" | "worktrees" | "plugins" | "capabilities" | "dataSources" | "browser" | "cache" | "logs" | "other";
