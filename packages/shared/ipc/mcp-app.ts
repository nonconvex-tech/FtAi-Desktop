import { defineInvoke, type IpcContractGroup } from "./contract";

/** 下载来源：App 内嵌的文本/base64 数据，或需要宿主代取的 http(s) 链接。 */
export type McpAppDownloadSource =
  | { kind: "inline"; data: string; encoding: "utf-8" | "base64" }
  | { kind: "url"; url: string };

/**
 * MCP App 宿主能力。沙箱 iframe 内无法直接下载，`ui/download-file` 必须经主进程落盘；
 * 目标路径由渲染进程经系统保存对话框取得，主进程只校验它是已存在目录下的绝对路径。
 */
export const mcpAppIpc = {
  /** 失败码：mcp_app_download_destination_invalid / _url_invalid / _fetch_failed / _too_large / _payload_invalid。 */
  download: defineInvoke<{ destination: string; source: McpAppDownloadSource }>("ftai_mcp_app_download"),
} as const satisfies IpcContractGroup;
