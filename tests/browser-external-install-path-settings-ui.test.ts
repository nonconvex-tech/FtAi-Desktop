import { describe, expect, it } from "vitest";
import type { ExternalBrowserStatus, ExternalInstallResult, ExternalInstallSource } from "@shared/browser/external/protocol";
import { getExternalBrowserSettingsUi, shouldProbeWebStore, type WebStoreProbeState } from "@/lib/browser/external/settings-ui";

/**
 * 设置页 Chrome 扩展的安装途径与更新提示：
 * - `installPath`：正式档、本机组件就绪、平台支持、扩展没装时唯一展示的安装途径，由应用商店探测结果与是否在等 Chrome 安装（清单已写好、没移除过）决定；
 * - `updateMethod`：需要更新或有新版时，按已装扩展的安装方式走商店或离线包；
 * - `suggestStoreVersion`：装的是离线包而应用商店能访问时，建议换成商店版。
 */
type Common = Partial<Pick<ExternalBrowserStatus,
  "channel" | "nativeHost" | "extensionInstalled" | "download" | "pairedExtensionVersion" | "externalManifest" | "externalRemoved" | "installSource">>;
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
const ui = (status: ExternalBrowserStatus, webStore: WebStoreProbeState, lastInstall: ExternalInstallResult | null = null) =>
  getExternalBrowserSettingsUi(status, null, lastInstall, webStore);

const PROBE_STATES: WebStoreProbeState[] = ["idle", "checking", "reachable", "unreachable", "unpublished"];

