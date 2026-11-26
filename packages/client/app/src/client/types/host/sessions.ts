// 由 Rust 宿主 ftai-plugin-sessions 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-sessions --test typescript

/**
 * 一个侧聊：会话 id，与侧聊自己的内容从哪个事件之后开始（之前是分叉时继承的主对话历史）。
 */
export type SideChat = { sessionId: string, startSeq: number, };
