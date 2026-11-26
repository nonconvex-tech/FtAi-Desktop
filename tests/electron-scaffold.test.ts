import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMain, buildPreload } from "../scripts/build/build-electron.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "..");

describe("Electron 工程脚手架与构建验证", () => {
  it("能够成功编译 Main 与 Preload 脚本并生成目标产物", async () => {
    await Promise.all([buildMain(), buildPreload()]);

    const mainPath = resolve(rootDir, "dist-electron/main/index.js");
    const preloadPath = resolve(rootDir, "dist-electron/preload/index.cjs");
    const mermaidVendorPath = resolve(rootDir, "dist-electron/mcp-app-vendor/mermaid.min.js");
    const echartsVendorPath = resolve(rootDir, "dist-electron/mcp-app-vendor/echarts.min.js");
    const katexFontPath = resolve(rootDir, "dist-electron/mcp-app-vendor/fonts/KaTeX_Main-Regular.woff2");

    expect(existsSync(mainPath)).toBe(true);
    expect(existsSync(preloadPath)).toBe(true);
    expect(existsSync(mermaidVendorPath)).toBe(true);
    expect(existsSync(echartsVendorPath)).toBe(true);
    expect(existsSync(katexFontPath)).toBe(true);

    const mainContent = readFileSync(mainPath, "utf-8");
    const preloadContent = readFileSync(preloadPath, "utf-8");

    expect(mainContent).toContain("WindowManager");
    expect(mainContent).toContain("ProtocolManager");
    expect(preloadContent).toContain("contextBridge");
    expect(preloadContent).toContain("electronAPI");
  });
});