describe("唯一安装途径", () => {
  it("扩展没装、能访问、没移除过、没写清单 → 安装到 Chrome（有没有下载地址都一样）", () => {
    for (const download of [true, false]) {
      for (const externalManifest of [undefined, false]) {
        expect(ui(disconnected({ download, externalManifest }), "reachable").installPath, `download=${download} externalManifest=${externalManifest}`)
          .toBe("external");
      }
    }
  });

  // 清单写好、Chrome 没记着移除过：商店还没探完或能访问时都保持等 Chrome 安装，不退回「正在检查」
  it.each([
    ["还没探", "idle"],
    ["正在探", "checking"],
    ["能访问", "reachable"],
  ] as const)("扩展没装、写了清单、没移除过、%s → 安装到 Chrome，仍在等 Chrome 安装", (_label, webStore) => {
    for (const download of [true, false]) {
      for (const lastInstall of [null, "written"] as const) {
        expect(ui(disconnected({ externalManifest: true, download }), webStore, lastInstall), `download=${download} lastInstall=${lastInstall}`)
          .toMatchObject({ installPath: "external", externalInstall: "pending" });
      }
    }
  });

  // 清单写好也只在商店确定用不了时换途径：按构建有没有下载地址给离线包或无可用途径
  const MANIFEST_STORE_UNUSABLE = [
    ["访问不了", "unreachable"],
    ["条目未发布", "unpublished"],
  ] as const;

  it.each(MANIFEST_STORE_UNUSABLE)("扩展没装、写了清单、没移除过、%s、构建有下载地址 → 离线包", (_label, webStore) => {
    for (const lastInstall of [null, "written"] as const) {
      expect(ui(disconnected({ externalManifest: true, download: true }), webStore, lastInstall).installPath, `lastInstall=${lastInstall}`)
        .toBe("offline");
    }
  });

  it.each(MANIFEST_STORE_UNUSABLE)("扩展没装、写了清单、没移除过、%s、构建没有下载地址 → 无可用途径", (_label, webStore) => {
    for (const download of [false, undefined]) {
      for (const lastInstall of [null, "written"] as const) {
        expect(ui(disconnected({ externalManifest: true, download }), webStore, lastInstall).installPath, `download=${download} lastInstall=${lastInstall}`)
          .toBe("unavailable");
      }
    }
  });

  it.each([
    ["状态里记着移除过", disconnected({ externalRemoved: true }), null],
    ["清单在、状态里记着移除过", disconnected({ externalManifest: true, externalRemoved: true }), null],
    ["上一次安装结果是移除过", disconnected(), "removed"],
  ] as const)("扩展没装、能访问、%s → 前往应用商店", (_label, status, lastInstall) => {
    expect(ui(status, "reachable", lastInstall).installPath).toBe("store");
  });

  it.each([
    ["访问不了", "unreachable"],
    ["条目未发布", "unpublished"],
  ] as const)("扩展没装、%s、构建有下载地址 → 离线包", (_label, webStore) => {
    expect(ui(disconnected({ download: true }), webStore).installPath).toBe("offline");
  });

  it.each([
    ["访问不了", "unreachable"],
    ["条目未发布", "unpublished"],
  ] as const)("扩展没装、%s、构建没有下载地址 → 无可用途径", (_label, webStore) => {
    for (const download of [false, undefined]) {
      expect(ui(disconnected({ download }), webStore).installPath, `download=${download}`).toBe("unavailable");
    }
  });

  // 移除过只在应用商店能访问时改走应用商店；商店用不了时与没移除过一样，按有没有下载地址选
  const REMOVED_STORE_UNUSABLE = ([
    ["状态里记着移除过", { externalRemoved: true }, null],
    ["清单在、状态里记着移除过", { externalManifest: true, externalRemoved: true }, null],
    ["上一次安装结果是移除过", {}, "removed"],
  ] as const).flatMap(([removedLabel, patch, lastInstall]) => ([
    ["访问不了", "unreachable"],
    ["条目未发布", "unpublished"],
  ] as const).map(([storeLabel, webStore]) => [removedLabel, storeLabel, patch, lastInstall, webStore] as const));

  it.each(REMOVED_STORE_UNUSABLE)("扩展没装、%s、%s、构建有下载地址 → 离线包", (_removed, _store, patch, lastInstall, webStore) => {
    expect(ui(disconnected({ ...patch, download: true }), webStore, lastInstall).installPath).toBe("offline");
  });

  it.each(REMOVED_STORE_UNUSABLE)("扩展没装、%s、%s、构建没有下载地址 → 无可用途径", (_removed, _store, patch, lastInstall, webStore) => {
    for (const download of [false, undefined]) {
      expect(ui(disconnected({ ...patch, download }), webStore, lastInstall).installPath, `download=${download}`).toBe("unavailable");
    }
  });

  // 商店还没探出结果、又不在等 Chrome 安装时一律正在检查：带着移除过或找不到 Chrome 的原因也不先摆出某条途径
  const CHECKING_CASES = ([
    ["没写清单、没移除过、没有上次结果", {}, null],
    ["状态里记着移除过", { externalRemoved: true }, null],
    ["清单在、状态里记着移除过", { externalManifest: true, externalRemoved: true }, null],
    ["上一次安装结果是移除过", {}, "removed"],
    ["上一次安装结果是找不到 Chrome", {}, "chrome_missing"],
  ] as const).flatMap(([reasonLabel, patch, lastInstall]) => ([
    ["还没探", "idle"],
    ["正在探", "checking"],
  ] as const).map(([storeLabel, webStore]) => [reasonLabel, storeLabel, patch, lastInstall, webStore] as const));

  it.each(CHECKING_CASES)("扩展没装、%s、%s → 正在检查", (_reason, _store, patch, lastInstall, webStore) => {
    for (const download of [true, false]) {
      expect(ui(disconnected({ ...patch, download }), webStore, lastInstall).installPath, `download=${download}`).toBe("checking");
    }
  });

  it.each([
    ["已连接", connected("1.2.3")],
    ["已装未连接", disconnected({ extensionInstalled: true })],
    ["需要更新", mismatch("extension")],
    ["商店版", connected("1.2.3", { installSource: "webstore" })],
    ["外部安装版", connected("1.2.3", { installSource: "external" })],
    ["离线包", disconnected({ extensionInstalled: true, installSource: "unpacked" })],
    ["其他安装方式", connected("1.2.3", { installSource: "other" })],
  ])("扩展已装（%s）→ 不显示安装途径", (_label, status) => {
    for (const webStore of PROBE_STATES) {
      expect(ui(status, webStore).installPath, `webStore=${webStore}`).toBeNull();
    }
  });

  it("开发档 → 不显示安装途径", () => {
    for (const channel of ["dev", undefined] as const) {
      for (const webStore of PROBE_STATES) {
        expect(ui(disconnected({ channel }), webStore).installPath, `channel=${channel} webStore=${webStore}`).toBeNull();
      }
    }
  });

  it.each([
    ["本机组件正在准备", disconnected({ nativeHost: { state: "installing" } })],
    ["本机组件状态还没到", disconnected({ nativeHost: undefined })],
    ["本机组件安装失败", disconnected({ nativeHost: { state: "failed", code: "host_install_failed" } })],
    ["平台不支持", { state: "unsupported", channel: "production", download: true } as ExternalBrowserStatus],
  ])("%s → 不显示安装途径", (_label, status) => {
    for (const webStore of PROBE_STATES) {
      expect(ui(status, webStore).installPath, `webStore=${webStore}`).toBeNull();
    }
  });
});

