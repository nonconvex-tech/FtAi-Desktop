import { expect, it, vi } from "vitest";
import { formatStorageSize, storageRows } from "@/lib/storage-usage";
import { createStorageSettings } from "@/stores/react/storage-settings";
import type { StorageCategoryUsage } from "@/services/storage-usage.service";
import type { FeaturePlugin, PluginStorage } from "@/services/plugin-manager.service";
import { deferred } from "./helpers/react-application";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const usage: StorageCategoryUsage[] = [
  { kind: "core", id: "other", bytes: 40 },
  { kind: "core", id: "sessions", bytes: 300 },
  { kind: "core", id: "worktrees", bytes: 0 },
  { kind: "feature", plugin: "@ftai/plugin-remote-control", bytes: 900 },
  // 远程停用的功能拿不到名称
  { kind: "feature", plugin: "@ftai/plugin-feedback", bytes: 60 },
  { kind: "core", id: "logs", bytes: 500 },
];

it("各行从大到小、0 字节不列，取不到名称的功能计入「其他」并排在最后", () => {
  const { total, rows } = storageRows(usage, (plugin) => (plugin === "@ftai/plugin-remote-control" ? "远程控制" : undefined));
  expect(total).toBe(1800);
  expect(rows).toEqual([
    { kind: "feature", plugin: "@ftai/plugin-remote-control", title: "远程控制", bytes: 900 },
    { kind: "core", id: "logs", bytes: 500 },
    { kind: "core", id: "sessions", bytes: 300 },
    { kind: "core", id: "other", bytes: 100 },
  ]);
});

it("「其他」为 0 时不列", () => {
  expect(storageRows([{ kind: "core", id: "other", bytes: 0 }], () => undefined).rows).toEqual([]);
});

it("大小按系统进位，最小单位 kB，四舍五入到下一个单位时进位", () => {
  expect(formatStorageSize(0, "en-US", 1000)).toBe("0 kB");
  expect(formatStorageSize(20, "en-US", 1000)).toBe("0.1 kB");
  expect(formatStorageSize(1_500, "en-US", 1000)).toBe("1.5 kB");
  expect(formatStorageSize(167_000_000, "en-US", 1000)).toBe("167 MB");
  expect(formatStorageSize(999_960_000, "en-US", 1000)).toBe("1 GB");
  expect(formatStorageSize(2_400_000_000, "zh-CN", 1000)).toBe("2.4 GB");
  // 1024 进位：同样的字节数在 Windows 上小一些
  expect(formatStorageSize(2_400_000_000, "en-US", 1024)).toBe("2.2 GB");
  expect(formatStorageSize(1024 * 1024, "en-US", 1024)).toBe("1 MB");
  expect(formatStorageSize(5 * 1000 ** 5, "en-US", 1000)).toBe("5,000 TB");
});

const features: FeaturePlugin[] = [
  { name: "@ftai/plugin-remote-control", title: { en: "Remote Control" }, description: null, enabled: false },
];

it("刷新时保留上一次的结果，功能列表取不到不让整页失败，旧一次的结果晚到不覆盖", async () => {
  const first = deferred<StorageCategoryUsage[]>();
  const measure = vi.fn(() => first.promise);
  const settings = createStorageSettings({ measure, features: vi.fn(async () => features), plugins: vi.fn(async () => []), removePluginData: vi.fn(), market: vi.fn() });
  const pending = settings.refresh();
  expect(settings.store.getState()).toMatchObject({ loading: true, usage: null });
  first.resolve(usage);
  await pending;
  expect(settings.store.getState()).toMatchObject({ loading: false, failed: false, usage, features });

  const slow = deferred<StorageCategoryUsage[]>();
  measure.mockImplementationOnce(() => slow.promise);
  const stale = settings.refresh();
  expect(settings.store.getState()).toMatchObject({ loading: true, usage });
  const latest = [{ kind: "core", id: "logs", bytes: 1 }] as StorageCategoryUsage[];
  measure.mockImplementationOnce(async () => latest);
  await settings.refresh();
  slow.resolve(usage);
  await stale;
  expect(settings.store.getState()).toMatchObject({ loading: false, usage: latest });
  settings.dispose();
});

