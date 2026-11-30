import type { PresentedFile, TurnChangeSummary } from "../types/index.ts";
import { isAnyImageFilePath, isAudioFilePath, isVideoFilePath } from "@shared/local-media";
import { displayFileName } from "./path-display.ts";

/**
 * 会话产物卡支持的产物类型；每种类型对应一套图标、类型名与"打开方式"行为。
 * `video` / `audio` / `image` / `file` 均在右栏直接预览打开，其中媒体类型拥有独立的图标与分类文案，
 * 不再统称为泛泛的「文件」。
 */
export type GeneratedArtifactKind =
  | "website"
  | "word"
  | "excel"
  | "powerpoint"
  | "pdf"
  | "video"
  | "audio"
  | "image"
  | "file";

export interface GeneratedArtifactCandidate {
  path: string;
  kind: GeneratedArtifactKind;
  fallbackTitle: string;
}

/**
 * 扩展名 → 产物类型。
 * 这里的文档扩展名集合必须与 apps/electron/main/ipc/launcher.ipc.ts 的 DOCUMENT_EXTENSIONS
 * 保持一致，否则会出现"卡片已展示但后端拒绝打开"的割裂状态。
 */
const KIND_BY_EXTENSION: Record<string, GeneratedArtifactKind> = {
  html: "website",
  htm: "website",
  doc: "word",
  docx: "word",
  xls: "excel",
  xlsx: "excel",
  ppt: "powerpoint",
  pptx: "powerpoint",
  pdf: "pdf",
};

/** 前端产物卡认可的全部扩展名，供与后端 DOCUMENT_EXTENSIONS 的契约测试比对。 */
export const GENERATED_ARTIFACT_EXTENSIONS: readonly string[] = Object.keys(KIND_BY_EXTENSION);

/** Office 与 PDF 走系统文档处理器人群；网站走浏览器，媒体与其余文件直接在右栏预览打开。 */
export function isDocumentArtifactKind(kind: GeneratedArtifactKind): boolean {
  return kind === "word" || kind === "excel" || kind === "powerpoint" || kind === "pdf";
}

/** 是否在右栏直接打开预览（视频/音频/图片/普通文件），而非只弹外部应用列表。 */
export function isSidebarPreviewArtifactKind(kind: GeneratedArtifactKind): boolean {
  return kind === "video" || kind === "audio" || kind === "image" || kind === "file";
}

/** `present` 交付的文件按扩展名细分为网站/文档/视频/音频/图片/普通文件。 */
export function presentedArtifactKind(path: string): GeneratedArtifactKind {
  const docOrWeb = generatedArtifactKind(path);
  if (docOrWeb) return docOrWeb;
  if (isVideoFilePath(path)) return "video";
  if (isAudioFilePath(path)) return "audio";
  if (isAnyImageFilePath(path)) return "image";
  return "file";
}

export function generatedArtifactKind(path: string): GeneratedArtifactKind | null {
  const normalized = path.trim().replace(/\\/g, "/");
  const fileName = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0) return null;
  return KIND_BY_EXTENSION[fileName.slice(dotIndex + 1).toLowerCase()] ?? null;
}

/**
 * 一轮的生成文件：先是模型用 `present` 交付的（任何类型都显示），再是本轮新增的网站与文档
 * （普通编辑不算生成）。同一个文件只出一张卡。改动记录里的相对路径相对这一轮的工作目录，
 * 交付的路径宿主给的就是绝对路径。
 * @param summary - 这一轮的改动记录。
 * @param presented - 这一轮 `present` 交付的文件。
 * @param resolve - 把记录里的相对路径解析成绝对路径。
 */
export function generatedArtifactCandidates(
  summary: TurnChangeSummary | undefined,
  presented: readonly PresentedFile[],
  resolve: (cwd: string, path: string) => string,
): GeneratedArtifactCandidate[] {
  // 按统一分隔符去重：Windows 上交付的路径是反斜杠，记录里的相对路径是斜杠
  const candidates = new Map<string, GeneratedArtifactCandidate>();
  const add = (candidate: GeneratedArtifactCandidate) => {
    const key = candidate.path.replace(/\\/g, "/");
    if (!candidates.has(key)) candidates.set(key, candidate);
  };
  for (const file of presented) {
    add({ path: file.path, kind: presentedArtifactKind(file.path), fallbackTitle: displayFileName(file.path) });
  }
  for (const file of summary?.files ?? []) {
    const kind = file.kind === "add" ? generatedArtifactKind(file.path) : null;
    if (kind) add({ path: resolve(summary!.cwd, file.path), kind, fallbackTitle: displayFileName(file.path) });
  }
  return [...candidates.values()];
}

function decodeHtmlTitleEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (entity, body: string) => {
    if (body.startsWith("#")) {
      const hexadecimal = body[1]?.toLowerCase() === "x";
      const raw = body.slice(hexadecimal ? 2 : 1);
      const codePoint = Number.parseInt(raw, hexadecimal ? 16 : 10);
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return entity;
        }
      }
      return entity;
    }
    return named[body.toLowerCase()] ?? entity;
  });
}

/** HTML 标题仅用于紧凑 UI：压平空白并限制极端长度，空值回退文件名。 */
export function generatedWebsiteTitle(html: string | null, fallbackTitle: string): string {
  const rawTitle = html?.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1];
  if (!rawTitle) return fallbackTitle;
  const normalized = decodeHtmlTitleEntities(rawTitle)
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return fallbackTitle;
  return normalized.length > 160 ? `${normalized.slice(0, 159).trimEnd()}…` : normalized;
}
