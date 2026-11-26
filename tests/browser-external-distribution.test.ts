import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
// @ts-expect-error 构建入口是原生 ESM 脚本，由产物契约测试验证。
import { buildExtension } from "../apps/browser-extension/build.mjs";
import { ensureNativeHost } from "../apps/electron/main/browser/external/host-install";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("扩展产物与原生宿主清单契约", () => {
  it.each(["dev", "production"])("%s 档固定公钥生成的 ID 与清单允许的来源严格一致", async (channel) => {
    const directory = await mkdtemp(join(tmpdir(), "ftai-extension-")); directories.push(directory);
    await buildExtension({ channel, outdir: join(directory, "extension") });
    const manifest = JSON.parse(await readFile(join(directory, "extension/manifest.json"), "utf8"));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.minimum_chrome_version).toBe("120");
    // tabGroups：每个对话一个标签页分组
    expect(manifest.permissions.sort()).toEqual(["alarms", "debugger", "nativeMessaging", "scripting", "storage", "tabGroups", "tabs", "webNavigation"]);
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
    const id = [...createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest().subarray(0, 16)]
      .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join("");
    const binary = join(directory, "ftai-browser-host");
    await writeFileExecutable(binary, "占位可执行文件");
    const installed = await ensureNativeHost({ channel: channel as "dev" | "production", sourceBinary: binary, homeDirectory: directory, chromeDirectory: directory, platform: "darwin" });
    const host = JSON.parse(await readFile(installed.manifestPath, "utf8"));
    expect(host).toMatchObject({ type: "stdio", allowed_origins: [`chrome-extension://${id}/`] });
    expect(await readFile(installed.hostPath, "utf8")).toBe("占位可执行文件");
    const bundle = await readFile(join(directory, "extension/background.js"), "utf8");
    expect(bundle).toContain(host.name);
    expect(bundle).toContain("alarms.onAlarm.addListener");
    const chinese = JSON.parse(await readFile(join(directory, "extension/_locales/zh_CN/messages.json"), "utf8"));
    const english = JSON.parse(await readFile(join(directory, "extension/_locales/en/messages.json"), "utf8"));
    expect(Object.keys(chinese).sort()).toEqual(Object.keys(english).sort());
    expect(chinese.extensionDescription.message).not.toBe(english.extensionDescription.message);
  });
  it("dev 宿主安装后不依赖 Desktop 源文件，更新也不截断旧宿主文件", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ftai-host-install-")); directories.push(directory);
    const source = join(directory, "Desktop/project/ftai-browser-host");
    await mkdir(join(directory, "Desktop/project"), { recursive: true });
    await writeFileExecutable(source, "host-v1");
    const options = { channel: "dev" as const, sourceBinary: source, homeDirectory: directory, chromeDirectory: join(directory, "manifests"), platform: "darwin" as const };
    const installed = await ensureNativeHost(options);
    // Chrome 启动的进程不能依赖终端的 Desktop 权限；安装产物必须独立于仓库。
    expect(installed.hostPath.startsWith(join(directory, "Library/Application Support") + "/")).toBe(true);
    expect(installed.hostPath).not.toBe(source);
    await rm(source);
    expect(await readFile(installed.hostPath, "utf8")).toBe("host-v1");
    await writeFileExecutable(source, "host-v2");
    await ensureNativeHost(options);
    expect(await readFile(installed.hostPath, "utf8")).toBe("host-v2");
  });
  it("不允许未实现平台或不存在的二进制生成可安装清单", async () => {
    // 入口是「确保就绪」；临时目录作 home，失败时不会写到真实的 Chrome 宿主目录
    const directory = await mkdtemp(join(tmpdir(), "ftai-host-refuse-")); directories.push(directory);
    await expect(ensureNativeHost({ channel: "dev", platform: "win32", homeDirectory: directory })).rejects.toThrow("unsupported_platform");
    await expect(ensureNativeHost({ channel: "dev", platform: "darwin", sourceBinary: "/nonexistent/ftai-host", homeDirectory: directory })).rejects.toThrow("host_binary_missing");
  });
});

async function writeFileExecutable(path: string, content: string): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content);
  await chmod(path, 0o755);
}
