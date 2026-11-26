// 由 Rust 宿主 ftai-plugin-memory 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-memory --test typescript

/**
 * 记忆作用域：按项目隔离或按账号全局共享。
 */
export type MemoryScope = "project" | "account";

/**
 * 当前账号级全局记忆槽位信息，用于设置页展示来源与状态。
 */
export type MemoryAccountInfo = { 
/**
 * 目录槽位名（`local` 或 `u-<userId>`）。
 */
slot: string, 
/**
 * 当前是否已登录 FtAi 账号（未登录时使用本地默认槽 `local`）。
 */
signedIn: boolean, };

/**
 * 记忆索引里的一条。
 */
export type MemoryEntry = { 
/**
 * 文件名去掉 `.md`，查看与删除时用它指代这一条。
 */
name: string, title: string, description: string, };

/**
 * 一条记忆的正文：去掉文件开头的 YAML 头（名字、说明与类型已在列表里），超长时截断。
 */
export type MemoryContent = { content: string, truncated: boolean, };

/**
 * 整理预览中的一条新增或更新操作。
 */
export type ConsolidationUpsertPreview = { name: string, 
/**
 * `"create"` 或 `"update"`。
 */
action: string, title: string, description: string, memoryType: string, content: string, why?: string, howToApply?: string, };

/**
 * 整理预览中的一条删除操作。
 */
export type ConsolidationDeletePreview = { name: string, title?: string, reason: string, };

/**
 * 手动整理预览结果，供用户在设置页审阅后再确认应用。
 */
export type ConsolidationPreview = { previewId: string, scope: MemoryScope, summary: string, upserts: Array<ConsolidationUpsertPreview>, deletes: Array<ConsolidationDeletePreview>, unchangedCount: number, hasChanges: boolean, };

/**
 * 应用整理方案后的结果统计。
 */
export type ConsolidationApplyResult = { created: number, updated: number, deleted: number, summary: string, };
