import { createPluginManagement, readmeVersion, updatablePlugins } from "@/stores/react/plugin-management";
import { PluginManagerError, type BatchInstallOutcome } from "@/services/plugin-manager.service";
import { capabilitiesFixture } from "./helpers/react-capabilities";
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(dispose => dispose()));
function model() { const port = capabilitiesFixture().management; Object.assign(port, service); const store = createPluginManagement(port); cleanup.push(store.dispose); return store; }
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ManagedPlugin, MarketPlugin, PluginMarket } from "@/services";

const service = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  installPlugin: vi.fn(),
  setPluginEnabled: vi.fn(),
  removePlugin: vi.fn(),
  installFromMarket: vi.fn(),
  installBatchFromMarket: vi.fn(),
  market: vi.fn(),
  marketReadme: vi.fn(),
  installedReadme: vi.fn(),
  registry: vi.fn(),
  setRegistry: vi.fn(),
}));
vi.mock("@/services", () => ({ pluginManagerService: service }));


function plugin(name: string, enabled: boolean): ManagedPlugin {
  return { name, title: null, version: "1.0.0", description: null, dataLabel: null, enabled, problem: null, contractIssue: null, capabilities: null };
}

beforeEach(() => {
  service.listPlugins.mockReset().mockResolvedValue([]);
  service.installPlugin.mockReset().mockResolvedValue(undefined);
  service.setPluginEnabled.mockReset().mockResolvedValue(undefined);
  service.removePlugin.mockReset().mockResolvedValue({ leftBehind: false });
  service.installFromMarket.mockReset().mockResolvedValue(undefined);
  service.installBatchFromMarket.mockReset().mockResolvedValue({ succeeded: [], failed: [] });
  service.market.mockReset().mockResolvedValue({ categories: [], plugins: [] });
  service.marketReadme.mockReset().mockResolvedValue("# 市场");
  service.installedReadme.mockReset().mockResolvedValue("# 本机");
  service.registry.mockReset().mockResolvedValue("npmmirror");
  service.setRegistry.mockReset().mockImplementation(async (registry: string) => registry);
});

/** 市场上的一个插件：1.1.0 可装，1.2.0 需更新应用。 */
function listing(overrides: Partial<MarketPlugin> = {}): MarketPlugin {
  const localized = (text: string) => ({ "zh-CN": text, "en-US": text });
  const version = (value: string, compatible: boolean) => ({
    version: value, integrity: `sha512-${value}`, contract: "^2.0.0", clientExternal: [], host: true, client: false,
    publishedAt: null, releaseNotes: null, withdrawn: false, hasReadme: true, compatible,
  });
  return {
    package: "@acme/hello", name: localized("Hello"), summary: localized("Hi"), icon: null,
    category: null, tags: [], featured: null, internalOnly: false, author: null, homepage: null, repository: null,
    versions: [version("1.2.0", false), version("1.1.0", true)], status: "notInstalled",
    installedVersion: null, targetVersion: "1.1.0", installedWithdrawn: false, ...overrides,
  };
}

// 宿主装卸后换插件进程、开关当场生效，store 不再编排停用与重启：升级就是再装一次
it("安装与升级都只交给宿主安装一次，之后刷新列表", async () => {
  const store = model();
  service.listPlugins.mockResolvedValue([plugin("@acme/hello", true)]);
  await store.install("@acme/hello@1.1.0");
  expect(service.installPlugin).toHaveBeenCalledExactlyOnceWith("@acme/hello@1.1.0");
  expect(service.setPluginEnabled).not.toHaveBeenCalled();
  expect(store.store.getState().plugins.map((item) => item.name)).toEqual(["@acme/hello"]);
});

it("安装失败保留原因供页面提示，操作随之结束", async () => {
  service.installPlugin.mockRejectedValue(new Error("not allowed"));
  const store = model();
  expect(await store.install("@acme/hello@1.2.0")).toBe(false);
  expect((store.store.getState().error as Error).message).toBe("not allowed");
  expect(store.store.getState().operation).toBeNull();
});

