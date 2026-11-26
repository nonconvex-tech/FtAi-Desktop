import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");

/**
 * 随主进程打包进 `dist-electron/mcp-app-vendor/` 的可视化离线静态库白名单。
 *
 * 打包版 `app.asar` 不携带 `node_modules`（见 `scripts/package/before-build.cjs`），
 * 因此必须在编译主进程时把这组只读静态产物拷入 `dist-electron/mcp-app-vendor/`，
 * 由 `ftai-mcp-app://<instance-uuid>/vendor/*` 同源协议直接读取，确保断网/内网环境下零延迟可用。
 */
export const MCP_APP_VENDOR_FILES = [
  { src: "mermaid/dist/mermaid.min.js", dest: "mermaid.min.js" },
  { src: "echarts/dist/echarts.min.js", dest: "echarts.min.js" },
  { src: "katex/dist/katex.min.js", dest: "katex.min.js" },
  { src: "katex/dist/katex.min.css", dest: "katex.min.css" },
  ...[
    "KaTeX_AMS-Regular.woff2",
    "KaTeX_Caligraphic-Bold.woff2",
    "KaTeX_Caligraphic-Regular.woff2",
    "KaTeX_Fraktur-Bold.woff2",
    "KaTeX_Fraktur-Regular.woff2",
    "KaTeX_Main-Bold.woff2",
    "KaTeX_Main-BoldItalic.woff2",
    "KaTeX_Main-Italic.woff2",
    "KaTeX_Main-Regular.woff2",
    "KaTeX_Math-BoldItalic.woff2",
    "KaTeX_Math-Italic.woff2",
    "KaTeX_SansSerif-Bold.woff2",
    "KaTeX_SansSerif-Italic.woff2",
    "KaTeX_SansSerif-Regular.woff2",
    "KaTeX_Script-Regular.woff2",
    "KaTeX_Size1-Regular.woff2",
    "KaTeX_Size2-Regular.woff2",
    "KaTeX_Size3-Regular.woff2",
    "KaTeX_Size4-Regular.woff2",
    "KaTeX_Typewriter-Regular.woff2",
  ].map((font) => ({
    src: `katex/dist/fonts/${font}`,
    dest: `fonts/${font}`,
  })),
];

export function copyMcpAppVendor(
  outDir = resolve(rootDir, "dist-electron/mcp-app-vendor"),
) {
  mkdirSync(join(outDir, "fonts"), { recursive: true });
  for (const item of MCP_APP_VENDOR_FILES) {
    const sourcePath = resolve(rootDir, "node_modules", item.src);
    if (!existsSync(sourcePath)) {
      throw new Error(`[McpAppVendor] 缺少离线静态库源文件: ${sourcePath}`);
    }
    copyFileSync(sourcePath, join(outDir, item.dest));
  }
}
