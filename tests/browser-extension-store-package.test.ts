import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import zhCN from "@/i18n/messages/zh-CN";
import enUS from "@/i18n/messages/en-US";
// @ts-expect-error 构建入口是原生 ESM 脚本，由产物契约测试验证。
import { buildExtension } from "../apps/browser-extension/build.mjs";

/**
 * 商店上架包：`pnpm package:browser-extension` 按正式档构建，
 * 产物是 `apps/browser-extension/dist/store/ftai-browser-extension-<版本>.zip`，ZIP 里只有构建产物。
 *
 * 出包脚本与构建入口都是原生 ESM；测试直接跑它们，不改写、也不 mock。
 * ZIP 用系统自带的 unzip 读取，避免为断言新增依赖。
 */
const REPO = fileURLToPath(new URL("..", import.meta.url));
const EXTENSION = join(REPO, "apps", "browser-extension");
const STORE = join(EXTENSION, "dist/store");
const run = promisify(execFile);

const directories: string[] = [];
afterAll(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function buildManifest(channel: "dev" | "production") {
  const outdir = await mkdtemp(join(tmpdir(), `ftai-8-${channel}-`));
  directories.push(outdir);
  await buildExtension({ channel, outdir });
  const manifest = JSON.parse(await readFile(join(outdir, "manifest.json"), "utf8"));
  const locales = {
    zh: JSON.parse(await readFile(join(outdir, "_locales/zh_CN/messages.json"), "utf8")),
    en: JSON.parse(await readFile(join(outdir, "_locales/en/messages.json"), "utf8")),
  };
  return { outdir, manifest, locales };
}

/** 读 PNG 文件头里的宽高：8 字节签名 + 4 字节块长度 + "IHDR" + 宽 + 高。 */
function pngSize(bytes: Buffer) {
  expect(bytes.subarray(0, 8), "不是 PNG").toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** ZIP 里的条目名；目录条目（以 / 结尾）不算文件。 */
async function zipEntries(zip: string): Promise<string[]> {
  const { stdout } = await run("/usr/bin/unzip", ["-Z1", zip]);
  return stdout.split("\n").map(line => line.trim()).filter(line => line && !line.endsWith("/"));
}

async function zipText(zip: string, entry: string): Promise<string> {
  const { stdout } = await run("/usr/bin/unzip", ["-p", zip, entry], { maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
  return stdout;
}

/** 跑 `package:browser-extension`：命令从 package.json 取，不另抄一份脚本路径。 */
async function runPackageCommand(...extra: string[]) {
  const scripts = JSON.parse(await readFile(join(REPO, "package.json"), "utf8")).scripts as Record<string, string>;
  const command = scripts["package:browser-extension"];
  expect(command, "package.json 缺少 package:browser-extension 命令").toBeTypeOf("string");
  const match = /node\s+(\S+\.mjs)/.exec(command);
  expect(match, `package:browser-extension 必须是直接跑出包脚本，当前是：${command}`).not.toBeNull();
  await run(process.execPath, [match![1], ...extra], { cwd: REPO });
}

describe("上架包：正式档清单", () => {
  it("版本号由 apps/browser-extension/package.json 单独管理：1.0.0，构建出的清单跟着它", async () => {
    const pkg = JSON.parse(await readFile(join(EXTENSION, "package.json"), "utf8"));
    expect(pkg.version).toBe("1.0.0");
    const { manifest } = await buildManifest("production");
    expect(manifest.version).toBe(pkg.version);
  });

  it("清单带 16/32/48/128 四档图标，文件真实存在且 PNG 尺寸与档位一致；名字取正式名", async () => {
    const { outdir, manifest, locales } = await buildManifest("production");
    expect(Object.keys(manifest.icons ?? {}).sort()).toEqual(["128", "16", "32", "48"]);
    for (const size of [16, 32, 48, 128]) {
      // 引用的文件必须真实存在：动态 import 会直接抛出，等于测试失败
      const bytes = await readFile(join(outdir, manifest.icons[String(size)]));
      expect({ size, ...pngSize(bytes) }).toEqual({ size, width: size, height: size });
    }
    expect(locales.zh.extensionName.message).toBe(zhCN.settings.browserExtension.manifestName);
    expect(locales.en.extensionName.message).toBe(enUS.settings.browserExtension.manifestName);
    expect(locales.zh.extensionName.message).not.toContain("开发版");
  });

  it("清单简介用商店文案，并落进清单的 _locales（商店拿它当一句话简介）", async () => {
    const { locales } = await buildManifest("production");
    expect(zhCN.settings.browserExtension.manifestDescription).toBe("把 Chrome 连接到本机的 FtAi 桌面应用，让 FtAi 在单独的标签分组里替你打开、读取、截图和操作网页。");
    expect(enUS.settings.browserExtension.manifestDescription).toBe("Connects Chrome to the FtAi desktop app so FtAi can open, read, capture and operate web pages for you in its own tab group.");
    // 商店一句话简介上限 132 个字符
    expect(zhCN.settings.browserExtension.manifestDescription.length).toBeLessThanOrEqual(132);
    expect(enUS.settings.browserExtension.manifestDescription.length).toBeLessThanOrEqual(132);
    expect(locales.zh.extensionDescription.message).toBe(zhCN.settings.browserExtension.manifestDescription);
    expect(locales.en.extensionDescription.message).toBe(enUS.settings.browserExtension.manifestDescription);
  });

  // 回归用例：上架时不收窄权限，这条锁的是「一个都不多加、一个都不删」，是防手滑的护栏。
  it("权限与现在完全一致：逐项比对，防止顺手加权限或删权限", async () => {
    const { manifest } = await buildManifest("production");
    expect([...manifest.permissions].sort()).toEqual(["alarms", "debugger", "nativeMessaging", "scripting", "storage", "tabGroups", "tabs", "webNavigation"]);
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
  });

  it("开发档与正式档共用同一套图标，名字带「开发版」", async () => {
    const production = await buildManifest("production");
    const dev = await buildManifest("dev");
    expect(Object.keys(dev.manifest.icons ?? {}).sort()).toEqual(["128", "16", "32", "48"]);
    expect(dev.manifest.icons).toEqual(production.manifest.icons);
    for (const [size, path] of Object.entries(dev.manifest.icons as Record<string, string>)) {
      const bytes = await readFile(join(dev.outdir, path));
      expect({ size, ...pngSize(bytes) }).toEqual({ size, width: Number(size), height: Number(size) });
    }
    expect(dev.locales.zh.extensionName.message).toBe(zhCN.settings.browserExtension.manifestDevName);
    expect(dev.locales.zh.extensionName.message).toContain("开发版");
    expect(dev.locales.en.extensionName.message).toBe(enUS.settings.browserExtension.manifestDevName);
  });
});

describe("上架包：出包命令与 ZIP 内容", () => {
  let produced: { zip: string; entries: string[]; manifest: any } | undefined;
  /** 只跑一次出包命令，多个断言共用同一份产物。 */
  async function packageOnce() {
    if (produced) return produced;
    const { version } = JSON.parse(await readFile(join(EXTENSION, "package.json"), "utf8"));
    const zip = join(STORE, `ftai-browser-extension-${version}.zip`);
    await rm(zip, { force: true });
    await runPackageCommand();
    const entries = await zipEntries(zip);
    return (produced = { zip, entries, manifest: JSON.parse(await zipText(zip, "manifest.json")) });
  }

  it("产物路径是 apps/browser-extension/dist/store/ftai-browser-extension-<版本>.zip，ZIP 里只有白名单里的构建产物", async () => {
    const { zip, entries, manifest } = await packageOnce();
    expect(zip.endsWith(join("apps", "browser-extension", "dist", "store", "ftai-browser-extension-1.0.0.zip"))).toBe(true);
    expect(manifest.version).toBe("1.0.0");
    // 白名单：清单、脚本、图标（按清单里的路径）、两种语言的 _locales，多一个文件都不行。
    // 源码目录、node_modules、私钥都靠这条挡在门外。
    const expected = ["background.js", "manifest.json", ...Object.values(manifest.icons as Record<string, string>), "_locales/en/messages.json", "_locales/zh_CN/messages.json"];
    expect([...entries].sort()).toEqual([...expected].sort());
  });

  it("ZIP 里绝不能出现私钥：没有 .pem，也没有 keys.local 下的任何东西", async () => {
    const { entries } = await packageOnce();
    expect(entries.filter(entry => /\.pem$/i.test(entry) || entry.includes("keys.local"))).toEqual([]);
  });

  it("清单 key 默认不写：商店自己分配 ID，避免把本地公钥带进上架包", async () => {
    const { manifest } = await packageOnce();
    expect(manifest).not.toHaveProperty("key");
  });

  it("清单 key 可切换：package:browser-extension --keep-key 保留 channels.json 正式档的公钥", async () => {
    const channels = JSON.parse(await readFile(join(EXTENSION, "channels.json"), "utf8"));
    const { version } = JSON.parse(await readFile(join(EXTENSION, "package.json"), "utf8"));
    await runPackageCommand("--keep-key");
    const manifest = JSON.parse(await zipText(join(STORE, `ftai-browser-extension-${version}.zip`), "manifest.json"));
    expect(manifest.key).toBe(channels.production.key);
  });
});
