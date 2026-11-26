import { describe, expect, it } from "vitest";
import type { ExternalNativeHostStatus } from "@shared/browser/external/protocol";
import { extensionBuildCommand, getExternalBrowserSettingsUi, installGuideDirectory } from "@/lib/browser/external/settings-ui";

const ready: ExternalNativeHostStatus = { state: "ready" };

// 宿主默认安装，设置页那一行按宿主状态显示三态，「重试」只在失败时出现
describe("主行：宿主状态三态", () => {
  it.each([
    ["还没开始检查（字段缺省）", undefined, "preparing", null],
    ["正在装", { state: "installing" }, "preparing", null],
    ["已就绪", { state: "ready" }, "manage", null],
    ["失败：缺宿主程序", { state: "failed", code: "host_binary_missing" }, "retry", "host_binary_missing"],
    ["失败：写入失败", { state: "failed", code: "host_install_failed" }, "retry", "host_install_failed"],
  ] as const)("%s", (_name, nativeHost, primary, hostFailure) => {
    const ui = getExternalBrowserSettingsUi({ state: "disconnected", nativeHost } as never, null);
    expect(ui.primary).toBe(primary);
    expect(ui.hostFailure).toBe(hostFailure);
  });

  it("没有「安装」入口：任何宿主状态下主行都不会出现安装按钮", () => {
    for (const nativeHost of [undefined, { state: "installing" }, { state: "ready" }, { state: "failed", code: "host_install_failed" }]) {
      expect(getExternalBrowserSettingsUi({ state: "disconnected", nativeHost } as never, null).primary).not.toBe("install");
    }
  });

  it("非 macOS：按「当前系统暂不支持」处理，不显示安装失败，也没有重试", () => {
    const ui = getExternalBrowserSettingsUi({ state: "unsupported", nativeHost: { state: "failed", code: "host_install_failed" } }, null);
    expect(ui.primary).toBeNull();
    expect(ui.hostFailure).toBeNull();
    expect(getExternalBrowserSettingsUi({ state: "unsupported" }, null)).toMatchObject({ primary: null, hostFailure: null, installGuide: false });
  });
});

describe("主行与详情内容（宿主就绪后才显示扩展与连接信息）", () => {
  it.each([
    [{ state: "installing" }, false, "disconnected", { primary: "preparing", installation: null, connection: false, extensionAction: null }],
    [ready, false, "disconnected", { primary: "manage", installation: "missing", connection: false, extensionAction: "install", enableHint: false }],
    [ready, true, "disconnected", { primary: "manage", installation: "installed", connection: true, extensionAction: "remove", enableHint: true }],
    [ready, true, "connected", { primary: "manage", installation: "installed", connection: true, extensionAction: "remove", enableHint: false }],
    // 握手比磁盘检测更可靠：连接中不能出现一边可用、一边引导安装的矛盾。
    [ready, false, "connected", { primary: "manage", installation: "installed", connection: true, extensionAction: "remove", enableHint: false }],
  ] as const)("宿主=%o 扩展=%s 连接=%s", (nativeHost, extensionInstalled, state, expected) => {
    const ui = getExternalBrowserSettingsUi({ state, nativeHost, extensionInstalled } as never, null);
    expect(ui).toMatchObject(expected);
    // 详情页不再有标签列表
    expect(ui).not.toHaveProperty("tabs");
  });
});

// 扩展只在开发版开放，主页面给出从构建到加载的安装步骤
describe("安装步骤卡片", () => {
  it.each([
    // 引导只在宿主就绪、扩展没装好时出现；宿主失败时只显示失败说明和「重试」，「正在准备」时也不显示
    ["连接程序还在准备", { state: "disconnected", nativeHost: { state: "installing" } }, false],
    ["连接程序缺字段（还没开始检查）", { state: "disconnected" }, false],
    ["连接程序写入失败，扩展已在 Chrome 里", { state: "disconnected", nativeHost: { state: "failed", code: "host_install_failed" }, extensionInstalled: true }, false],
    ["连接程序已损坏、扩展没装", { state: "disconnected", nativeHost: { state: "failed", code: "host_binary_missing" }, extensionInstalled: false }, false],
    ["连接程序失败，但扩展之前已连上", { state: "connected", nativeHost: { state: "failed", code: "host_install_failed" }, extensionInstalled: true }, false],
    ["连接程序就绪、扩展没装", { state: "disconnected", nativeHost: ready, extensionInstalled: false }, true],
    ["都装好并已连接", { state: "connected", nativeHost: ready, extensionInstalled: true }, false],
    // 边界：扩展被停用仍算「装好了」，由详情页的「请启用扩展」提示接手
    ["扩展装了但被停用", { state: "disconnected", nativeHost: ready, extensionInstalled: true }, false],
    ["平台不支持", { state: "unsupported" }, false],
  ])("%s", (_name, status, shown) => {
    expect(getExternalBrowserSettingsUi(status as never, null).installGuide).toBe(shown);
  });

  it("构建命令按档位，缺档位时按开发档", () => {
    expect(extensionBuildCommand("dev")).toBe("pnpm build:browser-extension");
    expect(extensionBuildCommand("production")).toBe("pnpm build:browser-extension:production");
    expect(extensionBuildCommand(undefined)).toBe("pnpm build:browser-extension");
  });

  it("扩展目录：主进程给了绝对路径就用，没给就按档位退回相对路径", () => {
    expect(installGuideDirectory({ state: "disconnected", channel: "dev", extensionDirectory: "/repo/apps/browser-extension/dist/dev" })).toBe("/repo/apps/browser-extension/dist/dev");
    expect(installGuideDirectory({ state: "disconnected", channel: "production" })).toBe("apps/browser-extension/dist/production");
    expect(installGuideDirectory({ state: "disconnected" })).toBe("apps/browser-extension/dist/dev");
  });
});
