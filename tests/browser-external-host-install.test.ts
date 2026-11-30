import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExternalNativeHostStatus } from "@shared/browser/external/protocol";
import {
  ensureNativeHost,
  NativeHostManager,
  resolveNativeHostPaths,
} from "../apps/electron/main/browser/external/host-install";

/**
 * 宿主默认安装。安装、修复、卸载收成一个「确保就绪」入口：
 * 缺了装上，坏了修好（清单任一字段不一致整份重写；程序内容不一致或当前用户不能执行就重新复制），一切正常什么都不写。
 * 全部在临时目录里跑，经 homeDirectory / chromeDirectory 注入，不碰真实的 Chrome 宿主目录。
 */
// 以 root 身份跑时 chmod 拦不住写入，「目录不可写」的用例没有意义
const runningAsRoot = process.getuid?.() === 0;
// 设成一个明显的过去时间，之后比较修改时间是否被动过（同一毫秒内的重写也能分辨）
const PAST = new Date("2020-01-01T00:00:00Z");

let root: string;
let sourceBinary: string;
let homeDirectory: string;
let chromeDirectory: string;
const readOnly: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ftai-browser-7a-ensure-"));
  sourceBinary = join(root, "binaries", "ftai-browser-host");
  homeDirectory = join(root, "home");
  chromeDirectory = join(root, "chrome", "NativeMessagingHosts");
  await mkdir(join(root, "binaries"), { recursive: true });
  await writeFile(sourceBinary, "host-v1");
  await chmod(sourceBinary, 0o755);
});

