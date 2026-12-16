// 由 Rust 宿主 ftai-plugin-personalization 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-personalization --test typescript

/**
 * 基础风格与语气。`Default` 不改变模型平时的写法。
 */
export type BaseStyle = "default" | "professional" | "friendly" | "candid" | "efficient";

/**
 * 一项特征的程度：比平时少、平时（不注入）、比平时多。
 */
export type TraitLevel = "less" | "default" | "more";

/**
 * 个性化设置。回复风格全部为默认时提示词里没有风格段。
 */
export type Personalization = { baseStyle: BaseStyle, 
/**
 * 亲切程度。
 */
warmth: TraitLevel, 
/**
 * 热情程度。
 */
enthusiasm: TraitLevel, 
/**
 * 标题和列表。
 */
headersAndLists: TraitLevel, 
/**
 * 表情符号。
 */
emoji: TraitLevel, gitCommitAttribution: boolean, };

/**
 * 个人说明的当前内容。
 */
export type UserInstructions = { 
/**
 * 文件的绝对路径（设置页用来在文件管理器里显示）。
 */
path: string, 
/**
 * 没有文件时为空串。
 */
content: string, 
/**
 * 保存时允许的最多字符数。
 */
maxChars: number, 
/**
 * 共享目录里同样生效的 `AGENTS.md`：存在且有内容时给出它的路径。
 */
sharedPath?: string, };
