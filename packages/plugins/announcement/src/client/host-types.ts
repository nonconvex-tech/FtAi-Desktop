// 由 Rust 宿主 ftai-plugin-announcement 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-announcement --test typescript

/**
 * 触达的种类：展示过、用户关掉了。
 */
export type AnnouncementReceiptAction = "impression" | "dismiss";

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;
