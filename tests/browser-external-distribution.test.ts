import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ensureNativeHost } from "../apps/electron/main/browser/external/host-install";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("扩展产物与原生宿主清单契约", () => {
  it("dev 宿主安装后不依赖 Desktop 源文件，更新也不截断旧宿主文件", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ftai-host-install-")); directories.push(directory);
    const source = join(directory, "Desktop/project/ftai-browser-host");
    await mkdir(join(directory, "Desktop/project"), { recursive: true });
    await writeFileExecutable(source, "host-v1");
    const options = { channel: "dev" as const, sourceBinary: source, homeDirectory: directory, chromeDirectory: join(directory, "manifests"), platform: "darwin" as const };
    const installed = await ensureNativeHost(options);
    // Chrome 启动的进程不能依赖终端的 Desktop 权限；安装产物必须独立于仓库。
    expect(installed.hostPath.startsWith(join(directory, "Library", "Application Support") + sep)).toBe(true);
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
    await expect(ensureNativeHost({ channel: "dev", platform: "linux", homeDirectory: directory })).rejects.toThrow("unsupported_platform");
    await expect(ensureNativeHost({ channel: "dev", platform: "darwin", sourceBinary: "/nonexistent/ftai-host", homeDirectory: directory })).rejects.toThrow("host_binary_missing");
    await expect(ensureNativeHost({ channel: "dev", platform: "win32", sourceBinary: "/nonexistent/ftai-host.exe", homeDirectory: directory })).rejects.toThrow("host_binary_missing");
  });
});

async function writeFileExecutable(path: string, content: string): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content);
  await chmod(path, 0o755);
}
