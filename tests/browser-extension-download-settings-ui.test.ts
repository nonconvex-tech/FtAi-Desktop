import { describe, expect, it } from "vitest";
import type { ExternalBrowserStatus, ExternalInstallResult } from "@shared/browser/external/protocol";
import { getExternalBrowserSettingsUi } from "@/lib/browser/external/settings-ui";

/**
 * 设置页 Chrome 部分的显示规则：
 * - `storeGuide`：正式档、本机组件就绪、扩展没装 → 正式档引导（无论构建是否有离线下载地址）；
 *   引导里同一时刻只展示一个安装途径，离线包不再折叠在商店引导下方，途径见 browser-external-install-path-settings-ui.test.ts；
 * - `downloadFallback`：构建没有离线下载地址时为 false；
 * - `updateRequired`：正式档、协议不符且要更新的是扩展 → 「需要更新」；
 * - `updateAvailable`：正式档、已连接、协议没变、扩展版本低于配套版本 → 详情页「有新版扩展」；开发档一律不出；
 * - 开发档照旧是构建 + 加载 `dist/dev` 的四步（`installGuide`），不显示商店引导与离线兜底；
 * - `externalInstall`：正式档、本机组件就绪、扩展没装 → 「安装到 Chrome」（`available`），清单已写好时为 `pending`；
 * - `externalInstallBlocked`：同上且上一次「安装到 Chrome」因移除过 / 找不到 Chrome 没写清单 → 对应原因；
 *   状态里 Chrome 记着移除过（`externalRemoved`）时，清单在也按移除过处理（Chrome 不会再按清单安装）。
 */
type Common = Partial<Pick<ExternalBrowserStatus, "channel" | "nativeHost" | "extensionInstalled" | "download" | "pairedExtensionVersion" | "externalManifest" | "externalRemoved">>;
const base: Common = { channel: "production", nativeHost: { state: "ready" }, extensionInstalled: false, download: true, pairedExtensionVersion: "1.2.3" };
const disconnected = (patch: Common = {}) => ({ state: "disconnected", ...base, ...patch }) as ExternalBrowserStatus;
const connected = (extensionVersion: string, patch: Common = {}) => ({
  state: "connected", ...base, extensionInstalled: true, ...patch,
  browser: { name: "Chrome", version: "159", extensionVersion, instanceId: "i" },
}) as ExternalBrowserStatus;
const mismatch = (upgrade: "app" | "extension", patch: Common = {}) => ({
  state: "version_mismatch", upgrade, appProtocolVersion: upgrade === "extension" ? 8 : 7, extensionProtocolVersion: upgrade === "extension" ? 7 : 8,
  ...base, extensionInstalled: true, ...patch,
}) as ExternalBrowserStatus;
const ui = (status: ExternalBrowserStatus) => getExternalBrowserSettingsUi(status, null);
const uiAfter = (status: ExternalBrowserStatus, lastInstall: ExternalInstallResult | null) => getExternalBrowserSettingsUi(status, null, lastInstall);

describe("商店主引导与离线直装兜底", () => {
  it("正式档、就绪、没装、有下载地址 → 正式档引导；不出开发档引导", () => {
    expect(ui(disconnected())).toMatchObject({ storeGuide: true, installGuide: false });
  });

  it("正式档、就绪、没装、没有下载地址 → 照常显示商店主引导，不显示离线兜底", () => {
    for (const download of [false, undefined]) {
      expect(ui(disconnected({ download })), `download=${download}`).toMatchObject({ storeGuide: true, downloadFallback: false, installGuide: false });
    }
  });

  it("开发档是构建 + 加载四步，有下载地址也不出商店引导与离线兜底", () => {
    for (const channel of ["dev", undefined] as const) {
      expect(ui(disconnected({ channel })), `channel=${channel}`).toMatchObject({ installGuide: true, storeGuide: false, downloadFallback: false });
    }
  });

  it.each([
    ["扩展已装（已停用或没连上）", disconnected({ extensionInstalled: true })],
    ["已连接", connected("1.2.3")],
    ["本机组件正在准备", disconnected({ nativeHost: { state: "installing" } })],
    ["本机组件状态还没到", disconnected({ nativeHost: undefined })],
    ["本机组件安装失败", disconnected({ nativeHost: { state: "failed", code: "host_install_failed" } })],
    ["不支持的平台", { state: "unsupported", channel: "production", download: true } as ExternalBrowserStatus],
  ])("%s：三种引导都不出", (_label, status) => {
    expect(ui(status)).toMatchObject({ storeGuide: false, downloadFallback: false, installGuide: false });
  });
});

