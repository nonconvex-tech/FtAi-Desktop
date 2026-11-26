import { callResult, hasDesktopBridge } from "@/lib/ipc";
import { launcherIpc } from "@shared/ipc/launcher";
import {
  beginExternalResourceHandoff,
  finishExternalResourceHandoff,
} from "@/services/external-link.service";
import {
  WebOpenError,
  type WebOpenErrorCode,
  type WebOpenTarget,
} from "@/services/web-open.service";

/**
 * Office / PDF 产物的"打开方式"。
 * 与 web-open.service 共用目标模型和错误码，但走后端另一条命令：
 * 网站只允许浏览器，文档则允许系统为该扩展名注册的任意处理器，
 * 人群差异由后端裁决，前端不得把两条通道互相顶替。
 */
export type DocumentOpenTarget = WebOpenTarget;

/**
 * 文档通道不涉及网址，因此不会出现 invalidUrl / unsupportedProtocol。
 * 这里显式收窄为后端真实可能返回的子集，保证每个码都有对应的 documentOpen.errors 文案。
 */
export type DocumentOpenErrorCode = Extract<
  WebOpenErrorCode,
  | "invalidPath"
  | "pathNotFound"
  | "pathInaccessible"
  | "unsupportedPathType"
  | "targetUnavailable"
  | "openUnavailable"
  | "openFailed"
>;

const DOCUMENT_OPEN_ERROR_CODES: readonly DocumentOpenErrorCode[] = [
  "invalidPath",
  "pathNotFound",
  "pathInaccessible",
  "unsupportedPathType",
  "targetUnavailable",
  "openUnavailable",
  "openFailed",
];

/** 把任意抛错收敛为文档通道可解释的错误码；网址相关的码在这里一律退化为 openFailed。 */
export function documentOpenErrorCode(error: unknown): DocumentOpenErrorCode {
  if (error instanceof WebOpenError) {
    const code = DOCUMENT_OPEN_ERROR_CODES.find((candidate) => candidate === error.code);
    if (code) return code;
  }
  return "openFailed";
}

function isDesktopRuntime(): boolean {
  return hasDesktopBridge();
}

function normalizeBackendError(error: unknown): DocumentOpenErrorCode {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : (error instanceof Error ? error.message : String(error));

  switch (code) {
    case "invalid_path":
      return "invalidPath";
    case "path_not_found":
      return "pathNotFound";
    case "path_inaccessible":
      return "pathInaccessible";
    case "unsupported_path_type":
      return "unsupportedPathType";
    case "target_unavailable":
      return "targetUnavailable";
    default:
      return "openFailed";
  }
}

export async function listDocumentOpenTargets(path: string): Promise<DocumentOpenTarget[]> {
  if (!isDesktopRuntime()) return [];

  const res = await callResult(launcherIpc.documentOpenTargets, { path });
  if (!res.ok) {
    throw new WebOpenError(normalizeBackendError(res.error));
  }
  return res.data;
}

export async function openDocumentWith(
  path: string,
  target: DocumentOpenTarget,
): Promise<void> {
  if (!isDesktopRuntime()) throw new WebOpenError("openUnavailable");

  // 交给外部应用后本窗口会失焦，先登记切换意图，避免被当成用户主动离开。
  beginExternalResourceHandoff();
  const res = await callResult(launcherIpc.documentOpenWith, { path, targetId: target.id });
  if (!res.ok) {
    finishExternalResourceHandoff();
    throw new WebOpenError(normalizeBackendError(res.error));
  }
}
