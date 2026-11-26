// 由 Rust 宿主 ftai-plugin-files 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-files --test typescript

/**
 * 目录里的一项。类型跟随符号链接取，读不到元数据的项（如断开的链接）不列出。
 */
export type DirectoryEntry = { name: string, isDirectory: boolean, isFile: boolean, };

/**
 * 文件元数据。除 `isSymlink` 外都跟随符号链接取；时间是 Unix 毫秒，取不到时为 0。
 */
export type FileMetadata = { isDirectory: boolean, isFile: boolean, isSymlink: boolean, size: number, createdAtMs: number, modifiedAtMs: number, };

/**
 * 文件内容：宿主协议只有 JSON 文本帧，字节以 base64 放在 `data` 里（0.12 是 Typert 的二进制附件）。
 */
export type FileContent = { data: string, };

/**
 * 新建空白项目所用的目录：trim 后的名字与绝对路径。
 */
export type ProjectDirectory = { name: string, path: string, };

/**
 * 一个监听目标：绝对路径；目录默认只监听直接子项，`recursive` 时监听整棵子树。
 */
export type WatchTarget = { path: string, recursive?: boolean, };

/**
 * 监听流的一帧。全部目标就位后先推一次 `ready`，之后每批变化推一次 `changed`（200ms 内的变化合并为一批）。
 */
export type WatchFrame = { "kind": "ready" } | { "kind": "changed", paths: Array<string>, };

/**
 * 模糊搜索的一条结果。
 */
export type SearchHit = { 
/**
 * 命中所在的搜索根，原样回传。
 */
root: string, 
/**
 * 相对搜索根的路径，`/` 分隔。
 */
path: string, fileName: string, isDirectory: boolean, score: number, 
/**
 * `path` 里命中的字符位置（JavaScript 字符串下标，升序），用于高亮。
 */
indices: Array<number>, };