describe("按安装方式的更新途径", () => {
  const SOURCES: [ExternalInstallSource | undefined, "store" | "offline"][] = [
    ["webstore", "store"],
    ["external", "store"],
    ["unpacked", "offline"],
    ["other", "store"],
    [undefined, "store"],
  ];

  // 更新途径只跟安装方式走：应用商店探测到哪一步、结果如何都不影响
  it.each(SOURCES)("需要更新、安装方式 %s → %s，不随应用商店探测结果变", (installSource, expected) => {
    for (const webStore of PROBE_STATES) {
      expect(ui(mismatch("extension", { installSource }), webStore).updateMethod, `webStore=${webStore}`).toBe(expected);
    }
  });

  it.each(SOURCES)("有新版、安装方式 %s → %s，不随应用商店探测结果变", (installSource, expected) => {
    for (const webStore of PROBE_STATES) {
      expect(ui(connected("1.0.0", { installSource }), webStore).updateMethod, `webStore=${webStore}`).toBe(expected);
    }
  });

  it.each([
    ["已连接、版本相同", connected("1.2.3", { installSource: "unpacked" })],
    ["已装未连接", disconnected({ extensionInstalled: true, installSource: "unpacked" })],
    ["要升级的是 FtAi", mismatch("app", { installSource: "unpacked" })],
    ["开发档、协议不符", mismatch("extension", { channel: "dev", installSource: "unpacked" })],
    ["开发档、版本落后", connected("1.0.0", { channel: "dev", installSource: "unpacked" })],
    ["扩展没装", disconnected()],
  ])("不需要更新也没有新版（%s）→ 没有更新途径", (_label, status) => {
    expect(ui(status, "reachable").updateMethod).toBeNull();
  });
});

describe("建议换商店版", () => {
  it.each([
    ["已连接", connected("1.2.3", { installSource: "unpacked" })],
    ["已装未连接", disconnected({ extensionInstalled: true, installSource: "unpacked" })],
  ])("扩展已装（%s）、离线包、能访问 → 建议", (_label, status) => {
    expect(ui(status, "reachable").suggestStoreVersion).toBe(true);
  });

  it.each([
    ["访问不了", "unreachable"],
    ["条目未发布", "unpublished"],
    ["正在探", "checking"],
  ] as const)("离线包、%s → 不建议", (_label, webStore) => {
    expect(ui(connected("1.2.3", { installSource: "unpacked" }), webStore).suggestStoreVersion).toBe(false);
  });

  it.each(["webstore", "external", "other"] as const)("能访问、安装方式 %s → 不建议", (installSource) => {
    expect(ui(connected("1.2.3", { installSource }), "reachable").suggestStoreVersion).toBe(false);
  });
});

describe("什么时候重新探测应用商店", () => {
  const MINUTE = 60_000;
  const now = 1_800_000_000_000;

  it.each([
    ["从没探过", null],
    ["刚探过", now - 1],
    ["恰好 5 分钟前", now - 5 * MINUTE],
    ["一小时前", now - 60 * MINUTE],
  ] as const)("进入页面（%s）→ 要探", (_label, lastProbedAt) => {
    expect(shouldProbeWebStore("enter", lastProbedAt, now)).toBe(true);
  });

  it.each([
    ["5 分钟多 1 毫秒", 5 * MINUTE + 1],
    ["30 分钟", 30 * MINUTE],
  ] as const)("重新获得焦点、距上次探测 %s → 要探", (_label, elapsed) => {
    expect(shouldProbeWebStore("focus", now - elapsed, now)).toBe(true);
  });

  it.each([
    ["0 毫秒", 0],
    ["1 分钟", MINUTE],
    ["5 分钟少 1 毫秒", 5 * MINUTE - 1],
    ["恰好 5 分钟", 5 * MINUTE],
  ] as const)("重新获得焦点、距上次探测 %s → 不探", (_label, elapsed) => {
    expect(shouldProbeWebStore("focus", now - elapsed, now)).toBe(false);
  });

  it("重新获得焦点、从没探过 → 要探", () => {
    expect(shouldProbeWebStore("focus", null, now)).toBe(true);
  });
});
