// 由 Rust 宿主 ftai-plugin-terminal-controller 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-terminal-controller --test typescript

/**
 * 一个经执行环境核对过的 shell。
 */
export type TerminalShell = { path: string, args: Array<string>, name: string, };

/**
 * 会话当前的目录与终端上限；保留着的终端各自用自己起进程时的目录。
 */
export type TerminalEnvironment = { 
/**
 * 日志里记的当前目录，不做文件系统核对。
 */
cwd: string, maxInputBytes: number, maxCols: number, maxRows: number, scrollback: number, };

/**
 * 宿主持有的终端状态；进程退出后不会另起一个 shell 顶替。
 */
export type WebTerminalInfo = { id: string, title: string, shell: TerminalShell, 
/**
 * 起进程时的工作目录；shell 里 cd 不改它。
 */
cwd: string, cols: number, rows: number, state: TerminalState, exitCode: number | null, error?: string, controllerId?: string, };

export type TerminalState = "running" | "exited" | "failed";

/**
 * 同一个 id 的创建是幂等的；关掉的 id 不能再建。
 */
export type TerminalCreateRequest = { 
/**
 * shell 列表里给出的路径；不给时用执行环境的默认 shell。
 */
shellPath?: string | null, id: string, cols: number, rows: number, };

/**
 * 每次接上先给完整的屏幕，再按序给输出与状态变化。
 */
export type TerminalFrame = { "type": "snapshot", sequence: number, screen: string, info: WebTerminalInfo, } | { "type": "output", sequence: number, data: string, } | { "type": "state", info: WebTerminalInfo, };

/**
 * 一个窗口持有终端的确认（不拿屏幕也不拿输入）。
 */
export type TerminalRetentionFrame = { "type": "retained" };