it("功能列表失败时照常给出用量；统计失败时标出失败", async () => {
  const settings = createStorageSettings({
    measure: vi.fn(async () => usage),
    features: vi.fn(async () => {
      throw new Error("unavailable");
    }),
    plugins: vi.fn(async () => {
      throw new Error("unavailable");
    }),
    removePluginData: vi.fn(),
    market: vi.fn(),
  });
  await settings.refresh();
  expect(settings.store.getState()).toMatchObject({ failed: false, usage, features: [], plugins: [] });

  const failing = createStorageSettings({
    measure: vi.fn(async () => {
      throw new Error("host gone");
    }),
    features: vi.fn(async () => features),
    plugins: vi.fn(async () => []),
    removePluginData: vi.fn(),
    market: vi.fn(),
  });
  await failing.refresh();
  expect(failing.store.getState()).toMatchObject({ loading: false, failed: true, usage: null });
  settings.dispose();
  failing.dispose();
});

const plugins: PluginStorage[] = [
  { name: "@ftai/plugin-watchlist", owner: "bundled", cacheBytes: 0, dataBytes: 900 },
  { name: "@acme/small", owner: "installed", cacheBytes: 0, dataBytes: 10 },
  { name: "@acme/empty", owner: "installed", cacheBytes: 0, dataBytes: 0 },
  { name: "@open-design/ftai-runtime", owner: "profile", cacheBytes: 0, dataBytes: 50 },
  { name: "@acme/gone", owner: "uninstalled", cacheBytes: 5, dataBytes: 300 },
  { name: "@acme/od", owner: "installed", cacheBytes: 600, dataBytes: 85 },
];

it("用户装的与已卸载留下的插件单列成行，从「插件」一类里扣掉，各行之和仍是总计", () => {
  const withPlugins: StorageCategoryUsage[] = [...usage, { kind: "core", id: "plugins", bytes: 1200 }];
  const featureTitle = (plugin: string) => (plugin === "@ftai/plugin-remote-control" ? "远程控制" : undefined);
  const { total, rows } = storageRows(withPlugins, featureTitle, plugins, (plugin) => plugin.name.replace("@acme/", ""));
  expect(total).toBe(3000);
  expect(rows.map((row) => (row.kind === "core" ? row.id : row.kind === "feature" ? row.plugin : `${row.title}:${row.uninstalled}`))).toEqual([
    "@ftai/plugin-remote-control", "od:false", "logs", "gone:true", "sessions", "plugins", "small:false", "other",
  ]);
  // 随应用分发的与只在 profile 里的留在「插件」里：1200 - 685 - 305 - 10
  expect(rows.find((row) => row.kind === "core" && row.id === "plugins")?.bytes).toBe(200);
  // 分开统计时「插件」一类算成负数按 0 计，不列
  expect(storageRows([{ kind: "core", id: "plugins", bytes: 100 }], () => undefined, plugins).rows.some((row) => row.kind === "core")).toBe(false);
});

it("删除留下的数据之后重新统计；同一时间只删一个", async () => {
  const removing = deferred<void>();
  const removePluginData = vi.fn(() => removing.promise);
  const listed = vi.fn(async () => plugins);
  const market = vi.fn(async () => ({ categories: [], plugins: [] }));
  const settings = createStorageSettings({ measure: vi.fn(async () => usage), features: vi.fn(async () => []), plugins: listed, removePluginData, market });
  await settings.refresh();
  // 有已卸载的插件时才读市场目录（取名称）
  expect(market).toHaveBeenCalledOnce();
  const first = settings.removePluginData("@acme/gone");
  expect(settings.store.getState().removing).toBe("@acme/gone");
  await settings.removePluginData("@acme/other");
  expect(removePluginData).toHaveBeenCalledExactlyOnceWith("@acme/gone");
  removing.resolve();
  await first;
  expect(settings.store.getState().removing).toBeNull();
  await vi.waitFor(() => expect(listed).toHaveBeenCalledTimes(2));
  settings.dispose();
});