describe("需要更新（协议不符）", () => {
  it("正式档、要更新的是扩展 → updateRequired", () => {
    expect(ui(mismatch("extension"))).toMatchObject({ updateRequired: true, updateAvailable: false });
  });

  it("要升级的是 FtAi（扩展更新）→ 不出，照旧「请升级 FtAi」", () => {
    expect(ui(mismatch("app")).updateRequired).toBe(false);
  });

  it("开发档 → 不出，照旧「重新构建并重新加载」", () => {
    expect(ui(mismatch("extension", { channel: "dev" })).updateRequired).toBe(false);
  });

  it("构建没有离线下载地址时照常出「需要更新」（仍可去商店更新）", () => {
    for (const download of [false, undefined]) {
      expect(ui(mismatch("extension", { download })).updateRequired, `download=${download}`).toBe(true);
    }
  });

  it("协议相符（已连接、没连上）都不出", () => {
    expect(ui(connected("1.0.0")).updateRequired).toBe(false);
    expect(ui(disconnected({ extensionInstalled: true })).updateRequired).toBe(false);
  });
});

describe("有新版扩展（协议没变、版本落后）", () => {
  it.each([
    ["1.2.2", "1.2.3", true],
    ["1.2.3", "1.2.3", false],
    ["1.2.4", "1.2.3", false],
    ["2.0.0", "1.2.3", false],
    // 按数字逐段比，不按字符串比
    ["1.9.0", "1.10.0", true],
    ["1.10.0", "1.9.0", false],
    // Chrome 扩展版本是 1～4 段整数，缺的段按 0
    ["1.2", "1.2.0", false],
    ["1.2", "1.2.1", true],
    ["1.2.3", "1.2.3.1", true],
  ])("已连接 %s、配套 %s → %s", (current, paired, expected) => {
    expect(ui(connected(current, { pairedExtensionVersion: paired })).updateAvailable).toBe(expected);
  });

  it.each([
    ["扩展版本读不懂", "1.2.x", "1.2.3"],
    ["扩展版本为空", "", "1.2.3"],
    ["配套版本读不懂", "1.2.3", "next"],
  ])("%s → 不出（不误报）", (_label, current, paired) => {
    expect(ui(connected(current, { pairedExtensionVersion: paired })).updateAvailable).toBe(false);
  });

  it("构建没有离线下载地址 → 版本落后时仍提示「有新版扩展」（可去商店更新）", () => {
    for (const download of [false, undefined]) {
      expect(ui(connected("1.0.0", { download })).updateAvailable, `download=${download}`).toBe(true);
    }
  });

  it("没有配套版本 → 不出", () => {
    expect(ui(connected("1.0.0", { pairedExtensionVersion: undefined })).updateAvailable).toBe(false);
  });

  it("开发档一律不出", () => {
    expect(ui(connected("1.0.0", { channel: "dev", pairedExtensionVersion: "9.9.9" })).updateAvailable).toBe(false);
  });

  it("没连上（不知道扩展版本）→ 不出", () => {
    expect(ui(disconnected({ extensionInstalled: true })).updateAvailable).toBe(false);
  });
});

