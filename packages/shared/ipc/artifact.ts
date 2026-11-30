import { defineInvoke, type IpcContractGroup } from "./contract";

export interface ArtifactExportPdfRequest {
  readonly artifactId: string;
  readonly title: string;
  readonly aspect: "16:9" | "4:3";
}

export interface ArtifactSaveHtmlRequest {
  readonly title: string;
  readonly html: string;
}

export interface ArtifactExportResult {
  readonly canceled: boolean;
  readonly filePath?: string;
}

/** 文档产物导出 IPC 契约：由主进程弹出保存对话框并执行无头 Chromium PDF 打印或离线 HTML 原子落盘。 */
export const artifactIpc = {
  exportPdf: defineInvoke<ArtifactExportPdfRequest, ArtifactExportResult>("artifact:export-pdf"),
  saveHtml: defineInvoke<ArtifactSaveHtmlRequest, ArtifactExportResult>("artifact:save-html"),
} as const satisfies IpcContractGroup;
