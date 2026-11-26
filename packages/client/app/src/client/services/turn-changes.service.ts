import type { WorkspaceFileContents } from "@/types/host/workspace-changes";
import type { TurnChangeSummary } from "@/types";
import { bytesToBase64 } from "@/lib/base64";
import { ftaiFiles } from "./rust/files.rust";
import { rustRequest } from "./rust/rust-client";

export type { WorkspaceFileContents as TurnFileContents, WorkspaceFileSide as TurnFileSide } from "@/types/host/workspace-changes";

/** 最近读过的内容条数：记录不会再变，同一文件反复悬停、展开不必重读；每条最多两份单文件上限（2 MiB）的全文。 */
const CONTENTS_CACHE_LIMIT = 24;
const contentsCache = new Map<string, Promise<WorkspaceFileContents | null>>();

/** 富预览读当前文件的上限，与文件查看面板一致。 */
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

const PREVIEW_MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  pdf: "application/pdf",
};

/** 与 path.extname 一致：以点开头的文件名（如 .env）没有扩展名。 */
function previewMimeType(path: string): string | undefined {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? undefined : PREVIEW_MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()];
}

/**
 * 本轮改动的两侧内容（经 Rust 宿主的 workspace-changes 插件），以及审阅面板富预览要的当前文件。
 */
export const turnChangesService = {
  /**
   * 记录里一个文件轮次开始与结束时的全文；对比由界面计算。
   * @param summary - 这一轮的改动记录。
   * @param index - 文件在记录里的下标。
   * @returns 两侧内容；记录或内容已经不在（存储被清理、仓库被删）时为 null。
   * @throws 宿主读取失败时。
   */
  contents(summary: Pick<TurnChangeSummary, "sessionId" | "seq">, index: number): Promise<WorkspaceFileContents | null> {
    const key = `${summary.sessionId}\0${String(summary.seq)}\0${String(index)}`;
    const cached = contentsCache.get(key);
    if (cached) {
      // 最近用过的排到最后，淘汰时先丢最久没用的
      contentsCache.delete(key);
      contentsCache.set(key, cached);
      return cached;
    }
    const params = { sessionId: summary.sessionId, seq: summary.seq, index };
    const request = rustRequest<WorkspaceFileContents | null>("ftaiWorkspaceChanges.contents", params);
    // 失败不缓存，下次展开时重试
    request.catch(() => { if (contentsCache.get(key) === request) contentsCache.delete(key); });
    contentsCache.set(key, request);
    for (const stale of contentsCache.keys()) {
      if (contentsCache.size <= CONTENTS_CACHE_LIMIT) break;
      contentsCache.delete(stale);
    }
    return request;
  },

  /**
   * 图片与 PDF 的富预览：读当前的文件。宿主只保存文本两侧，二进制文件按工作区里现在的样子预览。
   * @param path - 绝对路径。
   * @returns 内容与类型；不是这两类、不存在、过大或读不出来时为 undefined。
   */
  async preview(path: string): Promise<{ base64: string; mimeType: string } | undefined> {
    const mimeType = previewMimeType(path);
    if (mimeType === undefined) return undefined;
    try {
      const metadata = await ftaiFiles.stat(path);
      if (metadata.isDirectory || metadata.size > MAX_PREVIEW_BYTES) return undefined;
      const { data } = await ftaiFiles.read(path);
      return { base64: bytesToBase64(data), mimeType };
    } catch {
      return undefined;
    }
  },
};
