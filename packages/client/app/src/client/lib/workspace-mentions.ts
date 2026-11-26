export const WORKSPACE_MENTION_LIMIT = 8;

export interface WorkspaceMention {
  path: string;
  fullPath: string;
  isDir: boolean;
}

/** 目录浏览只接受工作区内的相对路径；保留大小写以兼容区分大小写的文件系统。 */
export function workspaceMentionQuery(query: string):
  | { kind: "directory"; path: string }
  | { kind: "search"; query: string }
  | { kind: "invalid" } {
  const path = query.replace(/\\/g, "/");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.split("/").includes("..")) {
    return { kind: "invalid" };
  }
  if (!path || path.endsWith("/")) {
    return { kind: "directory", path: path.split("/").filter((part) => part && part !== ".").join("/") };
  }
  return { kind: "search", query: path.replace(/^\.\//, "") };
}

export function workspaceMentionLabel(entry: WorkspaceMention): string {
  return `${entry.path}${entry.isDir && !entry.path.endsWith("/") ? "/" : ""}`;
}

/** 用标准本地链接承载引用，草稿、队列与消息编辑沿用已有序列化；只编码路径，不读取文件。 */
export function serializeWorkspaceMention(entry: WorkspaceMention): string {
  const label = workspaceMentionLabel(entry).replace(/[\\[\]]/g, "\\$&").replace(/[\r\n]/g, " ");
  const path = entry.fullPath.replace(/\\/g, "/").replace(/\/$/, "");
  const encoded = path.split("/").map((part, index) => {
    // 盘符冒号属于 file URL 的路径结构，文件名里的括号、#、% 等均按字面量编码。
    if (index === 0 && /^[A-Za-z]:$/.test(part)) return part;
    return encodeURIComponent(part).replace(/\(/g, "%28").replace(/\)/g, "%29");
  }).join("/");
  const prefix = path.startsWith("//") ? "file:" : path.startsWith("/") ? "file://" : "file:///";
  // 本地链接已有文件类型图标，标签直接显示路径，避免与 @ 重复表达引用身份。
  return `[${label}](${prefix}${encoded}${entry.isDir ? "/" : ""})`;
}
