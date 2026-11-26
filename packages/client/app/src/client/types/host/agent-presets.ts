// 由 Rust 宿主 ftai-agent 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-agent --test typescript

/**
 * 名册（0.12 的 `AgentPresetRoster`）：内置的在最前，其余按 `order`、id。
 */
export type AgentPresetRoster = { presets: Array<AgentPresetRow>, 
/**
 * 新会话不指定预设时用的：用户选的；它不在时是 `ftai`。
 */
defaultId: string, 
/**
 * 用户选的默认预设，不在名册里时也照样给出（界面据此提示「选的预设不在」）；没选过时没有。
 */
selectedDefault?: string, };

/**
 * 名册里的一行（0.12 的 `AgentPresetRow`）。
 */
export type AgentPresetRow = { id: string, name?: string, description?: string, order?: number, 
/**
 * 新会话不指定预设时用它。
 */
isDefault: boolean, 
/**
 * 内置的 `ftai`：名字与说明由界面按语言给。
 */
builtin: boolean, 
/**
 * 注册它的插件；内置的没有。
 */
plugin?: string, };