// 操作失败只供调用方提示，不能让「功能与插件」页与「插件」Tab 以为没读到列表
it("启停失败不算读列表失败；读列表失败另记，读到后清掉", async () => {
  service.listPlugins.mockResolvedValue([plugin("@acme/hello", true)]);
  service.setPluginEnabled.mockRejectedValue(new Error("busy"));
  const store = model();
  expect(await store.setEnabled("@acme/hello", false)).toBe(false);
  expect((store.store.getState().error as Error).message).toBe("busy");
  expect(store.store.getState().listError).toBeNull();
  service.listPlugins.mockRejectedValueOnce(new Error("offline"));
  await store.refresh();
  expect((store.store.getState().listError as Error).message).toBe("offline");
  await store.refresh();
  expect(store.store.getState().listError).toBeNull();
});

it("同一时刻只做一件事，操作结束后刷新列表", async () => {
  let finish!: (result: { leftBehind: boolean }) => void;
  service.removePlugin.mockReturnValue(new Promise<{ leftBehind: boolean }>((resolve) => { finish = resolve; }));
  const store = model();
  const removing = store.remove("@acme/hello");
  expect(store.store.getState().operation).toBe("remove:@acme/hello");
  expect(await store.setEnabled("@acme/other", true)).toBe(false);
  expect(service.setPluginEnabled).not.toHaveBeenCalled();

  service.listPlugins.mockResolvedValue([plugin("@acme/other", true)]);
  finish({ leftBehind: true });
  // 卸载时选的「连数据一起删」交给宿主，没能删掉的目录带回给页面提示
  expect(await removing).toEqual({ leftBehind: true });
  expect(service.removePlugin).toHaveBeenCalledWith("@acme/hello", { removeData: false });
  expect(store.store.getState().operation).toBeNull();
  expect(store.store.getState().plugins.map((item) => item.name)).toEqual(["@acme/other"]);
});

it("市场安装装宿主挑出的版本与哈希，装完连同市场一起重读", async () => {
  const store = model();
  const market: PluginMarket = { categories: [], plugins: [listing()] };
  service.market.mockResolvedValue(market);
  await store.loadMarket();
  expect(service.market).toHaveBeenLastCalledWith(false);
  expect(store.store.getState().market).toBe(market);

  expect(await store.installFromMarket(listing())).toBe(true);
  expect(service.installFromMarket).toHaveBeenCalledExactlyOnceWith("@acme/hello", "1.1.0", "sha512-1.1.0");
  expect(service.market).toHaveBeenCalledTimes(2);
  // 没有能装的版本时不装
  expect(await store.installFromMarket(listing({ targetVersion: null }))).toBe(false);
  expect(service.installFromMarket).toHaveBeenCalledTimes(1);
});

it("全部更新只交装着的、有能装的更新的插件（含停用的），期间互斥并标出这一批，只给装上的记埋点", async () => {
  const port = capabilitiesFixture().management;
  Object.assign(port, service);
  const tracking = { trackFeatureToggle: vi.fn(), trackTsPluginInstall: vi.fn(), trackTsPluginToggle: vi.fn(), trackTsPluginUninstall: vi.fn() };
  const store = createPluginManagement(port, tracking);
  cleanup.push(store.dispose);
  service.listPlugins.mockResolvedValue(["@acme/hello", "@acme/off", "@acme/latest", "@acme/blocked"].map((name) => plugin(name, name !== "@acme/off")));
  const update = { status: "updateAvailable", installedVersion: "1.0.0" } as const;
  service.market.mockResolvedValue({ categories: [], plugins: [
    listing(update),
    listing({ ...update, package: "@acme/off" }),
    listing({ package: "@acme/latest", status: "installed", installedVersion: "1.1.0" }),
    // 要装的版本不能装在本版本上
    listing({ ...update, package: "@acme/blocked", targetVersion: "1.2.0" }),
    // 没装的不算
    listing({ package: "@acme/new" }),
  ] });
  await store.refresh();
  await store.loadMarket();
  const { plugins, market } = store.store.getState();
  expect(updatablePlugins(plugins, market).map((item) => item.package)).toEqual(["@acme/hello", "@acme/off"]);

  let finish!: (outcome: BatchInstallOutcome) => void;
  service.installBatchFromMarket.mockReturnValue(new Promise<BatchInstallOutcome>((resolve) => { finish = resolve; }));
  const updating = store.updateAllFromMarket();
  expect(store.store.getState().operation).toBe("updateAll");
  expect([...store.store.getState().updatingPackages]).toEqual(["@acme/hello", "@acme/off"]);
  expect(await store.installFromMarket(listing(update))).toBe(false);
  expect(await store.updateAllFromMarket()).toBeNull();
  expect(service.installFromMarket).not.toHaveBeenCalled();

  const outcome = { succeeded: ["@acme/hello"], failed: [{ name: "@acme/off", error: new PluginManagerError("integrityMismatch", "@acme/off@1.1.0") }] };
  finish(outcome);
  expect(await updating).toBe(outcome);
  expect(service.installBatchFromMarket).toHaveBeenCalledExactlyOnceWith([
    { name: "@acme/hello", version: "1.1.0", integrity: "sha512-1.1.0" },
    { name: "@acme/off", version: "1.1.0", integrity: "sha512-1.1.0" },
  ]);
  expect(tracking.trackTsPluginInstall.mock.calls).toEqual([["@acme/hello", "market"]]);
  // 结束后连同市场一起重读，再放开操作
  expect(service.market).toHaveBeenCalledTimes(2);
  expect(store.store.getState()).toMatchObject({ operation: null, error: null });
  expect(store.store.getState().updatingPackages.size).toBe(0);
});

