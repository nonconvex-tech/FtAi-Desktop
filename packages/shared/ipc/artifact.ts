import { defineInvoke, type IpcContractGroup } from "./contract";

export interface ArtifactExportPdfRequest {
  readonly artifactId: string;
  readonly title: string;
  /** 产物类型（省略时默认 `slides`，兼容既有调用方）。 */
  readonly type?: "slides" | "document";
  readonly aspect?: "16:9" | "4:3";
  readonly paper?: "a4" | "letter";
}

export interface ArtifactSaveHtmlRequest {
  readonly title: string;
  readonly html: string;
}

export interface ArtifactSaveFileRequest {
  readonly title: string;
  readonly extension: "html" | "md" | "docx";
  readonly filterName: string;
  readonly encoding: "utf8" | "base64";
  readonly content: string;
}

export interface ArtifactExportResult {
  readonly canceled: boolean;
  readonly filePath?: string;
}

/** 文档产物导出 IPC 契约：由主进程弹出保存对话框并执行无头 Chromium PDF 打印或导出文件原子落盘。 */
export const artifactIpc = {
  exportPdf: defineInvoke<ArtifactExportPdfRequest, ArtifactExportResult>("artifact:export-pdf"),
  saveHtml: defineInvoke<ArtifactSaveHtmlRequest, ArtifactExportResult>("artifact:save-html"),
  saveFile: defineInvoke<ArtifactSaveFileRequest, ArtifactExportResult>("artifact:save-file"),
} as const satisfies IpcContractGroup;
