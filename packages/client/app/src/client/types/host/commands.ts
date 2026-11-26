// 由 Rust 宿主 ftai-agent 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-agent --test typescript

/**
 * 命令的描述，不含处理函数。
 */
export type CommandDescriptor = { 
/**
 * 插件给的稳定身份。
 */
definitionId?: string, 
/**
 * 小写的命令名，不带斜杠。
 */
name: string, description: string, input?: CommandInputDescriptor, };

/**
 * 命令的可选输入。
 */
export type CommandInputDescriptor = { 
/**
 * 用户输入之前显示的提示。
 */
hint: string, };

/**
 * 一次执行：结局与它的编号。
 */
export type CommandExecution = { commandId: string, result: CommandResult, };

/**
 * 命令的结局，由发起它的界面直接显示。
 */
export type CommandResult = { "kind": "success", text?: string, 
/**
 * 拥有更完整呈现的那条会话事件。
 */
sourceEventSeq?: number, } | { "kind": "error", text: string, };
