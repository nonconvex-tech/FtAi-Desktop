// 由 Rust 宿主 ftai-plugin-host 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-host --test typescript

/**
 * 磁盘上这个插件是谁的，决定存储空间页怎么列它。
 */
export type PluginStorageOwner = "installed" | "bundled" | "profile" | "uninstalled";

/**
 * 一个插件在本机的缓存与数据。
 */
export type PluginStorage = { 
/**
 * 包名。
 */
name: string, owner: PluginStorageOwner, 
/**
 * 桌面端装着的插件包里的名称（`locale/*.json` 的 `meta.title`），按小写的语言 id；没有时不给。
 */
title?: { [key in string]: string }, 
/**
 * 缓存目录里文件的逻辑大小之和（字节），统计规则同设置页「存储空间」（docs/features/storage-usage.md）。
 */
cacheBytes: number, 
/**
 * 数据目录里的，同上。
 */
dataBytes: number, };
