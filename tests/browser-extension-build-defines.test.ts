import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserExtensionDefines } from "../scripts/lib/browser-extension-build.mjs";
import { cliInstall, devInstall, packagedInstall } from "../scripts/lib/host-install.mjs";

/**
 * 构建时与 Chrome 扩展有关的值。开不开放由宿主的能力键决定，构建只给下载信息与强制开关：
 * - 主进程的 define（`scripts/lib/browser-extension-build.mjs`，正式构建与开发版共用）：下载目录取 `FTAI_BROWSER_EXTENSION_DOWNLOAD_URL`，
 *   没设时为空串，设了必须是 https，否则构建失败；配套版本是扩展 package.json 的版本；
 * - 安装说明（`scripts/lib/host-install.mjs`）的 `browserExtension`：开发版与打包版都是 `=1` → true、`=0` → false、其他不写（跟随开关）。
 */
const EXTENSION_VERSION = (JSON.parse(readFileSync("apps/browser-extension/package.json", "utf8")) as { version: string }).version;
const DOWNLOAD = "https://download.example.com/browser-extension";

afterEach(() => { vi.unstubAllEnvs(); });

describe("主进程的 define", () => {
  const value = (env: Record<string, string | undefined>, name: keyof ReturnType<typeof browserExtensionDefines>) =>
    JSON.parse(browserExtensionDefines(env)[name]) as unknown;

  it("下载目录取 FTAI_BROWSER_EXTENSION_DOWNLOAD_URL，前后空白去掉；没设或为空时为空串（不提供下载）", () => {
    expect(value({}, "__FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__")).toBe("");
    expect(value({ FTAI_BROWSER_EXTENSION_DOWNLOAD_URL: "  " }, "__FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__")).toBe("");
    expect(value({ FTAI_BROWSER_EXTENSION_DOWNLOAD_URL: ` ${DOWNLOAD} ` }, "__FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__")).toBe(DOWNLOAD);
  });

  it.each(["http://download.example.com/browser-extension", "file:///tmp/browser-extension", "download.example.com/browser-extension", "javascript:alert(1)"])(
    "下载目录不是 https（%s）时构建失败",
    (url) => {
      expect(() => browserExtensionDefines({ FTAI_BROWSER_EXTENSION_DOWNLOAD_URL: url })).toThrow("FTAI_BROWSER_EXTENSION_DOWNLOAD_URL");
    },
  );

  it("配套版本是扩展 package.json 的版本", () => {
    expect(value({}, "__FTAI_BROWSER_EXTENSION_VERSION__")).toBe(EXTENSION_VERSION);
  });
});

describe("安装说明的 browserExtension（宿主的强制开关）", () => {
  const install = (channel: "dev" | "packaged") => channel === "dev"
    ? devInstall(process.cwd(), "/Applications/Electron.app/Contents/MacOS/Electron", "darwin", () => false)
    : packagedInstall({ platform: "darwin", executable: "FtAi Desktop", version: "1.2.3" });

  it.each(["dev", "packaged"] as const)("%s：=1 写 true，=0 写 false", (channel) => {
    vi.stubEnv("FTAI_BROWSER_EXTENSION", "1");
    expect(install(channel).browserExtension).toBe(true);
    vi.stubEnv("FTAI_BROWSER_EXTENSION", "0");
    expect(install(channel).browserExtension).toBe(false);
  });

  it.each(["dev", "packaged"] as const)("%s：不设或其他值都不写这一项（跟随管理端开关）", (channel) => {
    for (const value of [undefined, "", "true", "yes", "2"]) {
      vi.stubEnv("FTAI_BROWSER_EXTENSION", value as string);
      expect(Object.prototype.hasOwnProperty.call(install(channel), "browserExtension"), `FTAI_BROWSER_EXTENSION=${value}`).toBe(false);
    }
  });

  it("命令行安装包不带浏览器扩展", () => {
    for (const value of [undefined, "1", "0"]) {
      vi.stubEnv("FTAI_BROWSER_EXTENSION", value as string);
      expect(cliInstall("1.2.3")).not.toHaveProperty("browserExtension");
    }
  });
});
