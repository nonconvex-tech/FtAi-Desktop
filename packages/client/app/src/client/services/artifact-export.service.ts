import {
  artifactIpc,
  type ArtifactExportPdfRequest,
  type ArtifactExportResult,
  type ArtifactSaveFileRequest,
  type ArtifactSaveHtmlRequest,
} from "@shared/ipc/artifact";
import { call, hasDesktopBridge } from "@/lib/ipc";

/** 文档产物导出服务：经 Electron 主进程执行无头 PDF 打印与导出文件（HTML/MD/DOCX）原子保存。 */
export const artifactExportService = {
  async exportPdf(request: ArtifactExportPdfRequest): Promise<ArtifactExportResult> {
    if (!hasDesktopBridge()) return { canceled: true };
    return call(artifactIpc.exportPdf, request);
  },

  async saveHtml(request: ArtifactSaveHtmlRequest): Promise<ArtifactExportResult> {
    if (!hasDesktopBridge()) return { canceled: true };
    return call(artifactIpc.saveHtml, request);
  },

  async saveFile(request: ArtifactSaveFileRequest): Promise<ArtifactExportResult> {
    if (!hasDesktopBridge()) return { canceled: true };
    return call(artifactIpc.saveFile, request);
  },
};
