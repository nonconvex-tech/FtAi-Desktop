// 由 Rust 宿主 ftai-plugin-workspace-changes 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-workspace-changes --test typescript

export const WORKSPACE_CHANGES_RECORD = "plugin:ftai/workspace-changes";

/**
 * 一轮里改动的一个文件（记录的 `files` 的一项）。字段与顺序同 0.12 的 `changedFile`：`binary`、`oversized` 只在为真时写。
 */
export type WorkspaceChangedFile = { 
/**
 * 在工作目录内为相对路径，否则为绝对路径。
 */
path: string, 
/**
 * 排序键与标签：工作目录内的相对路径、仓库内工作目录之上的 `../` 路径、家目录下的 `~` 路径，其余为绝对路径。
 * 始终用斜杠分隔。
 */
display: string, status: WorkspaceChangeStatus, 
/**
 * 改名前的路径，规则同 `path`。
 */
oldPath?: string, 
/**
 * 新增行数；二进制或超限的文件为 0。
 */
added: number, 
/**
 * 删除行数；二进制或超限的文件为 0。
 */
deleted: number, binary?: boolean, oversized?: boolean, 
/**
 * 轮次开始时的内容。
 */
before: WorkspaceContentSource, 
/**
 * 轮次结束时的内容。
 */
after: WorkspaceContentSource, };

/**
 * 文件在这一轮里的变化。
 */
export type WorkspaceChangeStatus = "added" | "modified" | "deleted" | "renamed";

/**
 * 一侧内容在哪里：轮次开始或结束时的快照树、文件工具改动前后的整文件副本，或者这一侧没有文件。
 */
export type WorkspaceContentSource = { "kind": "absent" } | { "kind": "oversized" } | { "kind": "unavailable" } | { "kind": "capture", id: string, binary: boolean, } | { "kind": "snapshot", tree: string, path: string, };

/**
 * 一个文件轮次开始与结束时的内容。
 */
export type WorkspaceFileContents = { before: WorkspaceFileSide, after: WorkspaceFileSide, };

/**
 * 一侧的内容。
 */
export type WorkspaceFileSide = { "kind": "absent" } | { "kind": "text", text: string, } | { "kind": "binary" } | { "kind": "oversized" };
