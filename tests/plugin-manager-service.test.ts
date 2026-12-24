import { beforeEach, describe, expect, it, vi } from "vitest";
import { isNewerVersion, pluginPackageName } from "@/lib/plugin-spec";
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

  it("semver 版本比较只在新版本严格更高时返回真", () => {
    expect(isNewerVersion("0.1.2", "0.1.1")).toBe(true);
    expect(isNewerVersion("0.1.10", "0.1.2")).toBe(true);
    expect(isNewerVersion("1.0.0", "1.0.0-beta.1")).toBe(true);
    expect(isNewerVersion("1.0.0-beta.2", "1.0.0-beta.1")).toBe(true);
    expect(isNewerVersion("0.1.1", "0.1.1")).toBe(false);
    expect(isNewerVersion("0.1.1", "0.1.2")).toBe(false);
    expect(isNewerVersion("1.0.0-beta.1", "1.0.0")).toBe(false);
    expect(isNewerVersion("latest", "0.1.1")).toBe(false);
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
      name: "@ftai/plugin-watchlist", title: { en: "Watchlist", "zh-cn": "自选" }, description: { en: "Quotes" }, enableNotice: null, disableNotice: null, enabled: true,
    });
    // 包里的开启说明原样带过来，「功能与插件」页打开它之前弹出
    const notice = { en: ["Reads local messages."] };
    expect(toFeaturePlugin(item({ firstParty: true, title: { en: "X" }, enableNotice: notice }))?.enableNotice).toEqual(notice);
    // 停用说明同样原样带过来：有它的功能停用前先确认
    const off = { en: "Its entry goes away." };
    expect(toFeaturePlugin(item({ firstParty: true, title: { en: "X" }, disableNotice: off }))?.disableNotice).toEqual(off);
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

  it("其余失败给宿主的错误码与截断首行，完整原文留在 rawDetail", () => {
    const failed = pluginManagerError(new RustHostError("install_failed", "pnpm add failed"));
    expect([failed.code, failed.detail]).toEqual(["operationFailed", "install_failed: pnpm add failed"]);
    expect(failed.rawDetail).toBe("install_failed: pnpm add failed");
    const multiline = pluginManagerError(new RustHostError("install_failed", "first line\nsecond line"));
    expect(multiline.detail).toBe("install_failed: first line");
    expect(multiline.rawDetail).toBe("install_failed: first line\nsecond line");
    expect(pluginManagerError(new Error("boom")).detail).toBe("boom");
  });

  it("pnpm 归类错误保留稳定错误码、包名与最新版本号", () => {
    const missingVer = pluginManagerError(
      new RustHostError("version_not_found", "no matching version", {
        packages: ["ftai-plugin-background@0.1.4"],
        latest: "0.1.2",
      }),
    );
    expect([missingVer.code, missingVer.detail, missingVer.latest]).toEqual([
      "versionNotFound",
      "ftai-plugin-background@0.1.4",
      "0.1.2",
    ]);
    expect(
      pluginManagerError(new RustHostError("package_not_found", "404", { packages: ["@acme/nope"] })),
    ).toMatchObject({ code: "packageNotFound", detail: "@acme/nope" });
    expect(
      pluginManagerError(new RustHostError("dependency_unavailable", "missing dep", { packages: ["sub-dep@^9"] })),
    ).toMatchObject({ code: "dependencyUnavailable", detail: "sub-dep@^9" });
    expect(
      pluginManagerError(new RustHostError("release_cooldown", "cooldown", { packages: ["helper@1.0.0"] })),
    ).toMatchObject({ code: "releaseCooldown", detail: "helper@1.0.0" });
    expect(pluginManagerError(new RustHostError("build_script_blocked", "ignored")).code).toBe("buildScriptBlocked");
    expect(pluginManagerError(new RustHostError("registry_unreachable", "timeout")).code).toBe("registryUnreachable");
    expect(
      pluginManagerError(new RustHostError("registry_auth_required", "403", { packages: ["@priv/pkg"] })),
    ).toMatchObject({ code: "registryAuthRequired", detail: "@priv/pkg" });
    expect(pluginManagerError(new RustHostError("tarball_corrupted", "sha")).code).toBe("tarballCorrupted");
    expect(pluginManagerError(new RustHostError("disk_full", "ENOSPC")).code).toBe("diskFull");
    expect(pluginManagerError(new RustHostError("install_files_in_use", "EBUSY")).code).toBe("installFilesInUse");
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
        { name: "@acme/gone", code: "version_not_found", message: "missing", packages: ["@acme/gone@1.0.0"], rows: [], latest: "0.9.0" },
      ],
    });
    const outcome = await pluginManagerServiceRust.installBatchFromMarket(items);
    expect(rustRequest).toHaveBeenLastCalledWith("tsPlugins.installBatch", { items });
    expect(outcome.succeeded).toEqual(["@acme/hello"]);
    expect(outcome.failed.map(({ name, error }) => [name, error.code, error.detail, error.rows, error.latest])).toEqual([
      ["@acme/vue", "clientUnavailable", "@acme/vue@2.0.0", ["@ftai/client-vue"], undefined],
      ["@acme/gone", "versionNotFound", "@acme/gone@1.0.0", [], "0.9.0"],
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
});
