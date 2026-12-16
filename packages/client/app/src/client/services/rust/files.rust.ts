/**
 * 按路径的文件操作：Rust 宿主的核心插件 files（宿主协议 `ftaiFiles.*`，apps/rust-host/plugins/files），方法与 0.12 的
 * remote 一一对应，参数改按名字传。失败抛 `RustHostError`，错误码同 0.12（`ftai-files/*`）。
 * 读出的字节经宿主协议是 base64（JSON 帧里没有二进制），这里解回 `Uint8Array`，调用方拿到的形状同 0.12。
 */
import type {
  CheckedTextRead,
  ContentSearchResult,
  DirectoryEntry,
  FileContent,
  FileMetadata,
  ProjectDirectory,
  SearchHit,
  WatchFrame,
  WatchTarget,
  WriteTextCheckedResult,
} from "@/types/host/files";
import { base64ToBytes, bytesToBase64 } from "@/lib/base64";
import { rustRequest, rustStream } from "./rust-client";

export const ftaiFiles = {
  list: (path: string): Promise<DirectoryEntry[]> => rustRequest("ftaiFiles.list", { path }),
  stat: (path: string): Promise<FileMetadata> => rustRequest("ftaiFiles.stat", { path }),
  async read(path: string): Promise<{ data: Uint8Array<ArrayBuffer> }> {
    const { data } = await rustRequest<FileContent>("ftaiFiles.read", { path });
    return { data: base64ToBytes(data) };
  },
  writeText: (path: string, text: string): Promise<void> => rustRequest("ftaiFiles.writeText", { path, text }),
  /** 读取带 SHA-256 哈希与受保护标记的文本快照，供轻量编辑器自动保存并发检测。 */
  readTextChecked: (path: string): Promise<CheckedTextRead> =>
    rustRequest("ftaiFiles.readTextChecked", { path }),
  /** 带 `expectedHash` 冲突锁的文本写入：冲突/缺失/无权限返回结构化状态而非抛错。 */
  writeTextChecked: (
    path: string,
    text: string,
    expectedHash?: string | null,
  ): Promise<WriteTextCheckedResult> =>
    rustRequest("ftaiFiles.writeTextChecked", {
      path,
      text,
      expectedHash: expectedHash ?? null,
    }),
  createFile: (path: string, text = ""): Promise<void> =>
    rustRequest("ftaiFiles.createFile", { path, text }),
  createDir: (path: string): Promise<void> =>
    rustRequest("ftaiFiles.createDir", { path }),
  rename: (from: string, to: string): Promise<void> =>
    rustRequest("ftaiFiles.rename", { from, to }),
  trash: (path: string): Promise<void> =>
    rustRequest("ftaiFiles.trash", { path }),
  /** 工作区全文内容搜索，遵循仓库 .gitignore / .ignore / .rgignore 规则。 */
  searchContent: (
    roots: string[],
    query: string,
    options?: { caseSensitive?: boolean; maxMatches?: number },
    signal?: AbortSignal,
  ): Promise<ContentSearchResult> =>
    rustRequest(
      "ftaiFiles.searchContent",
      {
        roots,
        query,
        caseSensitive: options?.caseSensitive ?? false,
        maxMatches: options?.maxMatches,
      },
      signal,
    ),
  /** 写二进制；宿主协议是 JSON 文本帧，字节以 base64 传，与 `read` 对称。 */
  writeBytes: (path: string, bytes: Uint8Array): Promise<void> => rustRequest("ftaiFiles.writeBytes", { path, data: bytesToBase64(bytes) }),
  createProjectDirectory: (name: string): Promise<ProjectDirectory> => rustRequest("ftaiFiles.createProjectDirectory", { name }),
  /** 监听：每一帧交给 `onFrame`；宿主断开时以 `RustHostError` 拒绝，`signal` 中止时取消。 */
  watch: (targets: WatchTarget[], onFrame: (frame: WatchFrame) => void, signal: AbortSignal): Promise<void> =>
    rustStream("ftaiFiles.watch", { targets }, onFrame, signal),
  search: (roots: string[], query: string, signal?: AbortSignal): Promise<SearchHit[]> =>
    rustRequest("ftaiFiles.search", { roots, query }, signal),
};
