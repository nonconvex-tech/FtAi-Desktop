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

/**
 * 带内容哈希与安全策略标记的文本读取结果：供文件面板轻量编辑器实现自动保存乐观并发锁。
 */
export type CheckedTextRead = { exists: boolean, isDirectory: boolean, tooLarge: boolean, binary: boolean, text: string | null, 
/**
 * 原始字节的 SHA-256 十六进制摘要；不存在、超限或二进制时为 None。
 */
hash: string | null, sizeBytes: number, 
/**
 * 解码时出现 U+FFFD 替换字符（源字节不是合法 UTF-8），避免静默覆盖原字节。
 */
hasReplacementChars: boolean, 
/**
 * 受保护配置文件或含替换字符的文件禁用自动保存，必须由用户显式点击「保存」。
 */
savesOnlyOnPress: boolean, };

/**
 * 带 `expectedHash` 冲突检测的文本写入结果。
 */
export type WriteTextCheckedResult = { "status": "ok", hash: string, sizeBytes: number, } | { "status": "conflict", currentHash: string, } | { "status": "missing" } | { "status": "denied", reason: string, };

/**
 * 工作区全文搜索的单条行命中。
 */
export type ContentSearchMatch = { 
/**
 * 1-based 行号。
 */
line: number, 
/**
 * 1-based 列号（按 UTF-16 代码单元计数，供编辑器定位）。
 */
column: number, 
/**
 * 命中在 `preview` 里的 UTF-16 起始下标。
 */
matchStart: number, 
/**
 * 命中在 `preview` 里的 UTF-16 长度。
 */
matchLength: number, 
/**
 * 裁剪后的单行上下文预览。
 */
preview: string, };

/**
 * 工作区全文搜索按文件分组的命中列表。
 */
export type ContentSearchFile = { root: string, 
/**
 * 相对搜索根的路径，`/` 分隔。
 */
path: string, matches: Array<ContentSearchMatch>, };

/**
 * 工作区全文搜索返回结果。
 */
export type ContentSearchResult = { files: Array<ContentSearchFile>, totalMatches: number, truncated: boolean, };
