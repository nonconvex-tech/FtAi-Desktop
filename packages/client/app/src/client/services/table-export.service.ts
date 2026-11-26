import { call, hasDesktopBridge } from "@/lib/ipc";
import { bytesToBase64 } from "@/lib/base64";
import type { TableFileFormat } from "@/lib/table-export";
import { dialogIpc } from "@shared/ipc/dialog";
import { ftaiFiles } from "@/services/rust/files.rust";

const FILTERS: Record<TableFileFormat, { name: string; extensions: string[] }> = {
  csv: { name: "CSV", extensions: ["csv"] },
  xlsx: { name: "Excel", extensions: ["xlsx"] },
};

/** Markdown 表格的另存为与复制（docs/features/chat-table-export.md）；内容由 `lib/table-export` 生成。 */
export interface TableExportService {
  /** 弹系统「另存为」，选好后经宿主落盘；用户取消时什么也不做。 */
  save(fileName: string, format: TableFileFormat, contents: string | Uint8Array): Promise<void>;
  /** 剪贴板同时放 HTML 表格与纯文本：表格软件与文档取 HTML，纯文本的地方取文本。 */
  copy(html: string, text: string): Promise<void>;
}

export const tableExportService: TableExportService = {
  async save(fileName, format, contents) {
    if (!hasDesktopBridge()) return;
    const chosen = await call(dialogIpc.showSaveDialog, { defaultPath: fileName, filters: [FILTERS[format]] });
    if (chosen.canceled || !chosen.filePath) return;
    // 文件读写归宿主的 files 插件：文本按 UTF-8 写（CSV 的 BOM 就是文本首字符），二进制以 base64 经宿主协议传过去。
    if (typeof contents === "string") await ftaiFiles.writeText(chosen.filePath, contents);
    else await ftaiFiles.writeBytes(chosen.filePath, bytesToBase64(contents));
  },
  async copy(html, text) {
    await navigator.clipboard.write([new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([text], { type: "text/plain" }),
    })]);
  },
};
