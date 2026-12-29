// 由 Rust 宿主 ftai-plugin-credentials-keyring 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-credentials-keyring --test typescript

export type CredentialStoreState = { "kind": "saved" } | { "kind": "temporary", why: Unusable, };

export type Unusable = "locked" | "system";

/**
 * 从空的开始之后，这样东西还打不打得开。
 */
export type CredentialStoreImpact = { name: Named, outcome: CredentialStoreOutcome, };

export type CredentialStoreOutcome = "kept" | "lost" | "unknown";

/**
 * 给用户看的名字，中英两份。
 */
export type Named = { en: string, zh: string, };
