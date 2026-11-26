import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHostManager, removeLegacyProbeHost } from "../apps/electron/main/browser/external/host-install";

/**
 * 启动时删掉早期验收留下的探针宿主。
 * 只认 `tech.ft.ftai.browser.probe4a` 这一个名字，按固定路径删（Chrome 宿主目录下的清单 + FtAi 宿主程序目录下的同名目录），
 * 不用通配，也不信探针清单里的 path 字段——其他清单（FtAi 两档、codex、Claude）一概不碰。
 * 在临时目录里构造与真实机器相同的布局，经 homeDirectory / chromeDirectory 注入。
 */
let root: string;
let homeDirectory: string;
let chromeDirectory: string;
let hostsRoot: string;

const PROBE = "tech.ft.ftai.browser.probe4a";
const OTHER_MANIFESTS = [
  "tech.ft.ftai.browser.dev.json",
  "tech.ft.ftai.browser.json",
  "com.openai.codexextension.json",
  "com.anthropic.claude_browser_extension.json",
  // 名字相近的也不能被当成探针删掉（证明没有用通配）
  "tech.ft.ftai.browser.probe4b.json",
  "tech.ft.ftai.browser.probe4a.json.bak",
];
const OTHER_HOST_DIRECTORIES = ["tech.ft.ftai.browser", "tech.ft.ftai.browser.dev", "tech.ft.ftai.browser.probe4b"];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ftai-browser-legacy-probe-"));
  homeDirectory = join(root, "home");
  chromeDirectory = join(root, "chrome", "NativeMessagingHosts");
  hostsRoot = join(homeDirectory, "Library", "Application Support", "FtAi", "NativeMessagingHosts");
  await mkdir(chromeDirectory, { recursive: true });
  for (const name of OTHER_MANIFESTS) await writeFile(join(chromeDirectory, name), `{"name":"${name}"}`);
  for (const name of OTHER_HOST_DIRECTORIES) {
    await mkdir(join(hostsRoot, name), { recursive: true });
    await writeFile(join(hostsRoot, name, "host"), name);
  }
  await mkdir(join(hostsRoot, PROBE), { recursive: true });
  await writeFile(join(hostsRoot, PROBE, "FtAi Probe"), "probe");
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function writeProbeManifest(path: string): Promise<void> {
  await writeFile(join(chromeDirectory, `${PROBE}.json`), JSON.stringify({ name: PROBE, path, type: "stdio", allowed_origins: [] }));
}

describe("清理旧探针", () => {
  it("只删探针清单和它固定的程序目录；其他清单与程序目录原样保留", async () => {
    await writeProbeManifest(join(hostsRoot, PROBE, "FtAi Probe"));

    await removeLegacyProbeHost({ homeDirectory, chromeDirectory });

    await expect(stat(join(chromeDirectory, `${PROBE}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(hostsRoot, PROBE))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(chromeDirectory)).sort()).toEqual([...OTHER_MANIFESTS].sort());
    for (const name of OTHER_MANIFESTS) expect(await readFile(join(chromeDirectory, name), "utf8")).toBe(`{"name":"${name}"}`);
    expect((await readdir(hostsRoot)).sort()).toEqual([...OTHER_HOST_DIRECTORIES].sort());
    for (const name of OTHER_HOST_DIRECTORIES) expect(await readFile(join(hostsRoot, name, "host"), "utf8")).toBe(name);
  });

  it("探针清单的 path 指向正式宿主程序或别处：那里都不被删", async () => {
    const elsewhere = join(root, "elsewhere", "ftai-browser-host");
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await writeFile(elsewhere, "别人的文件");
    // 先指向别处
    await writeProbeManifest(elsewhere);
    await removeLegacyProbeHost({ homeDirectory, chromeDirectory });
    expect(await readFile(elsewhere, "utf8")).toBe("别人的文件");

    // 再指向正式档宿主程序
    await writeProbeManifest(join(hostsRoot, "tech.ft.ftai.browser", "host"));
    await removeLegacyProbeHost({ homeDirectory, chromeDirectory });
    expect(await readFile(join(hostsRoot, "tech.ft.ftai.browser", "host"), "utf8")).toBe("tech.ft.ftai.browser");
    await expect(stat(join(chromeDirectory, `${PROBE}.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("探针已经不在（第二次启动）：什么都不做，也不报错", async () => {
    await rm(join(hostsRoot, PROBE), { recursive: true });

    await expect(removeLegacyProbeHost({ homeDirectory, chromeDirectory })).resolves.toBeUndefined();
    await expect(removeLegacyProbeHost({ homeDirectory, chromeDirectory })).resolves.toBeUndefined();

    expect((await readdir(chromeDirectory)).sort()).toEqual([...OTHER_MANIFESTS].sort());
  });

  it("NativeHostManager 清理时用的是同一组注入目录", async () => {
    await writeProbeManifest(join(hostsRoot, PROBE, "FtAi Probe"));
    const manager = new NativeHostManager({ channel: "dev", homeDirectory, chromeDirectory, platform: "darwin" });

    await manager.removeLegacyProbe();

    await expect(stat(join(chromeDirectory, `${PROBE}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(hostsRoot, PROBE))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(chromeDirectory)).sort()).toEqual([...OTHER_MANIFESTS].sort());
  });
});
