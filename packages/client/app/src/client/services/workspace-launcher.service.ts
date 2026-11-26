import { callResult, hasDesktopBridge } from "@/lib/ipc";
import { launcherIpc, type WorkspaceOpenTarget } from "@shared/ipc/launcher";
import {
  beginExternalResourceHandoff,
  finishExternalResourceHandoff,
} from "@/services/external-link.service";
import { logger } from "@/lib/logger";
import { translate } from "@/i18n";

export type { WorkspaceOpenTarget, WorkspaceOpenTargetKind } from "@shared/ipc/launcher";

export type WorkspaceOpenErrorCode =
  | "invalidPath"
  | "pathNotFound"
  | "pathInaccessible"
  | "notDirectory"
  | "targetUnavailable"
  | "openUnavailable"
  | "openFailed";

export class WorkspaceOpenError extends Error {
  constructor(public readonly code: WorkspaceOpenErrorCode) {
    super(code);
    this.name = "WorkspaceOpenError";
  }
}

const PREVIEW_TARGETS: WorkspaceOpenTarget[] = [
  { id: "vscode", label: "Visual Studio Code", kind: "editor" },
  { id: "cursor", label: "Cursor", kind: "editor" },
  { id: "terminal", label: "Terminal", kind: "terminal" },
  { id: "finder", label: "Finder", kind: "fileManager" },
];

let targetsPromise: Promise<WorkspaceOpenTarget[]> | undefined;

function isDesktopRuntime(): boolean {
  return hasDesktopBridge();
}

function normalizeBackendError(error: unknown): WorkspaceOpenErrorCode {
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
    case "not_directory":
      return "notDirectory";
    case "target_unavailable":
      return "targetUnavailable";
    default:
      return "openFailed";
  }
}

export async function listWorkspaceOpenTargets(): Promise<WorkspaceOpenTarget[]> {
  if (!isDesktopRuntime()) return PREVIEW_TARGETS;
  if (!targetsPromise) {
    targetsPromise = (async () => {
      const res = await callResult(launcherIpc.workspaceOpenTargets);
      if (!res.ok) {
        targetsPromise = undefined;
        throw new WorkspaceOpenError(normalizeBackendError(res.error));
      }
      return res.data;
    })();
  }
  return targetsPromise;
}

/**
 * 按文件查询「打开方式」候选应用（macOS 走 LaunchServices，与 Finder 同源；
 * 其余平台由后端退回静态目标表）。结果随文件不同而不同，因此不做模块级缓存。
 */
export async function listFileOpenTargets(path: string): Promise<WorkspaceOpenTarget[]> {
  if (!isDesktopRuntime()) return PREVIEW_TARGETS;
  const res = await callResult(launcherIpc.fileOpenTargets, { path });
  if (!res.ok) {
    throw new WorkspaceOpenError(normalizeBackendError(res.error));
  }
  return res.data.map((target) => ({
    id: target.id,
    // 具体应用名不翻译（Finder 就叫 Finder），只有泛指的兜底项要跟随界面语言。
    // 主进程没有 i18n，翻译只能落在这条所有调用方都会经过的路径上。
    label: target.id === "default" ? translate("workspaceOpen.defaultApplication") : target.label,
    kind: "application" as const,
    icon: target.icon,
    isDefault: target.isDefault,
  }));
}

export async function openWorkspace(path: string, targetId: string): Promise<void> {
  if (!isDesktopRuntime()) throw new WorkspaceOpenError("openUnavailable");

  logger.info("[workspace] open started", { path, targetId });
  beginExternalResourceHandoff();
  const res = await callResult(launcherIpc.workspaceOpen, { path, targetId });
  if (!res.ok) {
    finishExternalResourceHandoff();
    // 打开外部工作区应用失败（如编辑器未安装），上层菜单组件已捕获并提示用户
    logger.warn("[workspace] open failed", { path, targetId, error: res.error });
    throw new WorkspaceOpenError(normalizeBackendError(res.error));
  }
  logger.info("[workspace] open completed", { path, targetId });
}

/** 打开单个文件：共用 workspace 的目标列表，后端不做目录约束 */
export async function openFileWith(path: string, targetId: string): Promise<void> {
  if (!isDesktopRuntime()) throw new WorkspaceOpenError("openUnavailable");

  beginExternalResourceHandoff();
  const res = await callResult(launcherIpc.fileOpenWith, { path, targetId });
  if (!res.ok) {
    finishExternalResourceHandoff();
    throw new WorkspaceOpenError(normalizeBackendError(res.error));
  }
}
