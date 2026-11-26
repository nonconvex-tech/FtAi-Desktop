import { net } from "electron";
import { createWriteStream, existsSync, statSync, unlinkSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mcpAppIpc, type McpAppDownloadSource } from "@shared/ipc/mcp-app";
import { handle } from "./handle";

/** 代取远程资源的上限；App 内容不可信，不能让一个链接把内存或磁盘无限写满。 */
const MAX_FETCHED_BYTES = 256 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;

function assertDestination(destination: unknown): string {
  const trimmed = typeof destination === "string" ? destination.trim() : "";
  if (!trimmed || !isAbsolute(trimmed) || !basename(trimmed)) {
    throw new Error("mcp_app_download_destination_invalid");
  }
  const parent = dirname(trimmed);
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    throw new Error("mcp_app_download_destination_invalid");
  }
  return trimmed;
}

/**
 * 先写临时文件再 rename，保证目标路径要么是完整文件要么不存在。
 * Windows 上 rename 不能覆盖已存在文件，需先删除。
 */
async function writeAtomically(
  destination: string,
  write: (tempPath: string) => Promise<void> | void,
): Promise<void> {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempPath = join(dirname(destination), `.${basename(destination)}.${process.pid}-${nonce}.tmp`);
  try {
    await write(tempPath);
    if (process.platform === "win32" && existsSync(destination)) unlinkSync(destination);
    renameSync(tempPath, destination);
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {}
    throw error;
  }
}

async function fetchToFile(url: string, tempPath: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("mcp_app_download_url_invalid");
  }
  const response = await net.fetch(parsed.toString(), {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`mcp_app_download_fetch_failed:${response.status}`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_FETCHED_BYTES) {
    throw new Error("mcp_app_download_too_large");
  }
  let received = 0;
  const limited = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > MAX_FETCHED_BYTES) {
        controller.error(new Error("mcp_app_download_too_large"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body.pipeThrough(limited) as never),
    createWriteStream(tempPath),
  );
}

/** MCP App `ui/download-file` 的落盘实现。目标路径由渲染进程经系统保存对话框取得。 */
export async function saveMcpAppDownload(
  destination: unknown,
  source: McpAppDownloadSource,
): Promise<void> {
  const target = assertDestination(destination);
  if (source.kind === "inline") {
    if (typeof source.data !== "string") throw new Error("mcp_app_download_payload_invalid");
    const buffer = Buffer.from(source.data, source.encoding === "base64" ? "base64" : "utf-8");
    await writeAtomically(target, (tempPath) => writeFileSync(tempPath, buffer));
    return;
  }
  if (source.kind === "url" && typeof source.url === "string") {
    await writeAtomically(target, (tempPath) => fetchToFile(source.url, tempPath));
    return;
  }
  throw new Error("mcp_app_download_payload_invalid");
}

export function registerMcpAppIpc(): void {
  handle(mcpAppIpc.download, async (payload) => {
    await saveMcpAppDownload(payload?.destination, payload?.source);
  });
}
