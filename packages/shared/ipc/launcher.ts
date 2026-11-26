import { defineInvoke, type IpcContractGroup } from "./contract";

export type WorkspaceOpenTargetKind = "editor" | "terminal" | "fileManager" | "application";

/** 打开工作区目录的候选程序（编辑器、终端、文件管理器）。 */
export interface WorkspaceOpenTarget {
  id: string;
  label: string;
  kind: WorkspaceOpenTargetKind;
  /** 应用图标 data URL；取不到时缺省。 */
  icon?: string;
  /** 仅按文件查询的列表会标注：系统为该文件类型登记的默认应用 */
  isDefault?: boolean;
}

/**
 * 单个文件的「打开方式」候选。`id === "default"` 是系统默认应用的泛指项，
 * 主进程没有 i18n，label 由渲染进程按界面语言替换。
 */
export interface FileOpenTarget {
  id: string;
  label: string;
  icon?: string;
  isDefault: boolean;
}

/** `builtInPreview` 为内置浏览器预留，由渲染进程自行加入列表，主进程只返回 application。 */
export type WebOpenTargetKind = "builtInPreview" | "application";

/** 网站/文档产物的打开目标；网站只列浏览器，文档列系统为该扩展名注册的处理器。 */
export interface WebOpenTarget {
  id: string;
  label: string;
  kind: WebOpenTargetKind;
  isDefault: boolean;
  icon?: string;
}

export type WebResource =
  | { kind: "url"; value: string }
  | { kind: "path"; value: string };

/**
 * 用外部程序打开工作区、文件、文档与网站产物。
 *
 * 失败以稳定错误码返回：`invalid_path` / `path_not_found` / `path_inaccessible` / `not_directory` /
 * `unsupported_path_type` / `invalid_url` / `unsupported_protocol` / `open_failed`，由渲染进程映射文案。
 */
export const launcherIpc = {
  workspaceOpenTargets: defineInvoke<void, WorkspaceOpenTarget[]>("ftai_workspace_open_targets"),
  /** 目标必须是已存在的目录。 */
  workspaceOpen: defineInvoke<{ path: string; targetId: string }, boolean>("ftai_workspace_open"),
  /** macOS 走 LaunchServices（与 Finder 同源），其余平台退回静态目标表。 */
  fileOpenTargets: defineInvoke<{ path: string }, FileOpenTarget[]>("ftai_file_open_targets"),
  fileOpenWith: defineInvoke<{ path: string; targetId: string }, boolean>("ftai_file_open_with"),
  /** 只列能点名道姓且真能打开该扩展名的程序，不提供泛指的「默认应用」。 */
  documentOpenTargets: defineInvoke<{ path: string }, WebOpenTarget[]>("ftai_document_open_targets"),
  documentOpenWith: defineInvoke<{ path: string; targetId: string }, boolean>("ftai_document_open_with"),
  /** 默认浏览器未出现在候选表里时，会额外给出 `id === "default"` 的泛指项。 */
  webOpenTargets: defineInvoke<WebResource, WebOpenTarget[]>("ftai_web_open_targets"),
  webOpenWith: defineInvoke<WebResource & { targetId: string }, boolean>("ftai_web_open_with"),
  /**
   * 把本地网站产物解析成内置浏览器可加载的 file URL。校验口径与 webOpenWith 一致，
   * 不存在或非 HTML 的路径永远拿不到 URL。
   */
  browserPreviewUrl: defineInvoke<WebResource, string>("ftai_browser_preview_url"),
} as const satisfies IpcContractGroup;
