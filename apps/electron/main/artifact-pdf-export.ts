import { app, BrowserWindow, session } from "electron";
import { existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ARTIFACT_PROTOCOL_SCHEME,
  createArtifactProtocolHandler,
  installArtifactNetworkPolicy,
  isValidArtifactId,
} from "./artifact-sandbox";

const PRINT_SESSION_PARTITION = "ftai-artifact-print";
const PRINT_LOAD_TIMEOUT_MS = 15_000;
const PRINT_READY_TIMEOUT_MS = 8_000;

let printSessionInitialized = false;

/** 确保独立无状态的打印会话已挂载 `ftai-artifact://` 协议与零外网拦截策略。 */
function ensurePrintSession(): Electron.Session {
  const printSession = session.fromPartition(PRINT_SESSION_PARTITION, { cache: false });
  if (!printSessionInitialized) {
    printSession.protocol.handle(
      ARTIFACT_PROTOCOL_SCHEME,
      createArtifactProtocolHandler({ isPackaged: app.isPackaged }),
    );
    installArtifactNetworkPolicy(printSession);
    printSessionInitialized = true;
  }
  return printSession;
}

/** 原子落盘：先写同目录临时文件再 rename，避免导出中断留下损坏的半成品文件。 */
export function writeFileAtomically(destination: string, data: Buffer | string): void {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempPath = join(dirname(destination), `.${basename(destination)}.${process.pid}-${nonce}.tmp`);
  try {
    writeFileSync(tempPath, data);
    if (process.platform === "win32" && existsSync(destination)) {
      unlinkSync(destination);
    }
    renameSync(tempPath, destination);
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {}
    throw error;
  }
}

export interface ExportArtifactPdfOptions {
  readonly artifactId: string;
  readonly type?: "slides" | "document";
  readonly aspect?: "16:9" | "4:3";
  readonly paper?: "a4" | "letter";
  readonly destination: string;
}

/**
 * 使用隐藏无头 `BrowserWindow` 加载产物打印页（Slides `print.html` 或 Document `doc-print.html`），
 * 等待字体、图片、图表脚本与两帧渲染稳定后，通过 Chromium `printToPDF` 输出高保真矢量 PDF。
 */
export async function exportArtifactToPdf(options: ExportArtifactPdfOptions): Promise<void> {
  if (!isValidArtifactId(options.artifactId)) {
    throw new Error("artifact_id_invalid");
  }

  const isDocument = options.type === "document";
  const width = isDocument
    ? (options.paper === "letter" ? 816 : 794)
    : (options.aspect === "4:3" ? 1440 : 1920);
  const height = isDocument
    ? (options.paper === "letter" ? 1056 : 1123)
    : 1080;
  const printSession = ensurePrintSession();

  const win = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      session: printSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });

  try {
    const stageEntry = isDocument ? "doc-print.html" : "print.html";
    const readyHook = isDocument ? "__FTAI_DOC_PRINT_READY__" : "__FTAI_SLIDES_PRINT_READY__";
    const printUrl = `${ARTIFACT_PROTOCOL_SCHEME}://${options.artifactId}/_stage/${stageEntry}`;
    await Promise.race([
      win.loadURL(printUrl),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("artifact_pdf_load_timeout")), PRINT_LOAD_TIMEOUT_MS);
      }),
    ]);

    // 等待打印宿主完成全部内容挂载、字体与图片解码、图表渲染以及两帧稳定帧；超限时兜底继续导出。
    await win.webContents.executeJavaScript(
      `(() => {
        const timeout = new Promise((resolve) => setTimeout(resolve, ${String(PRINT_READY_TIMEOUT_MS)}));
        const ready = typeof window.${readyHook} === "function"
          ? Promise.resolve(window.${readyHook}()).catch(() => {})
          : Promise.resolve();
        return Promise.race([ready, timeout]);
      })()`,
      false,
    );

    const pdfBuffer = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    });

    writeFileAtomically(options.destination, pdfBuffer);
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}
