import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import channels from "../apps/browser-extension/channels.json";
import { detectChromeInstallSource, installSourceFromLocation } from "../apps/electron/main/browser/external/extension-status";

// 安装方式只对正式档有意义（商店、外部安装、离线包都是正式档扩展）；别的扩展 ID 用开发档的
const id = channels.production.extensionId;
const otherId = channels.dev.extensionId;

describe("Chrome 来源编号换算安装方式", () => {
  it.each([
    [1, "webstore"],
    [6, "external"],
    [4, "unpacked"],
  ] as const)("%s → %s", (location, expected) => {
    expect(installSourceFromLocation(location)).toBe(expected);
  });

  it.each([
    ["0", 0], ["2", 2], ["3", 3], ["5", 5], ["7", 7], ["8", 8], ["9", 9], ["10", 10],
    ["负数", -1], ["小数", 1.5],
    ["字符串 \"1\"", "1"], ["字符串 \"6\"", "6"], ["字符串 \"webstore\"", "webstore"],
    ["缺失", undefined], ["null", null],
  ])("%s → 其他", (_label, location) => {
    expect(installSourceFromLocation(location)).toBe("other");
  });
});

describe("从 Chrome 配置目录读出已装扩展的安装方式", () => {
  let root: string;
  const source = () => detectChromeInstallSource({ channel: "production", chromeDirectory: root });

  async function prefs(profile: string, file: "Secure Preferences" | "Preferences", value: unknown) {
    const dir = join(root, profile);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  }

  /**
   * 仿 Chrome 的真实布局写一条已装扩展：商店版与外部安装版装在配置的 Extensions 目录下（相对路径），
   * 解压版指向配置外的目录（绝对路径）。目录都真实建好，让夹具与「已装」的磁盘状态一致。
   */
  async function entry(profile: string, location: number): Promise<Record<string, unknown>> {
    if (location === 4) {
      const unpacked = join(root, "unpacked");
      await mkdir(unpacked, { recursive: true });
      return { location, path: unpacked };
    }
    const version = `${id}/1.0.0_0`;
    await mkdir(join(root, profile, "Extensions", version), { recursive: true });
    return { location, path: version };
  }

  async function install(profile: string, location: number, file: "Secure Preferences" | "Preferences" = "Secure Preferences") {
    await prefs(profile, file, { extensions: { settings: { [id]: await entry(profile, location) } } });
  }

  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ftai-install-source-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each([
    ["商店版", 1, "webstore"],
    ["外部安装版", 6, "external"],
    ["解压版", 4, "unpacked"],
  ] as const)("配置目录里装着%s（来源编号 %s）→ %s", async (_label, location, expected) => {
    await install("Default", location);
    expect(await source()).toBe(expected);
  });

  it("没装（配置里只有别的扩展）→ 没有结果", async () => {
    await prefs("Default", "Secure Preferences", { extensions: { settings: { [otherId]: { location: 1, path: `${otherId}/1.0.0_0` } } } });
    expect(await source()).toBeNull();
  });

  it("没有任何配置文件 → 没有结果", async () => {
    await mkdir(join(root, "Default"), { recursive: true });
    expect(await source()).toBeNull();
  });

  it("Secure Preferences 损坏 → 跳过它，读 Preferences", async () => {
    await prefs("Default", "Secure Preferences", "{");
    await install("Default", 1, "Preferences");
    expect(await source()).toBe("webstore");
  });

  it("配置文件都损坏 → 没有结果，不报错", async () => {
    await prefs("Default", "Secure Preferences", "{");
    await prefs("Default", "Preferences", "not json");
    await expect(source()).resolves.toBeNull();
  });

  it("某个配置目录的文件损坏 → 跳过它，照常读别的配置目录", async () => {
    await prefs("Default", "Secure Preferences", "{");
    await install("Profile 1", 6);
    expect(await source()).toBe("external");
  });

  it("根目录不存在 → 没有结果", async () => {
    expect(await detectChromeInstallSource({ channel: "production", chromeDirectory: join(root, "missing") })).toBeNull();
  });

  it("一个配置目录里装着、另一个没装 → 以装着的为准", async () => {
    await prefs("Default", "Secure Preferences", { extensions: { settings: { [otherId]: { location: 1, path: `${otherId}/1.0.0_0` } } } });
    await install("Profile 1", 4);
    expect(await source()).toBe("unpacked");
  });
});
