// 由 Rust 宿主 ftai-agent 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-agent --test typescript

export type SessionSearchResult = { 
/**
 * 按相关程度排好：标题有全部关键词的在前，其次同一条消息有全部关键词的，最后是分散的；同一档按会话的更新时间从新到旧。
 */
hits: Array<SessionSearchHit>, 
/**
 * 首次建索引还没做完，正文结果可能不全。
 */
indexing: boolean, };

/**
 * 命中的一个会话，每个会话只有一条。`snippet` 到 `matched_at` 只在正文有命中时才有，说的是同一条消息。
 */
export type SessionSearchHit = { sessionId: string, matchKind: SessionSearchMatchKind, 
/**
 * 关键词分散在会话的不同消息（或标题）里，没有一条消息全部命中：排在后面。
 */
scattered: boolean, snippet?: string, role?: SessionSearchRole, 
/**
 * 命中的消息在会话日志里的 seq。
 */
messageSeq?: number, 
/**
 * 命中的消息的时间（毫秒）。
 */
matchedAt?: number, };

/**
 * 命中在标题还是正文里。
 */
export type SessionSearchMatchKind = "title" | "content" | "both";

export type SessionSearchRole = "user" | "assistant";