it("全部更新没有要更新的不找宿主；宿主本身出错时记下原因、返回 null", async () => {
  const store = model();
  expect(await store.updateAllFromMarket()).toBeNull();
  service.listPlugins.mockResolvedValue([plugin("@acme/hello", true)]);
  service.market.mockResolvedValue({ categories: [], plugins: [listing({ status: "installed", installedVersion: "1.1.0" })] });
  await store.refresh();
  await store.loadMarket();
  expect(await store.updateAllFromMarket()).toBeNull();
  expect(service.installBatchFromMarket).not.toHaveBeenCalled();

  service.market.mockResolvedValue({ categories: [], plugins: [listing({ status: "updateAvailable", installedVersion: "1.0.0" })] });
  await store.loadMarket();
  service.installBatchFromMarket.mockRejectedValue(new Error("disconnected"));
  expect(await store.updateAllFromMarket()).toBeNull();
  expect((store.store.getState().error as Error).message).toBe("disconnected");
  expect(store.store.getState().operation).toBeNull();
  expect(store.store.getState().updatingPackages.size).toBe(0);
});

it("市场读失败保留上一次的目录；后发起的读取作废先发起的", async () => {
  const store = model();
  const first: PluginMarket = { categories: [], plugins: [listing()] };
  service.market.mockResolvedValueOnce(first);
  await store.loadMarket();
  service.market.mockRejectedValueOnce(new Error("offline"));
  await store.loadMarket(true);
  expect(service.market).toHaveBeenLastCalledWith(true);
  expect(store.store.getState().market).toBe(first);
  expect((store.store.getState().marketError as Error).message).toBe("offline");

  let slow!: (market: PluginMarket) => void;
  service.market.mockReturnValueOnce(new Promise((resolve) => { slow = resolve; }));
  const stale = store.loadMarket();
  const fresh: PluginMarket = { categories: [], plugins: [] };
  service.market.mockResolvedValueOnce(fresh);
  await store.loadMarket();
  slow(first);
  await stale;
  expect(store.store.getState().market).toBe(fresh);
  expect(store.store.getState().marketLoading).toBe(false);
});

it("下载源读到才显示，切换失败时保持原来的选择", async () => {
  const store = model();
  await store.loadRegistry();
  expect(store.store.getState().registry).toBe("npmmirror");
  await store.setRegistry("npmjs");
  expect(service.setRegistry).toHaveBeenCalledWith("npmjs");
  expect(store.store.getState().registry).toBe("npmjs");
  service.setRegistry.mockRejectedValueOnce(new Error("disk full"));
  await expect(store.setRegistry("npmmirror")).rejects.toThrow("disk full");
  expect(store.store.getState().registry).toBe("npmjs");
  service.registry.mockRejectedValueOnce(new Error("offline"));
  await store.loadRegistry();
  expect(store.store.getState().registry).toBeNull();
});

