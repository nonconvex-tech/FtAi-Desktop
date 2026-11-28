import { beforeEach, describe, expect, it, vi } from "vitest";
import { pluginPackageName } from "@/lib/plugin-spec";
import { PluginManagerError } from "@/services/plugin-manager.service";
import { pluginManagerError, pluginManagerServiceRust, toFeaturePlugin, toManagedPlugin, type TsPluginItem } from "@/services/rust/plugin-manager.rust";
import { RustHostError, rustRequest } from "@/services/rust/rust-client";

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...await original<typeof import("@/services/rust/rust-client")>(), rustRequest: vi.fn(),
}));
beforeEach(() => vi.mocked(rustRequest).mockReset());

function item(overrides: Partial<TsPluginItem>): TsPluginItem {
  return { name: "@acme/hello", version: "1.0.0", firstParty: false, enabled: true, failure: null, ...overrides };
}

describe("插件安装规格", () => {
  it("只接受包名或「包名@版本」", () => {
    expect(pluginPackageName("@acme/hello")).toBe("@acme/hello");
    expect(pluginPackageName(" @acme/hello@1.2.0 ")).toBe("@acme/hello");
    expect(pluginPackageName("hello@^1")).toBe("hello");
    expect(pluginPackageName("git+https://example.com/x.git")).toBeUndefined();
    expect(pluginPackageName("./local/dir")).toBeUndefined();
    expect(pluginPackageName("@acme/hello@1@2")).toBeUndefined();
    expect(pluginPackageName("")).toBeUndefined();
  });
});

describe("插件列表", () => {
  it("只列第三方插件，名称与说明取包里的显示信息", () => {
    expect(toManagedPlugin(item({ firstParty: true }))).toBeNull();
    expect(toManagedPlugin(item({ description: { en: "Hi" } }))).toEqual({
      name: "@acme/hello", title: null, version: "1.0.0", description: { en: "Hi" }, dataLabel: null, enabled: true, problem: null, contractIssue: null, capabilities: null,
    });
    expect(toManagedPlugin(item({ dataLabel: { en: "your designs" } }))?.dataLabel).toEqual({ en: "your designs" });
    expect(toManagedPlugin(item({ title: { en: "Hello", "zh-cn": "你好" } }))?.title).toEqual({ en: "Hello", "zh-cn": "你好" });
  });

  it("契约核对不过的标出原因，其余加载失败给出错误码", () => {
    const failure = (code: string) => ({ code, message: "x" });
    expect(toManagedPlugin(item({ failure: failure("plugin_unsupported") }))).toMatchObject({ contractIssue: "unsupported", capabilities: null, problem: null });
    expect(toManagedPlugin(item({ failure: failure("plugin_incompatible") }))).toMatchObject({ contractIssue: "incompatible", capabilities: null, problem: null });
    expect(toManagedPlugin(item({ failure: failure("reserved_plugin_name") }))).toMatchObject({ contractIssue: "reservedName", capabilities: null, problem: null });
    expect(toManagedPlugin(item({ failure: failure("service_unavailable") }))).toMatchObject({ contractIssue: null, capabilities: null, problem: "service_unavailable" });
  });

  it("缺服务时带服务名；其余加载失败附诊断的第一行，最多 200 字；契约问题不带诊断", () => {
    const missing = toManagedPlugin(item({ failure: { code: "service_unavailable", message: "plugin x depends on ctx.webServer", service: "webServer" } }));
    expect(missing).toMatchObject({ problem: "service_unavailable", missingService: "webServer" });
    expect(missing?.problemDetail).toBeUndefined();
    const failed = toManagedPlugin(item({ failure: { code: "load_failed", message: "\n  Cannot find package '@deepseek-ai/schemastery'  \n    at load (runner.js:1)" } }));
    expect(failed).toMatchObject({ problem: "load_failed", problemDetail: "Cannot find package '@deepseek-ai/schemastery'" });
    const long = toManagedPlugin(item({ failure: { code: "load_failed", message: "x".repeat(300) } }));
    expect(long?.problemDetail).toBe(`${"x".repeat(199)}…`);
    expect(toManagedPlugin(item({ failure: { code: "plugin_unsupported", message: "diagnostic" } }))?.problemDetail).toBeUndefined();
  });

  it("客户端行不可用保留结构化原因和停用状态，不解析诊断文本", () => {
    expect(toManagedPlugin(item({ enabled: false, failure: {
      code: "plugin_client_unavailable", message: "diagnostic must not be parsed", rows: ["@ftai/client-vue"],
    } }))).toMatchObject({ enabled: false, contractIssue: "clientUnavailable", capabilities: null, problem: null, rows: ["@ftai/client-vue"] });
    expect(toManagedPlugin(item({ failure: { code: "plugin_client_unavailable", message: "x" } }))?.rows).toEqual([]);
  });
});

