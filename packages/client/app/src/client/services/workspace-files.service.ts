import type { ContentSearchMatch, ProjectDirectory } from "@/types/host/files";
import { call, hasDesktopBridge } from "@/lib/ipc";
import { shellIpc } from "@shared/ipc/shell";
import { fileWatchService, type StopFileWatch } from "./file-watch.service";
import { ftaiFiles } from "./rust/files.rust";

/** 工作区文件树的单个条目。 */
export interface WorkspaceDirEntry {
  name: string;
  /** 绝对路径，'/' 分隔 */
  path: string;
  isDir: boolean;
}

export type CreatedProjectDir = ProjectDirectory;

export interface WorkspaceSearchHit {
  /** 相对工作区根的路径，'/' 分隔；indices 下标基于此字符串 */
  path: string;
  fullPath: string;
  fileName: string;
  isDir: boolean;
  score: number;
  /** 模糊匹配命中的位置（`path` 的字符串下标，升序），用于高亮 */
  indices: number[];
}

export interface WorkspaceContentSearchFile {
  /** 相对工作区根的路径，'/' 分隔 */
  path: string;
  fullPath: string;
  fileName: string;
  matches: ContentSearchMatch[];
}

export interface WorkspaceContentSearchResult {
  files: WorkspaceContentSearchFile[];
  totalMatches: number;
  truncated: boolean;
}

/** 进行中的搜索按调用方给的 token 记下，新的同 token 搜索与 `cancelSearch` 都中止它。 */
const searches = new Map<string, AbortController>();

/**
 * 规范化绝对路径（POSIX、Windows 盘符、UNC），统一为 '/' 分隔；非绝对路径返回 null。
 * `.` 与 `..` 按路径语义折叠，越过根时停在根上，与 path.resolve 一致。
 */