afterEach(async () => {
  // 先把测试里设成只读的目录改回来，否则清理不掉
  for (const directory of readOnly.splice(0)) await chmod(directory, 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const optionsFor = (channel: "dev" | "production" = "dev") =>
  ({ channel, sourceBinary, homeDirectory, chromeDirectory, platform: "darwin" as const });

async function readManifest(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8"));
}

/** 装好之后把清单和程序的修改时间拨回过去，便于判断后续有没有被重写。 */
async function installAndAge(channel: "dev" | "production" = "dev") {
  await ensureNativeHost(optionsFor(channel));
  const paths = resolveNativeHostPaths({ channel, homeDirectory, chromeDirectory });
  await utimes(paths.manifestPath, PAST, PAST);
  await utimes(paths.hostPath, PAST, PAST);
  return paths;
}

describe("确保宿主就绪：缺了装上", () => {
  it("清单、程序都不在：按档位复制可执行的副本，并写入正确的清单", async () => {
    const result = await ensureNativeHost(optionsFor("dev"));
    expect(result.hostPath).toBe(join(homeDirectory, "Library/Application Support/FtAi/NativeMessagingHosts/tech.ft.ftai.browser.dev/FtAi for Chrome Dev"));
    expect(result.manifestPath).toBe(join(chromeDirectory, "tech.ft.ftai.browser.dev.json"));
    expect(result).toMatchObject({ manifestWritten: true, binaryCopied: true });
    expect(await readManifest(result.manifestPath)).toMatchObject({
      name: "tech.ft.ftai.browser.dev",
      path: result.hostPath,
      type: "stdio",
      allowed_origins: ["chrome-extension://ikbhbhihckknlaklbahdfbcbhgabgmaf/"],
    });
    expect(await readFile(result.hostPath, "utf8")).toBe("host-v1");
    expect((await stat(result.hostPath)).mode & 0o111).toBeTruthy();

    const production = await ensureNativeHost(optionsFor("production"));
    expect(production.hostPath).toBe(join(homeDirectory, "Library/Application Support/FtAi/NativeMessagingHosts/tech.ft.ftai.browser/FtAi for Chrome"));
    expect(await readManifest(production.manifestPath)).toMatchObject({
      name: "tech.ft.ftai.browser",
      allowed_origins: ["chrome-extension://cdppicojcgejabligdihhmadlglgmnil/"],
    });
  });

  it("只有清单不在：补写清单，程序不重新复制", async () => {
    const paths = await installAndAge();
    const before = await stat(paths.hostPath);
    await rm(paths.manifestPath);

    const result = await ensureNativeHost(optionsFor());

    expect(result).toMatchObject({ manifestWritten: true, binaryCopied: false });
    expect(await readManifest(paths.manifestPath)).toMatchObject({ name: "tech.ft.ftai.browser.dev", path: paths.hostPath });
    expect((await stat(paths.hostPath)).ino).toBe(before.ino);
  });

  it("主进程打包后仍可解析档位并安装，不依赖产物旁的 channels.json", async () => {
    const outfile = join(root, "dist-electron/main/host-install.mjs");
    await build({ entryPoints: ["apps/electron/main/browser/external/host-install.ts"], outfile, bundle: true, platform: "node", format: "esm" });
    const bundled = await import(/* @vite-ignore */ pathToFileURL(outfile).href);
    const result = await bundled.ensureNativeHost(optionsFor("production"));
    expect((await readManifest(result.manifestPath)).allowed_origins).toEqual(["chrome-extension://cdppicojcgejabligdihhmadlglgmnil/"]);
  });
});

describe("确保宿主就绪：坏了修好", () => {
  // 清单与应写入的任何一项不一致，就整份重写回应写入的内容
  it.each([
    ["name", "tech.ft.ftai.browser.someone-else"],
    ["description", "被改过的说明"],
    ["path", "/tmp/somewhere-else/ftai-browser-host"],
    ["type", "pipe"],
    ["allowed_origins（扩展编号换成别的）", ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]],
  ] as const)("清单的 %s 被改过：整份重写，程序不动", async (label, value) => {
    const paths = await installAndAge();
    const expected = await readManifest(paths.manifestPath);
    const field = label.split("（")[0];
    await writeFile(paths.manifestPath, JSON.stringify({ ...expected, [field]: value }, null, 2));
    await utimes(paths.manifestPath, PAST, PAST);
    const host = await stat(paths.hostPath);

    const result = await ensureNativeHost(optionsFor());

    expect(result).toMatchObject({ manifestWritten: true, binaryCopied: false });
    expect(await readManifest(paths.manifestPath)).toEqual(expected);
    expect((await stat(paths.hostPath)).ino).toBe(host.ino);
    expect((await stat(paths.hostPath)).mtimeMs).toBe(PAST.getTime());
  });

  it("allowed_origins 里多了一个别的扩展：整份重写，只留本档位扩展", async () => {
    const paths = await installAndAge();
    const expected = await readManifest(paths.manifestPath);
    const origins = [...(expected.allowed_origins as string[]), "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/"];
    await writeFile(paths.manifestPath, JSON.stringify({ ...expected, allowed_origins: origins }, null, 2));

    await ensureNativeHost(optionsFor());

    expect(await readManifest(paths.manifestPath)).toEqual(expected);
  });

  // 五项都对、只是多出别的字段，也算与应写入的内容不一致
  it("清单多出别的字段：整份重写回应写入的内容，程序不动", async () => {
    const paths = await installAndAge();
    const expected = await readManifest(paths.manifestPath);
    await writeFile(paths.manifestPath, JSON.stringify({ ...expected, extra_field: "被加进来的字段" }, null, 2));
    await utimes(paths.manifestPath, PAST, PAST);
    const host = await stat(paths.hostPath);

    const result = await ensureNativeHost(optionsFor());

    expect(result).toMatchObject({ manifestWritten: true, binaryCopied: false });
    expect(await readManifest(paths.manifestPath)).toEqual(expected);
    expect((await stat(paths.hostPath)).ino).toBe(host.ino);
    expect((await stat(paths.hostPath)).mtimeMs).toBe(PAST.getTime());
  });

  it("清单不是合法的 JSON：整份重写", async () => {
    const paths = await installAndAge();
    const expected = await readManifest(paths.manifestPath);
    await writeFile(paths.manifestPath, "{ 半截");

    await expect(ensureNativeHost(optionsFor())).resolves.toMatchObject({ manifestWritten: true });

    expect(await readManifest(paths.manifestPath)).toEqual(expected);
  });

  it("程序被删掉：重新复制，清单不动", async () => {
    const paths = await installAndAge();
    await rm(paths.hostPath);

    const result = await ensureNativeHost(optionsFor());

    expect(result).toMatchObject({ manifestWritten: false, binaryCopied: true });
    expect(await readFile(paths.hostPath, "utf8")).toBe("host-v1");
    expect((await stat(paths.hostPath)).mode & 0o111).toBeTruthy();
    expect((await stat(paths.manifestPath)).mtimeMs).toBe(PAST.getTime());
  });

  it("程序内容被改坏：重新复制成源程序的内容，仍可执行，清单不动", async () => {
    const paths = await installAndAge();
    await writeFile(paths.hostPath, "被改坏的内容");
    await utimes(paths.hostPath, PAST, PAST);

    const result = await ensureNativeHost(optionsFor());

    expect(result).toMatchObject({ manifestWritten: false, binaryCopied: true });
    expect(await readFile(paths.hostPath, "utf8")).toBe("host-v1");
    expect((await stat(paths.hostPath)).mode & 0o111).toBeTruthy();
    expect((await stat(paths.manifestPath)).mtimeMs).toBe(PAST.getTime());
  });

  it("程序内容一致但去掉了执行权限：修成可执行，内容不变", async () => {
    // 被外部改成 0644 的副本哈希仍然一致，只比对内容会永远跳过它，Chrome 却拉不起不可执行的宿主。
    const paths = await installAndAge("production");
    await chmod(paths.hostPath, 0o644);

    const result = await ensureNativeHost(optionsFor("production"));

    expect(result).toMatchObject({ binaryCopied: true });
    expect((await stat(paths.hostPath)).mode & 0o111).toBeTruthy();
    expect(await readFile(paths.hostPath, "utf8")).toBe("host-v1");
  });

  it("源程序更新后换新副本：运行中的旧宿主进程仍能读到旧文件（原子替换，不截断旧 inode）", async () => {
    const paths = await installAndAge();
    const before = await stat(paths.hostPath);
    const runningHost = await open(paths.hostPath, "r");
    try {
      await writeFile(sourceBinary, "host-v2");
      await ensureNativeHost(optionsFor());
      expect((await stat(paths.hostPath)).ino).not.toBe(before.ino);
      expect(await runningHost.readFile("utf8")).toBe("host-v1");
      expect(await readFile(paths.hostPath, "utf8")).toBe("host-v2");
    } finally { await runningHost.close(); }
  });
});

describe("确保宿主就绪：一切正常与失败", () => {
  it("完全正常：什么都不写，清单与程序的修改时间、inode 都不变", async () => {
    const paths = await installAndAge();
    const manifest = await stat(paths.manifestPath);
    const host = await stat(paths.hostPath);

    const result = await ensureNativeHost(optionsFor());

    expect(result).toMatchObject({ manifestWritten: false, binaryCopied: false });
    const manifestAfter = await stat(paths.manifestPath);
    const hostAfter = await stat(paths.hostPath);
    expect(manifestAfter.mtimeMs).toBe(PAST.getTime());
    expect(hostAfter.mtimeMs).toBe(PAST.getTime());
    expect(manifestAfter.ino).toBe(manifest.ino);
    expect(hostAfter.ino).toBe(host.ino);
  });

  it("源程序不存在（开发版还没构建）：返回 host_binary_missing，不写清单也不留副本", async () => {
    await rm(sourceBinary);
    const paths = resolveNativeHostPaths({ channel: "dev", homeDirectory, chromeDirectory });

    await expect(ensureNativeHost(optionsFor())).rejects.toMatchObject({ code: "host_binary_missing" });

    await expect(stat(paths.manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.hostPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(runningAsRoot)("Chrome 宿主目录不可写：返回 host_install_failed，不留下半份清单或临时文件", async () => {
    await mkdir(chromeDirectory, { recursive: true });
    await chmod(chromeDirectory, 0o555); readOnly.push(chromeDirectory);

    await expect(ensureNativeHost(optionsFor())).rejects.toMatchObject({ code: "host_install_failed" });

    expect(await readdir(chromeDirectory)).toEqual([]);
  });

  it.skipIf(runningAsRoot)("程序目录不可写：返回 host_install_failed，不写清单", async () => {
    const paths = resolveNativeHostPaths({ channel: "dev", homeDirectory, chromeDirectory });
    // 正式宿主程序的父目录（…/FtAi/NativeMessagingHosts）建好后设成只读，档位子目录建不出来
    const hostsRoot = dirname(dirname(paths.hostPath));
    await mkdir(hostsRoot, { recursive: true });
    await chmod(hostsRoot, 0o555); readOnly.push(hostsRoot);

    await expect(ensureNativeHost(optionsFor())).rejects.toMatchObject({ code: "host_install_failed" });

    await expect(stat(paths.manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("非 macOS：返回 unsupported_platform，不写任何文件", async () => {
    await expect(ensureNativeHost({ ...optionsFor(), platform: "linux" })).rejects.toMatchObject({ code: "unsupported_platform" });
    await expect(stat(chromeDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(homeDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("两档各装各的：确保开发档时，正式档的清单与程序原样不动", async () => {
    const production = await installAndAge("production");
    const productionManifest = await readFile(production.manifestPath, "utf8");

    await ensureNativeHost(optionsFor("dev"));

    expect(await readFile(production.manifestPath, "utf8")).toBe(productionManifest);
    expect((await stat(production.manifestPath)).mtimeMs).toBe(PAST.getTime());
    expect((await stat(production.hostPath)).mtimeMs).toBe(PAST.getTime());
  });
});

describe("NativeHostManager：同一时间只跑一次，宿主状态经回调推出", () => {
  function manager(overrides: Partial<ReturnType<typeof optionsFor>> = {}) {
    const statuses: ExternalNativeHostStatus[] = [];
    const instance = new NativeHostManager({ ...optionsFor(), ...overrides, onStatus: (status) => statuses.push(status) });
    return { instance, statuses };
  }

  it("成功：先推「正在装」，再推「已就绪」，并把已就绪交回", async () => {
    const { instance, statuses } = manager();
    await expect(instance.ensure()).resolves.toEqual({ state: "ready" });
    expect(statuses).toEqual([{ state: "installing" }, { state: "ready" }]);
  });

  it("并发调两次（启动时的检查还没结束又点了「重试」）：只执行一次，两边拿到同一个结果", async () => {
    const { instance, statuses } = manager();
    const [first, second] = await Promise.all([instance.ensure(), instance.ensure()]);
    expect(first).toEqual({ state: "ready" });
    expect(second).toEqual(first);
    // 跑了两次的话会推两轮「正在装 → 已就绪」
    expect(statuses).toEqual([{ state: "installing" }, { state: "ready" }]);
  });

  it("上一次跑完之后再调：重新检查，不是永久缓存第一次的结果", async () => {
    const { instance, statuses } = manager();
    await instance.ensure();
    const paths = resolveNativeHostPaths({ channel: "dev", homeDirectory, chromeDirectory });
    await rm(paths.manifestPath);

    await expect(instance.ensure()).resolves.toEqual({ state: "ready" });

    expect(await readManifest(paths.manifestPath)).toMatchObject({ name: "tech.ft.ftai.browser.dev" });
    expect(statuses).toEqual([{ state: "installing" }, { state: "ready" }, { state: "installing" }, { state: "ready" }]);
  });

  it("失败：推「失败 + 错误码」并写一条带错误码的日志，不抛错、不弹窗", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await rm(sourceBinary);
    const { instance, statuses } = manager();

    await expect(instance.ensure()).resolves.toEqual({ state: "failed", code: "host_binary_missing" });

    expect(statuses).toEqual([{ state: "installing" }, { state: "failed", code: "host_binary_missing" }]);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).toContain("host_binary_missing");
  });

  // 构建命令不进界面，只写进主进程日志给开发者看
  it("缺宿主程序：警告日志里带上构建命令 pnpm build:browser-host（仓库里真实存在的脚本）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await rm(sourceBinary);
    const { instance } = manager();

    await instance.ensure();

    expect(JSON.stringify(warn.mock.calls)).toContain("pnpm build:browser-host");
    const scripts = JSON.parse(await readFile("package.json", "utf8")).scripts as Record<string, string>;
    expect(scripts).toHaveProperty("build:browser-host");
  });

  it.skipIf(runningAsRoot)("目录不可写时失败码是 host_install_failed；把问题修好后再调就成功", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mkdir(chromeDirectory, { recursive: true });
    await chmod(chromeDirectory, 0o555); readOnly.push(chromeDirectory);
    const { instance, statuses } = manager();

    await expect(instance.ensure()).resolves.toEqual({ state: "failed", code: "host_install_failed" });
    await chmod(chromeDirectory, 0o755);
    await expect(instance.ensure()).resolves.toEqual({ state: "ready" });

    expect(statuses.at(-1)).toEqual({ state: "ready" });
  });
});