describe("「功能与插件」页的一方功能插件", () => {
  it("只列一方插件里带显示信息的，开关按包名", () => {
    const watchlist = item({ name: "@ftai/plugin-watchlist", firstParty: true, version: null, title: { en: "Watchlist", "zh-cn": "自选" }, description: { en: "Quotes" } });
    expect(toFeaturePlugin(watchlist)).toEqual({
      name: "@ftai/plugin-watchlist", title: { en: "Watchlist", "zh-cn": "自选" }, description: { en: "Quotes" }, enableNotice: null, enabled: true,
    });
    // 包里的开启说明原样带过来，「功能与插件」页打开它之前弹出
    const notice = { en: ["Reads local messages."] };
    expect(toFeaturePlugin(item({ firstParty: true, title: { en: "X" }, enableNotice: notice }))?.enableNotice).toEqual(notice);
    expect(toFeaturePlugin(item({ name: "@ftai/client-app", firstParty: true }))).toBeNull();
    expect(toFeaturePlugin(item({ title: { en: "Third" } }))).toBeNull();
    expect(toFeaturePlugin(item({ firstParty: true, title: { en: "X" } }))?.description).toBeNull();
  });
});

describe("操作失败的说明", () => {
  it("门禁拒绝按错误码识别，带出被拒的包", () => {
    const rejected = pluginManagerError(new RustHostError("package_not_allowed", "rejected", { packages: ["evil", "worse"] }));
    expect(rejected).toBeInstanceOf(PluginManagerError);
    expect([rejected.code, rejected.detail]).toEqual(["notAllowed", "evil, worse"]);
    expect(pluginManagerError(new RustHostError("plugin_unsupported", "x", { packages: ["left-pad"] })).code).toBe("unsupportedPlugin");
    expect(pluginManagerError(new RustHostError("plugin_incompatible", "x", { packages: ["@acme/old"] })).detail).toBe("@acme/old");
    const reserved = pluginManagerError(new RustHostError("reserved_plugin_name", "x", { packages: ["@ftai/plugin-feedback"] }));
    expect([reserved.code, reserved.detail]).toEqual(["reservedName", "@ftai/plugin-feedback"]);
  });

  it("已装插件查不到时指明是哪个插件，不带 pnpm 的原文", () => {
    const failed = pluginManagerError(new RustHostError("installed_plugin_unavailable", "installed_plugin_unavailable: gone, also-gone", { packages: ["gone", "also-gone"] }));
    expect([failed.code, failed.detail]).toEqual(["installedUnavailable", "gone, also-gone"]);
  });

  it("其余失败给宿主的错误码与说明", () => {
    const failed = pluginManagerError(new RustHostError("install_failed", "pnpm add failed"));
    expect([failed.code, failed.detail]).toEqual(["operationFailed", "install_failed: pnpm add failed"]);
    expect(pluginManagerError(new Error("boom")).detail).toBe("boom");
  });

  it("安装拒绝直接取包名和缺失行，不从 message 提取参数", () => {
    const failed = pluginManagerError(new RustHostError("plugin_client_unavailable", "diagnostic must not be parsed", {
      packages: ["@acme/vue@1.0.0", "other@2.0.0"], rows: ["@ftai/client-vue", "unavailable"],
    }));
    expect(failed.code).toBe("clientUnavailable");
    expect(failed.detail).toBe("@acme/vue@1.0.0, other@2.0.0");
    expect(failed.rows).toEqual(["@ftai/client-vue", "unavailable"]);
  });

  it("重新启用被拒整包时从最新列表取原因，只写一次，不影响卸载", async () => {
    vi.mocked(rustRequest).mockRejectedValueOnce(new RustHostError("unknown_plugin", "not in running graph"))
      .mockResolvedValueOnce([item({ enabled: false, failure: { code: "plugin_client_unavailable", message: "x", rows: ["@ftai/client-vue"] } })]);
    await expect(pluginManagerServiceRust.setPluginEnabled("@acme/hello", true)).rejects.toMatchObject({
      code: "clientUnavailable", detail: "@acme/hello@1.0.0", rows: ["@ftai/client-vue"],
    });
    expect(vi.mocked(rustRequest).mock.calls).toEqual([
      ["tsPlugins.setEnabled", { name: "@acme/hello", enabled: true }], ["tsPlugins.list"],
    ]);
    vi.mocked(rustRequest).mockResolvedValueOnce({ plugins: [], leftBehind: false });
    await expect(pluginManagerServiceRust.removePlugin("@acme/hello")).resolves.toEqual({ leftBehind: false });
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.uninstall", { name: "@acme/hello", removeData: false });
  });

  it("卸载可以连数据一起删，并带回没能删掉的目录；留下的数据另行删除", async () => {
    vi.mocked(rustRequest).mockResolvedValueOnce({ plugins: [], leftBehind: true });
    await expect(pluginManagerServiceRust.removePlugin("@acme/od", { removeData: true })).resolves.toEqual({ leftBehind: true });
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.uninstall", { name: "@acme/od", removeData: true });
    vi.mocked(rustRequest).mockResolvedValueOnce([]);
    await pluginManagerServiceRust.pluginStorage("@acme/od");
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.storage", { name: "@acme/od" });
    vi.mocked(rustRequest).mockResolvedValueOnce([]);
    await pluginManagerServiceRust.pluginStorage();
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.storage", {});
    vi.mocked(rustRequest).mockRejectedValueOnce(new RustHostError("plugin_files_in_use", "in use", { packages: ["@acme/od"] }));
    await expect(pluginManagerServiceRust.removePluginData("@acme/od")).rejects.toMatchObject({ code: "filesInUse", detail: "@acme/od" });
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.removeData", { name: "@acme/od" });
  });

  it.each(["missing", "healthy", "offline"])("unknown_plugin 的其他原因不被误报为客户端不兼容：%s", async (reason) => {
    vi.mocked(rustRequest).mockRejectedValueOnce(new RustHostError("unknown_plugin", "original failure"));
    if (reason === "offline") vi.mocked(rustRequest).mockRejectedValueOnce(new Error("list offline"));
    else vi.mocked(rustRequest).mockResolvedValueOnce(reason === "healthy" ? [item({})] : []);
    await expect(pluginManagerServiceRust.setPluginEnabled("@acme/hello", true)).rejects.toMatchObject({
      code: "operationFailed", detail: "unknown_plugin: original failure",
    });
    expect(rustRequest).toHaveBeenCalledTimes(2);
  });
});

