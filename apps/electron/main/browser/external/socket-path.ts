import { join } from "node:path";

const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";

/** 判断路径是否已经是 Windows Named Pipe（如 `\\.\pipe\...` 或 `//./pipe/...`）。 */
export function isWindowsPipePath(socketPath: string): boolean {
  return socketPath.startsWith(WINDOWS_PIPE_PREFIX) || socketPath.startsWith("//./pipe/");
}

/**
 * 把 `browser-host.sock` 路径确定性地映射成 Windows Named Pipe 名称（`\\.\pipe\ftai-browser-host-<hash>`）。
 *
 * 与 Rust 侧 `apps/browser-host/src/lib.rs::windows_pipe_name` 使用完全一致的规范化（`/`→`\` 并转 ASCII 小写）
 * 和 64 位 FNV-1a 算法，确保主进程与 `ftai-browser-host.exe` 始终连到同一条命名管道。
 */
export function windowsBrowserHostPipeName(socketPath: string): string {
  if (isWindowsPipePath(socketPath)) {
    return socketPath.replaceAll("/", "\\");
  }
  const normalized = socketPath.replaceAll("/", "\\").toLowerCase();
  const bytes = Buffer.from(normalized, "utf8");
  let hash = 0xcbf29ce484222325n;
  const prime = 0x0100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return `${WINDOWS_PIPE_PREFIX}ftai-browser-host-${hash.toString(16).padStart(16, "0")}`;
}

/** 解析当前平台的外部浏览器监听地址：macOS/Unix 为 UDS 路径，Windows 为确定性 Named Pipe。 */
export function browserHostSocketPath(ftaiHome: string, platform: NodeJS.Platform = process.platform): string {
  const sock = join(ftaiHome, "browser-host.sock");
  return platform === "win32" ? windowsBrowserHostPipeName(sock) : sock;
}
