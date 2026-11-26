/**
 * `ftai_app.send_file` 调用在对话里的展示数据解析。
 *
 * 历史会话可能只有工具调用参数、没有结构化结果：这种情况下按 `paths` 重建，
 * 类型只能靠扩展名推断，大小留给界面现查。调用明确失败时整次不显示，保证
 * “一个文件有问题就一张都不展示”的语义在重放历史时同样成立。
 */

import type { ChatItem } from "@/types";
import { isImageFilePath, resolveFileReference } from "./local-file-reference";

export interface SendFileDisplayFile {
  path: string;
  kind: "image" | "file";
  size: number | null;
}

export interface SendFileDisplayPayload {
  caption: string | null;
  files: SendFileDisplayFile[];
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function captionOf(item: Extract<ChatItem, { type: "dynamicToolCall" }>): string | null {
  const args = item.arguments;
  if (!isRecord(args) || typeof args.caption !== "string") return null;
  const caption = args.caption.trim();
  return caption || null;
}

function pathsOf(item: Extract<ChatItem, { type: "dynamicToolCall" }>): string[] | null {
  const args = item.arguments;
  if (!isRecord(args) || !Array.isArray(args.paths)) return null;
  if (!args.paths.every((path) => typeof path === "string" && path.trim())) return null;
  return args.paths as string[];
}

function successfulFiles(item: Extract<ChatItem, { type: "dynamicToolCall" }>): SendFileDisplayFile[] | null {
  const text = (item.contentItems ?? []).find((content) => content.type === "inputText")?.text;
  if (!text) return null;
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(result)) return null;
  if (result.status === "error") return null;
  if (result.status !== "ok" || !Array.isArray(result.files) || result.files.length === 0) return null;
  const files: SendFileDisplayFile[] = [];
  for (const value of result.files) {
    if (!isRecord(value) || typeof value.path !== "string" || !value.path.trim()) return null;
    if (value.kind !== "image" && value.kind !== "file") return null;
    if (typeof value.size !== "number" || !Number.isFinite(value.size) || value.size < 0) return null;
    files.push({ path: value.path, kind: value.kind, size: value.size });
  }
  return files;
}

function failedResult(item: Extract<ChatItem, { type: "dynamicToolCall" }>): boolean {
  const text = (item.contentItems ?? []).find((content) => content.type === "inputText")?.text;
  if (!text) return false;
  try {
    const result: unknown = JSON.parse(text);
    return isRecord(result) && result.status === "error";
  } catch {
    return false;
  }
}

/** 参数里的相对路径要按消息所属对话的 cwd 还原，绝对路径与 file:// 不受影响。 */
function filesFromArguments(
  item: Extract<ChatItem, { type: "dynamicToolCall" }>,
  cwd?: string | null,
): SendFileDisplayFile[] | null {
  const paths = pathsOf(item);
  if (!paths) return null;
  return paths.map((path) => {
    const resolution = resolveFileReference(path, cwd);
    const resolvedPath = resolution.kind === "local" ? resolution.path : path;
    return {
      path: resolvedPath,
      kind: isImageFilePath(resolvedPath) ? "image" : "file",
      size: null,
    };
  });
}

export function isSendFileItem(item: ChatItem): boolean {
  return item.type === "dynamicToolCall" && item.namespace === "ftai_app" && item.tool === "send_file";
}

/**
 * `cwd` 只在历史记录缺少结构化结果、需要从工具参数重建相对路径时使用；
 * 成功结果里的路径已经是规范化绝对路径。
 */
export function sendFileDisplayPayload(
  item: ChatItem,
  cwd?: string | null,
): SendFileDisplayPayload | null {
  if (!isSendFileItem(item)) return null;
  const call = item as Extract<ChatItem, { type: "dynamicToolCall" }>;
  // 调用本身就失败时，参数仍然存在，若先按参数重建会误显示一份从未发出的文件。
  if (call.status === "failed" || call.success === false) return null;
  if (failedResult(call)) return null;
  const caption = captionOf(call);
  const files = successfulFiles(call) ?? filesFromArguments(call, cwd);
  if (!files || files.length === 0) return null;
  return { caption, files };
}