describe("安装到 Chrome（外部安装）", () => {
  it("正式档、就绪、没装、没写过清单 → 「安装到 Chrome」", () => {
    for (const externalManifest of [undefined, false]) {
      expect(ui(disconnected({ externalManifest })), `externalManifest=${externalManifest}`).toMatchObject({
        externalInstall: "available", externalInstallBlocked: null, storeGuide: true,
      });
    }
  });

  it("没点过（上一次结果为 null）→ 「安装到 Chrome」", () => {
    expect(uiAfter(disconnected(), null)).toMatchObject({ externalInstall: "available", externalInstallBlocked: null });
  });

  it("清单已写好、扩展还没装上 → 等 Chrome 安装", () => {
    expect(ui(disconnected({ externalManifest: true }))).toMatchObject({ externalInstall: "pending", externalInstallBlocked: null });
    expect(uiAfter(disconnected({ externalManifest: true }), "written")).toMatchObject({ externalInstall: "pending", externalInstallBlocked: null });
  });

  it("上一次因移除过没写清单 → 仍可安装，同时说明移除过", () => {
    expect(uiAfter(disconnected(), "removed")).toMatchObject({ externalInstall: "available", externalInstallBlocked: "removed" });
  });

  it("上一次没找到 Google Chrome → 仍可安装，同时说明找不到 Chrome", () => {
    expect(uiAfter(disconnected(), "chrome_missing")).toMatchObject({ externalInstall: "available", externalInstallBlocked: "chrome_missing" });
  });

  it("上一次的结果是已装上 → 不算没写清单的原因", () => {
    expect(uiAfter(disconnected(), "already_installed")).toMatchObject({ externalInstall: "available", externalInstallBlocked: null });
  });

  it.each([
    ["扩展已装、没启用", disconnected({ extensionInstalled: true })],
    ["已连接", connected("1.2.3")],
    ["清单还在、扩展已装上", disconnected({ extensionInstalled: true, externalManifest: true })],
    ["开发档", disconnected({ channel: "dev" })],
    ["档位缺省", disconnected({ channel: undefined })],
    ["本机组件正在准备", disconnected({ nativeHost: { state: "installing" } })],
    ["本机组件状态还没到", disconnected({ nativeHost: undefined })],
    ["本机组件安装失败", disconnected({ nativeHost: { state: "failed", code: "host_install_failed" } })],
    ["不支持的平台", { state: "unsupported", channel: "production", download: true } as ExternalBrowserStatus],
  ])("%s → 没有「安装到 Chrome」", (_label, status) => {
    expect(ui(status)).toMatchObject({ externalInstall: null, externalInstallBlocked: null });
  });

  it.each([
    ["扩展已装、没启用", disconnected({ extensionInstalled: true })],
    ["已连接", connected("1.2.3")],
  ])("扩展装上后（%s）不再显示上一次的移除过", (_label, status) => {
    expect(uiAfter(status, "removed")).toMatchObject({ externalInstall: null, externalInstallBlocked: null });
  });

  it("开发档不显示上一次的结果", () => {
    expect(uiAfter(disconnected({ channel: "dev" }), "removed")).toMatchObject({ externalInstall: null, externalInstallBlocked: null });
    expect(uiAfter(disconnected({ channel: "dev" }), "chrome_missing")).toMatchObject({ externalInstall: null, externalInstallBlocked: null });
  });

  // 清单装上后用户又在 Chrome 里移除：清单还在、扩展没装，Chrome 不会再按清单安装，不能一直停在等待状态
  it("清单在、Chrome 记着移除过 → 改为引导去商店，不再等 Chrome 安装", () => {
    const status = disconnected({ externalManifest: true, externalRemoved: true });
    expect(ui(status)).toMatchObject({ externalInstall: "available", externalInstallBlocked: "removed" });
    expect(uiAfter(status, "written")).toMatchObject({ externalInstall: "available", externalInstallBlocked: "removed" });
  });

  it("清单在、没有移除记录 → 仍等 Chrome 安装", () => {
    for (const externalRemoved of [false, undefined]) {
      expect(ui(disconnected({ externalManifest: true, externalRemoved })), `externalRemoved=${externalRemoved}`)
        .toMatchObject({ externalInstall: "pending", externalInstallBlocked: null });
    }
  });

  it.each([
    ["扩展已装、没启用", disconnected({ extensionInstalled: true, externalManifest: true, externalRemoved: true })],
    ["已连接", connected("1.2.3", { externalManifest: true, externalRemoved: true })],
  ])("记着移除过但扩展已装上（%s）→ 没有「安装到 Chrome」", (_label, status) => {
    expect(ui(status)).toMatchObject({ externalInstall: null, externalInstallBlocked: null });
  });

  it("开发档记着移除过 → 没有「安装到 Chrome」", () => {
    expect(ui(disconnected({ channel: "dev", externalManifest: true, externalRemoved: true })))
      .toMatchObject({ externalInstall: null, externalInstallBlocked: null });
  });

  it("清单不在但记着移除过 → 「安装到 Chrome」并说明移除过", () => {
    for (const externalManifest of [false, undefined]) {
      expect(ui(disconnected({ externalManifest, externalRemoved: true })), `externalManifest=${externalManifest}`)
        .toMatchObject({ externalInstall: "available", externalInstallBlocked: "removed" });
    }
  });
});
