// 由 Rust 宿主 ftai-plugin-chatgpt 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-chatgpt --test typescript

export type Issue = "denied" | "timeout" | "browser" | "callback" | "identity" | "network" | "storage" | "permission" | "limited" | "restricted" | "expired" | "unavailable" | "unsupported" | "revocation" | "noModels" | "busy" | "client";

export type AccountState = "authorized" | "identityOnly" | "signedOut" | "expired" | "limited" | "restricted";

export type Account = { id: string, email: string | null, label: string, state: AccountState, };

export type Model = { id: string, name: string, images: boolean, reasoningEfforts: Array<string>, };

export type Status = { revision: number, accounts: Array<Account>, currentId: string | null, models: Array<Model>, signingIn: boolean, issue: Issue | null, loading: boolean, };