describe("插件市场与下载源", () => {
  it("市场安装带精确版本与完整性哈希，目录与下载源直接走宿主", async () => {
    vi.mocked(rustRequest).mockResolvedValue(null);
    await pluginManagerServiceRust.installFromMarket("@acme/hello", "1.2.0", "sha512-abc");
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.install", { spec: "@acme/hello@1.2.0", integrity: "sha512-abc" });
    const market = { categories: [], plugins: [] };
    vi.mocked(rustRequest).mockResolvedValueOnce(market);
    await expect(pluginManagerServiceRust.market()).resolves.toBe(market);
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.market", { refresh: false });
    vi.mocked(rustRequest).mockResolvedValueOnce(market);
    await pluginManagerServiceRust.market(true);
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.market", { refresh: true });
    vi.mocked(rustRequest).mockResolvedValueOnce("npmmirror");
    await expect(pluginManagerServiceRust.registry()).resolves.toBe("npmmirror");
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.registry", null);
    vi.mocked(rustRequest).mockResolvedValueOnce("npmjs");
    await expect(pluginManagerServiceRust.setRegistry("npmjs")).resolves.toBe("npmjs");
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.setRegistry", { registry: "npmjs" });
  });

  it("全部更新整批交给宿主，每项的失败按单个安装的错误码翻译", async () => {
    const items = [
      { name: "@acme/hello", version: "1.2.0", integrity: "sha512-hello" },
      { name: "@acme/vue", version: "2.0.0", integrity: "sha512-vue" },
      { name: "@acme/gone", version: "1.0.0", integrity: "sha512-gone" },
    ];
    vi.mocked(rustRequest).mockResolvedValueOnce({
      succeeded: ["@acme/hello"],
      failed: [
        { name: "@acme/vue", code: "plugin_client_unavailable", message: "x", packages: ["@acme/vue@2.0.0"], rows: ["@ftai/client-vue"] },
        { name: "@acme/gone", code: "install_failed", message: "pnpm add failed", packages: [], rows: [] },
      ],
    });
    const outcome = await pluginManagerServiceRust.installBatchFromMarket(items);
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.installBatch", { items });
    expect(outcome.succeeded).toEqual(["@acme/hello"]);
    expect(outcome.failed.map(({ name, error }) => [name, error.code, error.detail, error.rows])).toEqual([
      ["@acme/vue", "clientUnavailable", "@acme/vue@2.0.0", ["@ftai/client-vue"]],
      ["@acme/gone", "operationFailed", "install_failed: pnpm add failed", []],
    ]);
    expect(outcome.failed.every(({ error }) => error instanceof PluginManagerError)).toBe(true);
    // 宿主本身出错时整个调用失败，同单个安装
    vi.mocked(rustRequest).mockRejectedValueOnce(new RustHostError("internal", "plugin process did not restart"));
    await expect(pluginManagerServiceRust.installBatchFromMarket(items)).rejects.toMatchObject({ code: "operationFailed" });
  });

  it("哈希对不上与连不上市场都有稳定的错误码", () => {
    const mismatch = pluginManagerError(new RustHostError("integrity_mismatch", "x", { packages: ["@acme/hello@1.2.0"] }));
    expect([mismatch.code, mismatch.detail]).toEqual(["integrityMismatch", "@acme/hello@1.2.0"]);
    expect(pluginManagerError(new RustHostError("market_unavailable", "offline")).code).toBe("marketUnavailable");
    expect(pluginManagerError(new RustHostError("readme_unavailable", "HTTP 404")).code).toBe("readmeUnavailable");
  });

  it("市场上的 README 按包名与版本取，本机的按包名取", async () => {
    vi.mocked(rustRequest).mockResolvedValueOnce("# Hello");
    await expect(pluginManagerServiceRust.marketReadme("@acme/hello", "1.2.0")).resolves.toBe("# Hello");
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.marketReadme", { package: "@acme/hello", version: "1.2.0" });
    vi.mocked(rustRequest).mockResolvedValueOnce(null);
    await expect(pluginManagerServiceRust.installedReadme("@acme/hello")).resolves.toBeNull();
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.installedReadme", { name: "@acme/hello" });
  });
});
