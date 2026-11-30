import { dialog, type BrowserWindow } from "electron";
import { artifactIpc } from "@shared/ipc/artifact";
import { IpcError } from "@shared/ipc/result";
import { exportArtifactToPdf, writeFileAtomically } from "../artifact-pdf-export";
import { isValidArtifactId } from "../artifact-sandbox";
import { handle } from "./handle";

/** 离线 HTML 导出体积上限，避免异常载荷撑爆主进程内存。 */
const MAX_HTML_EXPORT_BYTES = 64 * 1024 * 1024;

function sanitizeDefaultFilename(rawTitle: string, fallback: string): string {
  const cleaned = rawTitle
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
}

/** 注册文档产物导出 IPC：支持高保真 PDF 打印与单文件离线 HTML 落盘。 */
export function registerArtifactIpc(getMainWindow: () => BrowserWindow | null): void {
  const ownerWindow = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  handle(artifactIpc.exportPdf, async (payload) => {
    if (!payload || !isValidArtifactId(payload.artifactId)) {
      throw new IpcError("artifact_id_invalid", { message: "Invalid artifact id" });
    }
    const aspect = payload.aspect === "4:3" ? "4:3" : "16:9";
    const defaultPath = `${sanitizeDefaultFilename(payload.title ?? "", "slides")}.pdf`;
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
      aspect,
      destination: picked.filePath,
    });
    return { canceled: false, filePath: picked.filePath };
  });

  handle(artifactIpc.saveHtml, async (payload) => {
    if (!payload || typeof payload.html !== "string") {
      throw new IpcError("artifact_html_invalid", { message: "Invalid HTML payload" });
    }
    const bytes = Buffer.from(payload.html, "utf8");
    if (bytes.byteLength > MAX_HTML_EXPORT_BYTES) {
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
}
