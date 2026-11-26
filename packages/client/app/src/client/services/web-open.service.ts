import { callResult, hasDesktopBridge } from "@/lib/ipc";
import { launcherIpc, type WebOpenTarget, type WebResource } from "@shared/ipc/launcher";
import {
  beginExternalResourceHandoff,
  finishExternalResourceHandoff,
} from "@/services/external-link.service";
import { translate } from "@/i18n";

export type { WebOpenTarget, WebOpenTargetKind, WebResource } from "@shared/ipc/launcher";

export type WebOpenErrorCode =
  | "invalidUrl"
  | "unsupportedProtocol"
  | "invalidPath"
  | "pathNotFound"
  | "pathInaccessible"
  | "unsupportedPathType"
  | "targetUnavailable"
  | "openUnavailable"
  | "openFailed";

export class WebOpenError extends Error {
  constructor(public readonly code: WebOpenErrorCode) {
    super(code);
    this.name = "WebOpenError";
  }
}

const BUILT_IN_BROWSER_TARGET_ID = "ftai-built-in-browser";

/** 内置浏览器排在最前：它不切换应用，是产物预览成本最低的一档。 */
function builtInBrowserTarget(): WebOpenTarget {
  return {
    id: BUILT_IN_BROWSER_TARGET_ID,
    label: translate("webOpen.builtInBrowser"),
    kind: "builtInPreview",
    isDefault: false,
  };
}

function isDesktopRuntime(): boolean {
  return hasDesktopBridge();
}

function normalizeBackendError(error: unknown): WebOpenErrorCode {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : (error instanceof Error ? error.message : String(error));

  switch (code) {
    case "invalid_url":
      return "invalidUrl";
    case "unsupported_protocol":
      return "unsupportedProtocol";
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

export async function listWebOpenTargets(resource: WebResource): Promise<WebOpenTarget[]> {
  if (!isDesktopRuntime()) return [builtInBrowserTarget()];

  const res = await callResult(launcherIpc.webOpenTargets, resource);
  if (!res.ok) {
    throw new WebOpenError(normalizeBackendError(res.error));
  }
  // 具体应用名不翻译（Safari 就叫 Safari），只有泛指的兜底项要跟随界面语言。
  // 主进程没有 i18n，翻译只能落在这条所有调用方都会经过的路径上。
  const targets = res.data.map((target) => (target.id === "default"
    ? { ...target, label: translate("webOpen.defaultBrowser") }
    : target));
  return [builtInBrowserTarget(), ...targets];
}

/**
 * 解析资源在内置浏览器里打开时用的 URL；打开标签页本身由调用方交给右栏 store。
 *
 * 本地产物走 file://，路径校验与 URL 拼接都由主进程完成，前端不自行拼路径：
 * 只有真实存在的 HTML 文件才拿得到 URL，不存在或非 HTML 的路径进不了浏览器标签。
 */
export async function resolveBuiltInBrowserUrl(resource: WebResource): Promise<string> {
  if (resource.kind !== "path") return resource.value;
  if (!isDesktopRuntime()) throw new WebOpenError("openUnavailable");
  const res = await callResult(launcherIpc.browserPreviewUrl, resource);
  if (!res.ok) throw new WebOpenError(normalizeBackendError(res.error));
  return res.data;
}

/** 用外部应用打开资源；内置浏览器目标（builtInPreview）先经 resolveBuiltInBrowserUrl 解析，再由调用方打开。 */
export async function openWebResourceWith(
  resource: WebResource,
  target: WebOpenTarget,
): Promise<void> {
  if (!isDesktopRuntime()) throw new WebOpenError("openUnavailable");

  beginExternalResourceHandoff();
  const res = await callResult(launcherIpc.webOpenWith, { ...resource, targetId: target.id });
  if (!res.ok) {
    finishExternalResourceHandoff();
    throw new WebOpenError(normalizeBackendError(res.error));
  }
}
