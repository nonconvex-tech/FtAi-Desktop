import { expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import {
  createDataSourcesSettings,
  type DataSourcesSettingsServices,
  type DataSourcesSettingsTracking,
} from "@/stores/react/data-sources-settings";
import type { ReactComposer } from "@/stores/react/composer";
import type { ReactPersonalSettings } from "@/stores/react/personal-settings";
import type { AccountSnapshot } from "@/services/auth.service";
import type {
  DataSourceMarketEntry,
  DataSourceSummary,
} from "@/services/data-sources.service";
import { deferred } from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
const source = (patch: Partial<DataSourceSummary> = {}): DataSourceSummary => ({
  id: "data",
  version: "1",
  protocolVersion: 1,
  supported: true,
  locales: {},
  auth: { type: "none" },
  visibility: "public",
  categories: [],
  topLevelItemCount: 0,
  totalItemCount: 0,
  ...patch,
});
const entry = (
  patch: Partial<DataSourceMarketEntry> = {},
  ssoOrigin?: string,
): DataSourceMarketEntry => ({
  id: "data",
  package: "@ftai-data-sources/data",
  versions: [
    {
      version: "2",
      integrity: "sha512-x",
      protocolVersion: 1,
      visibility: "public",
      locales: {},
      withdrawn: false,
      compatible: true,
      ...(ssoOrigin ? { ssoOrigin } : {}),
    },
  ],
  status: "notInstalled",
  installedVersion: null,
  targetVersion: "2",
  installedWithdrawn: false,
  ...patch,
});
function fixture() {
  let account: AccountSnapshot = {
    user: { id: "a", name: "a", email: "a@test" },
    internal: true,
    signIn: null,
    modelsFailure: null,
  };
  const catalog = createStore(() => ({ sources: [source()], enablement: {} })),
    refresh = vi.fn(async () => {}),
    composer = { store: catalog, refresh } as unknown as ReactComposer,
    changed = new Set<() => void>();
  const services: DataSourcesSettingsServices = {
    data: {
      getDataSourceMarket: vi.fn(async () => ({ sources: [entry()] })),
      installDataSource: vi.fn(async () => source()),
      uninstallDataSource: vi.fn(async () => {}),
      setDataSourceEnabled: vi.fn(async () => ({})),
      setDataSourceCategoryEnabled: vi.fn(async () => ({})),
      onDataSourcesChanged: vi.fn((handler: () => void) => {
        changed.add(handler);
        return () => changed.delete(handler);
      }),
    },
    credentials: {
      status: vi.fn(async () => ({
        sourceId: "data",
        configuredFields: ["token"],
      })),
      set: vi.fn(async () => ({
        sourceId: "data",
        configuredFields: ["token"],
      })),
      clear: vi.fn(async () => ({ sourceId: "data", configuredFields: [] })),
    },
  };
  const personal = {
    services: { sso: { origins: vi.fn(async () => []) } },
    fetchOrigins: vi.fn(async () => []),
    setOrigins: vi.fn(async () => true),
    store: createStore(() => ({ origins: [] })),
  } as unknown as ReactPersonalSettings;
  const tracking = {
    trackDataSourceInstall: vi.fn(),
    trackDataSourceUninstall: vi.fn(),
    trackDataSourceToggle: vi.fn(),
  } satisfies DataSourcesSettingsTracking;
  const model = createDataSourcesSettings(
    services,
    composer,
    personal,
    () => account,
    tracking,
  );
  return {
    model,
    services,
    personal,
    catalog,
    refresh,
    tracking,
    /** 宿主推一次「本机的源有变化」。 */
    notify() {
      for (const handler of changed) handler();
    },
    replace() {
      account = {
        ...account,
        user: { id: "b", name: "b", email: "b@test" },
        internal: false,
      };
      model.accountChanged();
    },
  };
}
it("启停先翻转再按点击顺序提交，失败只退回这一次；队列排空后才重读目录", async () => {
  const f = fixture(),
    pending = deferred<Record<string, never>>();
  vi.mocked(f.services.data.setDataSourceEnabled).mockReturnValueOnce(
    pending.promise,
  );
  const first = f.model.enabled("data", false),
    second = f.model.enabled("other", false);
  expect(f.model.enablementOf("data").enabled).toBe(false);
  expect(f.model.enablementOf("other").enabled).toBe(false);
  await vi.waitFor(() =>
    expect(f.services.data.setDataSourceEnabled).toHaveBeenCalledOnce(),
  );
  pending.reject(new Error("disk"));
  expect(await first).toBe(false);
  expect(f.model.enablementOf("data").enabled).toBe(true);
  expect(f.model.store.getState().error).toBe("disk");
  expect(await second).toBe(true);
  expect(f.services.data.setDataSourceEnabled).toHaveBeenLastCalledWith(
    "other",
    false,
  );
  await vi.waitFor(() =>
    expect(f.model.store.getState().enablement).toEqual({}),
  );
  expect(f.refresh).toHaveBeenCalledOnce();
  f.model.dispose();
});
it("分类开关在源的当前值上翻转，宿主目录读回前以本地值为准", async () => {
  const f = fixture();
  f.catalog.setState({
    enablement: { data: { enabled: true, disabledCategoryIds: ["a"] } },
  });
  const write = f.model.enabled("data", false, "b");
  expect(f.model.enablementOf("data").disabledCategoryIds).toEqual(["a", "b"]);
  expect(await write).toBe(true);
  expect(f.services.data.setDataSourceCategoryEnabled).toHaveBeenCalledWith(
    "data",
    "b",
    false,
  );
  f.model.dispose();
});
it("凭据只在详情要求时读取，换人后迟到结果和旧写入不泄露字段状态", async () => {
  const f = fixture(),
    status = deferred<{ sourceId: string; configuredFields: string[] }>();
  expect(f.services.credentials.status).not.toHaveBeenCalled();
  vi.mocked(f.services.credentials.status).mockReturnValueOnce(status.promise);
  const reading = f.model.credentialStatus("data");
  f.replace();
  status.resolve({ sourceId: "data", configuredFields: ["secret"] });
  await reading;
  expect(f.model.store.getState().configured).toEqual({});
  f.model.dispose();
});
it("安装只授权用户确认且manifest一致的origin；没有能装的版本时不安装", async () => {
  const f = fixture();
  f.catalog.setState({
    sources: [
      source({ auth: { type: "enterpriseSso", origin: "https://actual.test" } }),
    ],
  });
  expect(
    await f.model.install(entry({}, "https://index.test"), [
      "https://index.test",
    ]),
  ).toBe(true);
  expect(f.services.data.installDataSource).toHaveBeenLastCalledWith("data");
  expect(f.personal.setOrigins).not.toHaveBeenCalled();
  await f.model.install(entry(), ["https://actual.test"]);
  expect(f.personal.setOrigins).toHaveBeenCalledWith(["https://actual.test"]);
  expect(
    await f.model.install(entry({ status: "incompatible", targetVersion: null })),
  ).toBe(false);
  expect(f.services.data.installDataSource).toHaveBeenCalledTimes(2);
  f.model.dispose();
});
it("更新提示取宿主算好的状态", async () => {
  const f = fixture();
  vi.mocked(f.services.data.getDataSourceMarket).mockResolvedValue({
    sources: [
      entry({ status: "updateAvailable", installedVersion: "1" }),
      entry({ id: "other", status: "installed", installedVersion: "2" }),
    ],
  });
  await f.model.loadMarket();
  expect(f.model.updateFor("data")?.targetVersion).toBe("2");
  expect(f.model.updateFor("other")).toBeUndefined();
  f.model.dispose();
});
it("宿主后台装卸或更新后：读过市场才重读每个源的状态，换人与销毁后不再跟着读", async () => {
  const f = fixture();
  f.model.connect();
  f.notify();
  expect(f.services.data.getDataSourceMarket).not.toHaveBeenCalled();
  await f.model.loadMarket();
  vi.mocked(f.services.data.getDataSourceMarket).mockResolvedValue({
    sources: [entry({ status: "installed", installedVersion: "2" })],
  });
  f.notify();
  await vi.waitFor(() =>
    expect(f.model.store.getState().market.entries[0]?.status).toBe("installed"),
  );
  expect(f.services.data.getDataSourceMarket).toHaveBeenLastCalledWith(false);
  expect(f.services.data.installDataSource).not.toHaveBeenCalled();
  f.replace();
  f.notify();
  expect(f.services.data.getDataSourceMarket).toHaveBeenCalledTimes(2);
  await f.model.loadMarket();
  f.model.dispose();
  f.notify();
  expect(f.services.data.getDataSourceMarket).toHaveBeenCalledTimes(3);
});
it("刷新市场与读取失败都保留已有条目，换人后迟到的目录丢弃", async () => {
  const f = fixture();
  await f.model.loadMarket();
  const pending = deferred<{ sources: DataSourceMarketEntry[] }>();
  vi.mocked(f.services.data.getDataSourceMarket).mockReturnValueOnce(
    pending.promise,
  );
  const reading = f.model.loadMarket(true);
  expect(f.services.data.getDataSourceMarket).toHaveBeenLastCalledWith(true);
  expect(f.model.store.getState().market).toMatchObject({
    entries: [entry()],
    loading: true,
  });
  pending.reject(new Error("offline"));
  await reading;
  expect(f.model.store.getState().market).toMatchObject({
    entries: [entry()],
    loading: false,
    failed: true,
  });
  const late = deferred<{ sources: DataSourceMarketEntry[] }>();
  vi.mocked(f.services.data.getDataSourceMarket).mockReturnValueOnce(
    late.promise,
  );
  const stale = f.model.loadMarket();
  f.replace();
  late.resolve({ sources: [entry({ id: "secret" })] });
  await stale;
  expect(f.model.store.getState().market.entries).toEqual([]);
  f.model.dispose();
});
it("一键授权失败抛给页面，不写入页面级错误", async () => {
  const f = fixture();
  vi.mocked(f.personal.setOrigins).mockRejectedValueOnce(new Error("disk"));
  await expect(f.model.authorizeOrigin("https://actual.test")).rejects.toThrow(
    "disk",
  );
  expect(f.model.store.getState()).toMatchObject({
    error: "",
    busy: new Set(),
  });
  f.model.dispose();
});

it("安装、更新、卸载与启停在宿主确认成功后报埋点，失败不上报", async () => {
  const f = fixture();
  expect(await f.model.install(entry({ id: "ftshare", status: "notInstalled" }))).toBe(true);
  expect(
    await f.model.install(
      entry({ id: "ftshare", status: "updateAvailable", installedVersion: "1" }),
    ),
  ).toBe(true);
  vi.mocked(f.services.data.installDataSource).mockRejectedValueOnce(new Error("net"));
  expect(await f.model.install(entry({ id: "broken" }))).toBe(false);

  expect(await f.model.uninstall("ftshare")).toBe(true);
  vi.mocked(f.services.data.uninstallDataSource).mockRejectedValueOnce(new Error("busy"));
  expect(await f.model.uninstall("broken")).toBe(false);

  expect(await f.model.enabled("data", false)).toBe(true);
  expect(await f.model.enabled("data", true, "stock")).toBe(true);
  vi.mocked(f.services.data.setDataSourceEnabled).mockRejectedValueOnce(new Error("io"));
  expect(await f.model.enabled("data", true)).toBe(false);

  expect(f.tracking.trackDataSourceInstall.mock.calls).toEqual([
    ["ftshare", "install"],
    ["ftshare", "update"],
  ]);
  expect(f.tracking.trackDataSourceUninstall.mock.calls).toEqual([["ftshare"]]);
  expect(f.tracking.trackDataSourceToggle.mock.calls).toEqual([
    ["data", false, undefined],
    ["data", true, "stock"],
  ]);
  f.model.dispose();
});