function normalizeAbsolutePath(path: string): string | null {
  const slashed = path.replace(/\\/g, "/");
  const prefix = /^(?:[A-Za-z]:\/|\/+)/.exec(slashed)?.[0];
  if (!prefix) return null;
  const parts: string[] = [];
  for (const part of slashed.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return prefix + parts.join("/");
}

/**
 * 解析要浏览的目录：`dir` 可以是相对工作区根的路径，也可以是文件树条目的绝对路径。
 * 按字面路径拦截 `..` 越出工作区根；宿主列目录本身不限制范围。
 */
function resolveWorkspaceDirectory(root: string, dir?: string): string {
  const normalizedRoot = normalizeAbsolutePath(root);
  if (!normalizedRoot) throw new Error("workspace_path_invalid");
  const target = dir
    ? normalizeAbsolutePath(dir) ?? normalizeAbsolutePath(`${normalizedRoot}/${dir}`)
    : normalizedRoot;
  const rootPrefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  if (!target || (target !== normalizedRoot && !target.startsWith(rootPrefix))) {
    throw new Error("workspace_path_outside_root");
  }
  return target;
}

/** 目录按层列举（含隐藏文件）；全工作区搜索交给宿主，遵守仓库忽略规则。经宿主的 files 插件。 */
export const workspaceFilesService = {
  /**
   * 只列一层，目录在前、按名称排序。根路径非绝对路径以 `workspace_path_invalid` 失败，
   * 越出工作区根为 `workspace_path_outside_root`，读目录失败为 `workspace_directory_unavailable`。
   */
  async listDir(root: string, dir?: string): Promise<WorkspaceDirEntry[]> {
    const target = resolveWorkspaceDirectory(root, dir);
    const entries = await ftaiFiles.list(target).catch(() => {
      throw new Error("workspace_directory_unavailable");
    });
    const base = target.endsWith("/") ? target : `${target}/`;
    return entries
      .map((entry) => ({ name: entry.name, path: `${base}${entry.name}`, isDir: entry.isDirectory }))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir)
        || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  },
  /**
   * 同一 token 的新搜索中止上一次；被中止的搜索返回空结果或失败，取消与结果返回可能交错，
   * 调用方仍需用 requestId 丢弃过期响应。
   */
  async search(root: string, query: string, cancellationToken?: string): Promise<WorkspaceSearchHit[]> {
    if (!root || !query.trim()) return [];
    const controller = new AbortController();
    if (cancellationToken) {
      searches.get(cancellationToken)?.abort();
      searches.set(cancellationToken, controller);
    }
    try {
      const hits = await ftaiFiles.search([root], query, controller.signal);
      const base = root.replace(/\\/g, "/").replace(/\/$/, "");
      return hits.map((hit) => ({
        path: hit.path,
        fullPath: `${base}/${hit.path}`,
        fileName: hit.fileName,
        isDir: hit.isDirectory,
        score: hit.score,
        indices: hit.indices,
      }));
    } finally {
      if (cancellationToken && searches.get(cancellationToken) === controller) searches.delete(cancellationToken);
    }
  },
  /**
   * 非递归地监听文件树列过的目录，每批变化回调一次要重列的目录（调用方传入时的写法）：变化路径的上级目录，以及变化的目录
   * 本身（被删除或换了类型），只含监听中的。宿主报的路径沿用平台写法（Windows 上是反斜杠），按规范化后的 '/' 写法对应回来。
   * 宿主重启后断开期间的变化无从得知，补发的空通知按全部目录都变了处理。
   */
  async watchDirs(dirs: string[], onChange: (dirs: string[]) => void): Promise<StopFileWatch> {
    const watched = new Map<string, string>();
    for (const dir of dirs) {
      const normalized = normalizeAbsolutePath(dir);
      if (normalized && !watched.has(normalized)) watched.set(normalized, dir);
    }
    return fileWatchService.watch([...watched.values()].map((path) => ({ path })), (paths) => {
      if (!paths.length) {
        onChange([...watched.values()]);
        return;
      }
      const changed = new Set<string>();
      for (const path of paths) {
        const normalized = normalizeAbsolutePath(path);
        if (!normalized) continue;
        for (const dir of [normalizeAbsolutePath(`${normalized}/..`), normalized]) {
          const original = dir && watched.get(dir);
          if (original) changed.add(original);
        }
      }
      if (changed.size) onChange([...changed]);
    });
  },
  /** 在 ~/Projects 下创建（或复用）同名目录；失败以 `project_dir_create_failed` 抛出，由调用方翻译。 */
  async createProjectDir(name: string): Promise<CreatedProjectDir> {
    return ftaiFiles.createProjectDirectory(name).catch(() => {
      throw new Error("project_dir_create_failed");
    });
  },
  async cancelSearch(cancellationToken: string): Promise<void> {
    searches.get(cancellationToken)?.abort();
    searches.delete(cancellationToken);
  },
  /** 工作区全文内容搜索：同 token 的新搜索自动中止前一次请求。 */
  async searchContent(
    root: string,
    query: string,
    options?: { caseSensitive?: boolean; maxMatches?: number; cancellationToken?: string },
  ): Promise<WorkspaceContentSearchResult> {
    if (!root || !query.trim()) {
      return { files: [], totalMatches: 0, truncated: false };
    }
    const token = options?.cancellationToken;
    const controller = new AbortController();
    if (token) {
      searches.get(token)?.abort();
      searches.set(token, controller);
    }
    try {
      const result = await ftaiFiles.searchContent(
        [root],
        query,
        {
          caseSensitive: options?.caseSensitive,
          maxMatches: options?.maxMatches,
        },
        controller.signal,
      );
      const base = root.replace(/\\/g, "/").replace(/\/$/, "");
      return {
        files: result.files.map((file) => {
          const slash = file.path.lastIndexOf("/");
          return {
            path: file.path,
            fullPath: `${base}/${file.path}`,
            fileName: slash >= 0 ? file.path.slice(slash + 1) : file.path,
            matches: file.matches,
          };
        }),
        totalMatches: result.totalMatches,
        truncated: result.truncated,
      };
    } finally {
      if (token && searches.get(token) === controller) searches.delete(token);
    }
  },
  /** 在工作区内新建文件（校验路径不得越出工作区根）。 */
  async createFile(root: string, relativeOrAbsolutePath: string, text = ""): Promise<string> {
    const target = resolveWorkspaceDirectory(root, relativeOrAbsolutePath);
    await ftaiFiles.createFile(target, text);
    return target;
  },
  /** 在工作区内新建目录（校验路径不得越出工作区根）。 */
  async createDir(root: string, relativeOrAbsolutePath: string): Promise<string> {
    const target = resolveWorkspaceDirectory(root, relativeOrAbsolutePath);
    await ftaiFiles.createDir(target);
    return target;
  },
  /** 重命名工作区内的文件或目录（源和目标路径均须落在工作区根内）。 */
  async rename(root: string, fromPath: string, toPath: string): Promise<string> {
    const from = resolveWorkspaceDirectory(root, fromPath);
    const to = resolveWorkspaceDirectory(root, toPath);
    await ftaiFiles.rename(from, to);
    return to;
  },
  /**
   * 将工作区内的文件或目录移入系统回收站（严禁越出根或删除根本身）。
   * 桌面端优先调用 Electron 原生 `shell.trashItem`（保留 Finder 放回 / Windows 回收站），
   * 无桌面桥接时回退到 Rust 宿主 `ftaiFiles.trash`。
   */
  async trash(root: string, targetPath: string): Promise<void> {
    const normalizedRoot = normalizeAbsolutePath(root);
    const target = resolveWorkspaceDirectory(root, targetPath);
    if (!normalizedRoot || target === normalizedRoot) {
      throw new Error("workspace_path_invalid");
    }
    if (hasDesktopBridge()) {
      const ok = await call(shellIpc.trashItem, { path: target }).catch(() => false);
      if (ok) return;
    }
    await ftaiFiles.trash(target);
  },
};