it("README 跟着要显示的版本：装着的看装着的版本，没装的看要装的版本，没有能装的看最新的", () => {
  const market = listing();
  expect(readmeVersion(market, null)).toBe("1.1.0");
  expect(readmeVersion(market, "1.2.0")).toBe("1.2.0");
  expect(readmeVersion(listing({ targetVersion: null }), null)).toBe("1.2.0");
  // 装着的版本不在市场上，或者这个版本没有 README：不取市场的
  expect(readmeVersion(market, "0.9.0")).toBeNull();
  const bare = listing({ versions: market.versions.map((version) => ({ ...version, hasReadme: false })) });
  expect(readmeVersion(bare, null)).toBeNull();
  expect(readmeVersion(undefined, "1.0.0")).toBeNull();
});

it("README 优先取市场的；装着的插件市场上没有或取不到时读本机包里的，都没有时为空", async () => {
  const store = model();
  service.market.mockResolvedValue({ categories: [], plugins: [listing()] } satisfies PluginMarket);
  await store.loadMarket();
  await expect(store.readme("@acme/hello")).resolves.toBe("# 市场");
  expect(service.marketReadme).toHaveBeenLastCalledWith("@acme/hello", "1.1.0");
  expect(service.installedReadme).not.toHaveBeenCalled();

  // 没装：取不到市场的就是出错，界面给出重试
  service.marketReadme.mockRejectedValueOnce(new Error("offline"));
  await expect(store.readme("@acme/hello")).rejects.toThrow("offline");

  // 装着：取不到市场的读本机的；未上架的直接读本机的
  service.listPlugins.mockResolvedValue([{ ...plugin("@acme/hello", true), version: "1.1.0" }, plugin("@acme/local", true)]);
  await store.refresh();
  service.marketReadme.mockRejectedValueOnce(new Error("offline"));
  await expect(store.readme("@acme/hello")).resolves.toBe("# 本机");
  service.marketReadme.mockClear();
  await expect(store.readme("@acme/local")).resolves.toBe("# 本机");
  expect(service.marketReadme).not.toHaveBeenCalled();
  expect(service.installedReadme).toHaveBeenLastCalledWith("@acme/local");
  await expect(store.readme("@acme/other")).resolves.toBeNull();
});

it("功能开关与 TS 插件的安装、启停、卸载在宿主确认后各报一次埋点，失败不报", async () => {
  const port = capabilitiesFixture().management;
  Object.assign(port, service);
  const tracking = { trackFeatureToggle: vi.fn(), trackTsPluginInstall: vi.fn(), trackTsPluginToggle: vi.fn(), trackTsPluginUninstall: vi.fn() };
  const store = createPluginManagement(port, tracking);
  cleanup.push(store.dispose);

  await store.install("@acme/hello@1.1.0");
  expect(await store.installFromMarket(listing())).toBe(true);
  expect(tracking.trackTsPluginInstall.mock.calls).toEqual([["@acme/hello", "spec"], ["@acme/hello", "market"]]);
  service.setPluginEnabled.mockRejectedValueOnce(new Error("offline"));
  expect(await store.setEnabled("@acme/hello", false)).toBe(false);
  expect(tracking.trackTsPluginToggle).not.toHaveBeenCalled();
  expect(await store.setEnabled("@acme/hello", false)).toBe(true);
  expect(tracking.trackTsPluginToggle).toHaveBeenCalledExactlyOnceWith("@acme/hello", false);
  await store.remove("@acme/hello", true);
  expect(tracking.trackTsPluginUninstall).toHaveBeenCalledExactlyOnceWith("@acme/hello", true);

  const feature = { name: "@ftai/plugin-feedback", title: { en: "Feedback" }, description: null, enabled: true };
  vi.mocked(port.setFeaturePluginEnabled).mockRejectedValueOnce(new Error("offline"));
  await expect(store.toggleFeature(feature, false)).rejects.toThrow("offline");
  expect(tracking.trackFeatureToggle).not.toHaveBeenCalled();
  await store.toggleFeature(feature, false);
  expect(tracking.trackFeatureToggle).toHaveBeenCalledExactlyOnceWith("@ftai/plugin-feedback", false);
});
