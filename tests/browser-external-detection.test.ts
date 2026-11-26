import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import channels from "../apps/browser-extension/channels.json";
import { detectChromeExtension } from "../apps/electron/main/browser/external/extension-status";

let root: string;
const id = channels.dev.extensionId;
const installed = () => detectChromeExtension({ channel: "dev", chromeDirectory: root });
async function prefs(profile: string, file: string, value: unknown) {
  const dir = join(root, profile); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
}
const entry = (path?: string) => ({ extensions: { settings: { [id]: path ? { path } : {} } } });
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "b3d-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
describe("Chrome 扩展只读检测", () => {
  it.each(["", "Default", "Profile 1", "Custom profile"])("识别根与一级配置 %s 的已解压扩展", async (profile) => {
    await mkdir(join(root, "unpacked"));
    await prefs(profile, "Secure Preferences", entry(join(root, "unpacked")));
    const before = await readFile(join(root, profile, "Secure Preferences"));
    expect(await installed()).toBe(true);
    expect(await readFile(join(root, profile, "Secure Preferences"))).toEqual(before);
  });
  it("Secure Preferences 优先于旧 Preferences", async () => {
    await mkdir(join(root, "unpacked"));
    await prefs("Default", "Secure Preferences", { extensions: { settings: {} } });
    await prefs("Default", "Preferences", entry(join(root, "unpacked")));
    expect(await installed()).toBe(false);
  });
  it.each(["missing", "broken"])("安全配置 %s 时读 Preferences，识别 opsettings", async (kind) => {
    await mkdir(join(root, "unpacked"));
    if (kind === "broken") await prefs("Default", "Secure Preferences", "{");
    await prefs("Default", "Preferences", { extensions: { opsettings: { [id]: { path: join(root, "unpacked") } } } });
    expect(await installed()).toBe(true);
  });
  it.each(["unpacked", "Extensions/unpacked"])("相对路径支持 %s", async (location) => {
    await mkdir(join(root, "Default", location), { recursive: true });
    await prefs("Default", "Secure Preferences", entry("unpacked"));
    expect(await installed()).toBe(true);
  });
  it("已移走的路径和普通文件不算扩展目录", async () => {
    await prefs("Default", "Secure Preferences", entry("gone")); expect(await installed()).toBe(false);
    await writeFile(join(root, "Default", "gone"), "file"); expect(await installed()).toBe(false);
  });
  it("条目没有路径时核对 Extensions 目录，停用标记不影响安装态", async () => {
    await prefs("Default", "Secure Preferences", { extensions: { settings: { [id]: { state: 0 } } } });
    expect(await installed()).toBe(false);
    await mkdir(join(root, "Default", "Extensions", id), { recursive: true });
    expect(await installed()).toBe(true);
  });
  it("两个配置文件均损坏或缺失时回退目录；不抛异常", async () => {
    expect(await installed()).toBe(false);
    await prefs("Profile 1", "Secure Preferences", "{");
    await mkdir(join(root, "Profile 1", "Extensions", id), { recursive: true });
    expect(await installed()).toBe(true);
  });
  it("只识别当前档位，不递归扫描二级配置目录", async () => {
    await mkdir(join(root, "unpacked"));
    await prefs("Default", "Secure Preferences", { extensions: { settings: { [channels.production.extensionId]: { path: join(root, "unpacked") } } } });
    expect(await installed()).toBe(false);
    expect(await detectChromeExtension({ channel: "production", chromeDirectory: root })).toBe(true);
    await prefs("nested/Profile 2", "Secure Preferences", entry(join(root, "unpacked")));
    expect(await installed()).toBe(false);
  });
});
