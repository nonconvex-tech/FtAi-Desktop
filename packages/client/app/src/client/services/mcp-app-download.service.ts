import { dialogIpc } from "@shared/ipc/dialog";
import { mcpAppIpc, type McpAppDownloadSource } from "@shared/ipc/mcp-app";
import { callResult, call, hasDesktopBridge } from "@/lib/ipc";
import { logger } from "@/lib/logger";
import {
  mcpAppDownloadFileName,
  mcpAppOpenableUrl,
  type McpAppDownloadContents,
  type McpAppDownloadItem,
} from "@/lib/mcp-app-host";

/** 把协议条目转成主进程能落盘的来源；不受支持的条目（如非 http 链接）返回 null。 */
function toDownloadSource(item: McpAppDownloadItem): McpAppDownloadSource | null {
  if (item.type === "resource_link") {
    const url = mcpAppOpenableUrl(item.uri);
    return url ? { kind: "url", url } : null;
  }
  const resource = item.resource;
  if ("blob" in resource && typeof resource.blob === "string") {
    return { kind: "inline", data: resource.blob, encoding: "base64" };
  }
  if ("text" in resource && typeof resource.text === "string") {
    return { kind: "inline", data: resource.text, encoding: "utf-8" };
  }
  return null;
}

/**
 * MCP App `ui/download-file` 的宿主实现：每个条目弹一次系统保存对话框，由用户决定位置，
 * 对话框本身即规范要求的确认步骤。任一条目被取消或失败即返回 false，已保存的不回滚。
 * 沙箱 iframe 内无法直接下载，落盘必须经主进程完成。
 */
export async function downloadMcpAppFiles(contents: McpAppDownloadContents): Promise<boolean> {
  if (!hasDesktopBridge()) return false;
  for (const item of contents) {
    const source = toDownloadSource(item);
    if (!source) return false;
    const chosen = await call(dialogIpc.showSaveDialog, { defaultPath: mcpAppDownloadFileName(item) });
    if (chosen.canceled || !chosen.filePath) return false;
    const res = await callResult(mcpAppIpc.download, { destination: chosen.filePath, source });
    if (!res.ok) {
      logger.warn("mcp app download failed", res.error);
      return false;
    }
  }
  return true;
}
