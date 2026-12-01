import { dialog, type BrowserWindow } from "electron";
import { artifactIpc } from "@shared/ipc/artifact";
import { IpcError } from "@shared/ipc/result";
import { exportArtifactToPdf, writeFileAtomically } from "../artifact-pdf-export";
import { isValidArtifactId } from "../artifact-sandbox";
import { handle } from "./handle";

/** 导出文件体积上限，避免异常载荷撑爆主进程内存。 */
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const ALLOWED_SAVE_EXTENSIONS = new Set(["html", "md", "docx"]);

function sanitizeDefaultFilename(rawTitle: string, fallback: string): string {
  const cleaned = rawTitle
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
}

/** 注册文档产物导出 IPC：支持高保真 PDF 打印与导出文件（HTML / Markdown / DOCX）原子落盘。 */
export function registerArtifactIpc(getMainWindow: () => BrowserWindow | null): void {
  const ownerWindow = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  handle(artifactIpc.exportPdf, async (payload) => {
    if (!payload || !isValidArtifactId(payload.artifactId)) {
      throw new IpcError("artifact_id_invalid", { message: "Invalid artifact id" });
    }
    const type = payload.type === "document" ? "document" : "slides";
    const aspect = payload.aspect === "4:3" ? "4:3" : "16:9";
    const paper = payload.paper === "letter" ? "letter" : "a4";
    const defaultPath = `${sanitizeDefaultFilename(payload.title ?? "", type)}.pdf`;
    const win = ownerWindow();
    const saveOptions = {
      defaultPath,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    };
    const picked = win
      ? await dialog.showSaveDialog(win, saveOptions)
      : await dialog.showSaveDialog(saveOptions);

    if (picked.canceled || !picked.filePath) {
      return { canceled: true };
    }

    await exportArtifactToPdf({
      artifactId: payload.artifactId,
      type,
      aspect,
      paper,
      destination: picked.filePath,
    });
    return { canceled: false, filePath: picked.filePath };
  });

  handle(artifactIpc.saveHtml, async (payload) => {
    if (!payload || typeof payload.html !== "string") {
      throw new IpcError("artifact_html_invalid", { message: "Invalid HTML payload" });
    }
    const bytes = Buffer.from(payload.html, "utf8");
    if (bytes.byteLength > MAX_EXPORT_BYTES) {
      throw new IpcError("artifact_html_too_large", { message: "HTML export exceeds size limit" });
    }
    const defaultPath = `${sanitizeDefaultFilename(payload.title ?? "", "slides")}.html`;
    const win = ownerWindow();
    const saveOptions = {
      defaultPath,
      filters: [{ name: "HTML", extensions: ["html"] }],
    };
    const picked = win
      ? await dialog.showSaveDialog(win, saveOptions)
      : await dialog.showSaveDialog(saveOptions);

    if (picked.canceled || !picked.filePath) {
      return { canceled: true };
    }

    writeFileAtomically(picked.filePath, bytes);
    return { canceled: false, filePath: picked.filePath };
  });

  handle(artifactIpc.saveFile, async (payload) => {
    if (
      !payload
      || typeof payload.content !== "string"
      || !ALLOWED_SAVE_EXTENSIONS.has(payload.extension)
      || (payload.encoding !== "utf8" && payload.encoding !== "base64")
    ) {
      throw new IpcError("artifact_export_invalid", { message: "Invalid export file payload" });
    }
    const bytes = Buffer.from(payload.content, payload.encoding);
    if (bytes.byteLength > MAX_EXPORT_BYTES) {
      throw new IpcError("artifact_export_too_large", { message: "Export file exceeds size limit" });
    }
    const ext = payload.extension;
    const filterName = typeof payload.filterName === "string" && payload.filterName.trim()
      ? payload.filterName.trim().slice(0, 40)
      : ext.toUpperCase();
    const defaultPath = `${sanitizeDefaultFilename(payload.title ?? "", "document")}.${ext}`;
    const win = ownerWindow();
    const saveOptions = {
      defaultPath,
      filters: [{ name: filterName, extensions: [ext] }],
    };
    const picked = win
      ? await dialog.showSaveDialog(win, saveOptions)
      : await dialog.showSaveDialog(saveOptions);

    if (picked.canceled || !picked.filePath) {
      return { canceled: true };
    }

    writeFileAtomically(picked.filePath, bytes);
    return { canceled: false, filePath: picked.filePath };
  });
}
