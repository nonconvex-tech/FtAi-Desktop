// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { FeatureDefinition } from "@ftai/plugin-sdk/features";
import { createApplication, type ApplicationServices } from "@/stores/react/application";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createFeatureRegistry } from "@/stores/react/features";
import { createShell } from "@/stores/react/shell";
import {
  capabilitiesFixture,
  testPack,
  testSkill,
} from "./helpers/react-capabilities";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { ChatFeatures } from "@/components/react/chat/context";
import {
  CapabilityList,
  CapabilityCenter,
  CapabilityToolbar,
} from "@/components/react/capabilities/Center";
import { McpStatusPanel } from "@/components/react/chat/McpStatusPanel";
import { PluginManagement } from "@/components/react/settings/PluginManagement";
import { PluginRegistryGroup } from "@/components/react/settings/NetworkSettings";
import { SettingsPage } from "@/components/react/settings/SettingsPage";
import { McpEditor } from "@/components/react/capabilities/McpEditor";
import { SkillDetail } from "@/components/react/capabilities/Details";
import { AppShell } from "@/components/react/AppShell";
import { GrantRequestPrompt } from "@/components/react/capabilities/PluginCapabilities";
import { ApprovalCard } from "@/components/react/chat/ApprovalCard";
import { PluginManagerError, type MarketPlugin, type MarketVersion } from "@/services/plugin-manager.service";
import { InvalidTrustedHostError, type GrantRequest, type PluginTrust, type PluginTrustService } from "@/services/plugin-trust.service";
import type { FeatureAvailability } from "@/services/feature-availability.service";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const mockAccount = vi.hoisted(() => ({ internal: false }));
// SDK 的声明入口只在插件构建时改写到应用；这里只给用到的插件注册与来源卡片提供最小端口。
vi.mock("../packages/plugin-sdk/lib/app.js", () => ({
  createLogger: () => ({ warn: vi.fn() }),
  preferences: () => ({ get: vi.fn(async () => true), set: vi.fn(async () => {}) }),
  useMessages: () => ({ t: (key: string) => key, n: String, d: String }),
  useSidePanel: () => ({ openFeatureTab: vi.fn() }),
}));
vi.mock("../packages/plugin-sdk-internal/lib/app.js", () => ({
  useInternalFeatureMark: () => false,
  useAccount: () => ({ user: { id: "f55", activeCompanyId: "unit" }, internal: mockAccount.internal }),
  InternalUserMark: () => null,
  track: vi.fn(),
}));
const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function fixture(extra: Partial<ApplicationServices> = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const f = capabilitiesFixture(),
    app = createApplication({ ...f.services, ...extra });
  await app.ready;
  await app.foundation.preferences.setLocale("zh-CN");
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app),
    shell = createShell(app, features),
    el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  async function render(child: ReactNode) {
    await act(async () =>
      root.render(
        h(
          StrictMode,
          null,
          h(
            ApplicationProvider,
            { application: app },
            h(
              CoreMessagesProvider,
              { messages: app.foundation.messages },
              h(
                ShellProvider,
                { shell },
                h(
                  TooltipProvider,
                  null,
                  h(ChatFeatures, { host: features }, child),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
  clean.push(async () => {
    await act(async () => root.unmount());
    shell.dispose();
    features.dispose();
    registry.dispose();
    app.dispose();
  });
  return {
    ...f,
    app,
    cap: app.capabilities!,
    registry,
    features,
    shell,
    el,
    render,
  };
}
const click = async (element: Element) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
/** 打开 Radix 下拉菜单：jsdom 里没有指针事件的坐标，用键盘打开。 */
const openMenu = async (trigger: Element) =>
  act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
/** 选下拉菜单里的一项（键盘确认）。 */
const chooseMenuItem = async (label: string) => {
  const item = [...document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent?.includes(label))!;
  await act(async () => {
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
};
const fill = async (element: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("凭据访问：没允许的请求可以允许，允许过的可以撤销，没有条目时不出现，双语即时切换", async () => {
  let push: (snapshot: { grants: { plugin: string; reference: string }[]; requests: { plugin: string; reference: string }[] }) => void = () => {};
  const credentialAccess = {
    watch: vi.fn((onSnapshot: typeof push) => { push = onSnapshot; return () => {}; }),
    allow: vi.fn(async () => {}),
    revoke: vi.fn(async () => {}),
  };
  const f = await fixture({ credentialAccess });
  await f.render(h(PluginManagement));
  expect(f.el.textContent).not.toContain("凭据访问");
  await act(async () => push({
    grants: [{ plugin: "@test/b", reference: "GITHUB_TOKEN" }],
    requests: [{ plugin: "@test/a", reference: "PROVIDER_KEY" }],
  }));
  expect(f.el.textContent).toContain("凭据访问");
  expect(f.el.textContent).toContain("@test/a 请求读取");
  expect(f.el.textContent).toContain("@test/b 可以读取");
  await click(f.el.querySelector('button[aria-label="允许 @test/a 读取 PROVIDER_KEY"]')!);
  expect(credentialAccess.allow).toHaveBeenCalledExactlyOnceWith({ plugin: "@test/a", reference: "PROVIDER_KEY" });
  await click(f.el.querySelector('button[aria-label="撤销 @test/b 读取 GITHUB_TOKEN 的权限"]')!);
  expect(credentialAccess.revoke).toHaveBeenCalledExactlyOnceWith({ plugin: "@test/b", reference: "GITHUB_TOKEN" });
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Credential access");
  expect(f.el.textContent).toContain("@test/a asked to read it");
});

it("插件权限：列出按插件给的授权、可以撤销，可信 Host 经宿主保存，写法不对就地提示，双语即时切换", async () => {
  let current: PluginTrust = {
    grants: [{ plugin: "@acme/agent", capability: "permissions.full-access" }],
    trustedHosts: ["hooks.example.com"],
  };
  const pluginTrust: PluginTrustService = {
    read: vi.fn(async () => current),
    grant: vi.fn(async (plugin, capability) => (current = { ...current, grants: [...current.grants, { plugin, capability }] })),
    revokeGrant: vi.fn(async (plugin, capability) => (current = {
      ...current,
      grants: current.grants.filter((grant) => grant.plugin !== plugin || grant.capability !== capability),
    })),
    watchGrantRequests: vi.fn(() => () => {}),
    answerGrantRequest: vi.fn(async () => {}),
    addTrustedHost: vi.fn(async (host: string) => {
      if (host.includes("/")) throw new InvalidTrustedHostError(host);
      return (current = { ...current, trustedHosts: [...current.trustedHosts, host] });
    }),
    removeTrustedHost: vi.fn(async (host: string) => (current = { ...current, trustedHosts: current.trustedHosts.filter((entry) => entry !== host) })),
  };
  const f = await fixture({ pluginTrust });
  await f.render(h(PluginManagement));
  expect(f.el.textContent).toContain("插件权限");
  expect(f.el.textContent).toContain("可信的 Host");
  // 早先的全局开关不在了：插件第一次要用时会先问，这里只列给过的
  expect(f.el.querySelector('[role=switch][aria-label="允许插件把对话切到完全访问"]')).toBeNull();
  expect(f.el.textContent).toContain("切换为完全访问");
  expect(f.el.textContent).toContain("已授权 @acme/agent");
  await click(f.el.querySelector('button[aria-label="撤销 @acme/agent 的「切换为完全访问」授权"]')!);
  expect(pluginTrust.revokeGrant).toHaveBeenCalledExactlyOnceWith("@acme/agent", "permissions.full-access", undefined);
  expect(f.el.textContent).toContain("暂无已授权的插件");

  const input = f.el.querySelector<HTMLInputElement>('input[aria-label="添加 Host"]')!;
  const add = [...f.el.querySelectorAll("button")].find((button) => button.textContent === "添加")!;
  await fill(input, "https://x.example/hook");
  await click(add);
  expect(f.el.querySelector('[role=alert]')?.textContent).toBe("写成 host、host:port 或 *.example.com，不带协议和路径");
  await fill(input, "*.trycloudflare.com");
  expect(f.el.querySelector('[role=alert]')).toBeNull();
  await click(add);
  expect(pluginTrust.addTrustedHost).toHaveBeenLastCalledWith("*.trycloudflare.com");
  expect(f.el.textContent).toContain("*.trycloudflare.com");
  expect(input.value).toBe("");

  await click(f.el.querySelector('button[aria-label="移除可信的 Host hooks.example.com"]')!);
  expect(pluginTrust.removeTrustedHost).toHaveBeenCalledExactlyOnceWith("hooks.example.com");
  expect(f.el.textContent).not.toContain("hooks.example.com");

  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Plugin permissions");
  expect(f.el.textContent).toContain("Trusted hosts");
});

it("加载失败写明原因：缺服务给服务名，其余附诊断原文，双语即时切换", async () => {
  const f = await fixture();
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "@test/web", title: null, version: "1.0.0", description: null, enabled: true, problem: "service_unavailable", missingService: "webServer", contractIssue: null, capabilities: null },
    { name: "@test/broken", title: null, version: "1.0.0", description: null, enabled: true, problem: "load_failed", problemDetail: "Cannot find package 'x'", contractIssue: null, capabilities: null },
  ]);
  await f.render(h(CapabilityList, { tab: "plugins" }));
  expect(f.el.textContent).toContain("依赖的 ctx.webServer 在这个版本没有提供，没有加载");
  expect(f.el.textContent).toContain("加载时出错：Cannot find package 'x'");
  expect(f.el.textContent).not.toContain("load_failed");
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Not loaded: it depends on ctx.webServer, which this version does not provide");
  expect(f.el.textContent).toContain("Failed to load: Cannot find package 'x'");
});

it("旧客户端整包拒绝显示缺失模块和升级建议，重新启用失败保持停用并可卸载，双语即时切换", async () => {
  const f = await fixture();
  vi.mocked(f.management.listPlugins).mockResolvedValue([{
    name: "@test/old-vue", title: null, version: "1.0.0", description: null, enabled: false,
    problem: null, contractIssue: "clientUnavailable", capabilities: null, rows: ["@ftai/client-vue"],
  }]);
  vi.mocked(f.management.setPluginEnabled).mockRejectedValue(new PluginManagerError("clientUnavailable", "@test/old-vue", ["@ftai/client-vue"]));
  await f.render(h(CapabilityCenter));
  expect(f.el.textContent).toContain("@ftai/client-vue");
  expect(f.el.textContent).toContain("请升级插件或联系作者移植");
  const toggle = f.el.querySelector('[role=switch][aria-label="启用 @test/old-vue"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await click(toggle);
  // 操作失败走主界面提示，不当作列表读取失败
  const notice = f.app.foundation.notices.store.getState().notice;
  expect(notice?.type).toBe("error");
  expect(notice?.message).toContain("@ftai/client-vue");
  expect(notice?.message).not.toContain("操作失败");
  expect(f.el.textContent).not.toContain("读取插件列表失败");
  expect(f.management.setPluginEnabled).toHaveBeenCalledExactlyOnceWith("@test/old-vue", true);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Update the plugin");
  expect(document.documentElement.lang).toBe("en-US");
  // 卸载在详情页：整行进入，详情里同样写明原因
  await click(f.el.querySelector('[role=link][aria-label="View details of @test/old-vue"]')!);
  expect(f.cap.store.getState().location).toEqual({ tab: "plugins", id: "@test/old-vue" });
  expect(f.el.textContent).toContain("@ftai/client-vue");
  const remove = f.el.querySelector<HTMLButtonElement>('button[aria-label="Uninstall"]')!;
  expect(remove.disabled).toBe(false);
  await click(remove);
  const confirm = [...document.querySelectorAll('[role=dialog] button')].find((node) => node.textContent === "Uninstall")!;
  await click(confirm);
  expect(f.management.removePlugin).toHaveBeenCalledExactlyOnceWith("@test/old-vue", { removeData: false });
});

it("卸载确认写明会删掉的可重新下载的内容，插件有数据时可以勾选连数据一起删，默认不勾", async () => {
  const f = await fixture();
  vi.mocked(f.management.listPlugins).mockResolvedValue([{
    name: "@test/od", title: { en: "Open Design" }, version: "1.0.0", description: null,
    dataLabel: { en: "your designs and projects", "zh-cn": "你的设计与项目" }, enabled: true, problem: null, contractIssue: null, capabilities: null,
  }]);
  vi.mocked(f.management.pluginStorage).mockResolvedValue([
    { name: "@test/od", owner: "installed", cacheBytes: 620_000_000, dataBytes: 85_000_000 },
  ]);
  await f.render(h(CapabilityCenter));
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  await click(f.el.querySelector('[role=link][aria-label="View details of Open Design"]')!);
  // 详情页写明占用空间，可重新下载的内容与数据分开
  expect(f.el.textContent).toMatch(/705 MB · including your designs and projects, 85 MB|672\.3 MB · including your designs and projects, 81\.1 MB/);
  await click(f.el.querySelector<HTMLButtonElement>('button[aria-label="Uninstall"]')!);
  const dialog = document.querySelector('[role=dialog]')!;
  expect(dialog.textContent).toContain("Uninstall Open Design?");
  expect(dialog.textContent).toMatch(/freeing (620|591\.3) MB/);
  const box = dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  expect(box.checked).toBe(false);
  expect(dialog.textContent).toContain("Also delete your designs and projects");
  expect(dialog.textContent).toContain("pick up where you left off");
  await click(box);
  expect(dialog.textContent).toContain("can't be undone");
  // 勾选后释放的空间算上数据
  expect(dialog.textContent).toMatch(/freeing (705|672\.3) MB/);
  await click([...dialog.querySelectorAll("button")].find((node) => node.textContent === "Uninstall")!);
  expect(f.management.removePlugin).toHaveBeenCalledExactlyOnceWith("@test/od", { removeData: true });
});
it('无一级视图的内部设置也过滤功能行；退出与内部身份恢复即时生效', async () => {
  const f = await fixture()
  await act(async () => {
    f.registry.register({ id: 'private-settings', name: () => 'Private', description: () => '',
      settings: { component: () => null, icon: () => null, label: () => 'Private', group: 'integrations', order: 1, internal: true },
    }, 'private-package')
    vi.mocked(f.management.listFeaturePlugins).mockResolvedValue([{ name: 'private-package', enabled: true, title: { en: 'Private feature proof' }, description: null }])
    f.app.identity.setState({ account: { ...f.app.identity.getState().account!, internal: false } })
  })
  await f.render(h(PluginManagement, { features: true }))
  expect(f.el.textContent).not.toContain('Private feature proof')
  await act(async () => f.app.identity.setState({ account: { ...f.app.identity.getState().account!, internal: true } }))
  expect(f.el.textContent).toContain('Private feature proof')
  expect(f.el.querySelector('[role=img]')).toBeTruthy()
  await act(async () => f.app.identity.setState({ account: null }))
  expect(f.el.textContent).not.toContain('Private feature proof')
})
// 给谁用由远程开关决定：「功能与插件」页按宿主推来的可用性列这一行，不再按内部身份过滤。
it('受远程开关控制的功能按可用性显隐：远程停用时不列功能行，可用时外部账号也能看到', async () => {
  let push!: (features: Readonly<Record<string, FeatureAvailability>>) => void
  const f = await fixture({ featureAvailability: { watch(onSnapshot) { push = onSnapshot; return () => {} } } })
  vi.mocked(f.management.listFeaturePlugins).mockResolvedValue([{ name: '@ftai/plugin-gated-demo', enabled: true, title: { en: 'Gated feature proof' }, description: null }])
  await act(async () => {
    f.app.identity.setState({ account: { ...f.app.identity.getState().account!, internal: false } })
    const revoke = f.registry.register({
      id: 'gated-demo',
      name: () => 'Gated demo',
      description: () => '',
      settings: { label: () => 'Gated demo', icon: () => null, group: 'integrations', order: 36, component: () => null },
    }, '@ftai/plugin-gated-demo')
    clean.push(async () => revoke())
  })
  await act(async () => push({ '@ftai/plugin-gated-demo': { available: false, internalOnly: true } }))
  await f.render(h(PluginManagement, { features: true }))
  expect(f.el.textContent).not.toContain('Gated feature proof')
  await act(async () => push({ '@ftai/plugin-gated-demo': { available: true, internalOnly: true } }))
  await f.render(h(PluginManagement, { features: true }))
  expect(f.el.textContent).toContain('Gated feature proof')
})
it("能力中心「技能」与「MCP」纳入能力包条目并支持来源筛选，包详情照常展示，支持即时双语", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.packs.list).mockResolvedValue([testPack()]);
  vi.mocked(f.capabilities.skills.list).mockResolvedValue({
    skills: [testSkill(), testSkill("pack-skill", "proof@manual")],
    issues: [],
  });
  vi.mocked(f.capabilities.mcp.list).mockResolvedValue([
    {
      name: "standalone-mcp",
      config: { url: "https://example.com/mcp" },
      state: "ready",
      authStatus: "bearerToken",
      tools: [
        {
          name: "search",
          publicName: "mcp__standalone-mcp__search",
          title: "Search docs",
          description: "Find docs",
          approvalMode: "approve",
        },
      ],
    },
    {
      name: "pack-mcp",
      pack: "proof@manual",
      config: { command: "npx", args: ["-y", "demo"] },
      state: "ready",
      authStatus: "unsupported",
      tools: [],
    },
  ]);
  await f.cap.refresh();
  await f.render(h(CapabilityList, { tab: "skills" }));
  // 技能列表同时包含独立技能与能力包技能，并可按来源筛选
  expect(f.el.querySelectorAll('[role="switch"]')).toHaveLength(2);
  expect(f.el.textContent).toContain("来自能力包“Proof”");
  const packFilter = [...f.el.querySelectorAll('[role="tab"]')].find((tab) =>
    tab.textContent?.includes("来自能力包"),
  )!;
  await click(packFilter);
  expect(f.el.querySelectorAll('[role="switch"]')).toHaveLength(1);

  await f.render(h(CapabilityList, { tab: "mcp" }));
  expect(f.el.querySelectorAll('[role="switch"]')).toHaveLength(2);
  expect(f.el.textContent).toContain("standalone-mcp");
  expect(f.el.textContent).toContain("pack-mcp");

  await act(async () => f.cap.navigate({ tab: "packs", id: "proof@manual" }));
  await f.render(h(CapabilityCenter));
  expect(f.el.textContent).toContain("技能");
  expect(f.el.querySelectorAll('[role="switch"]')).toHaveLength(3);
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Skills");
  expect(document.documentElement.lang).toBe("en-US");
});
it("StrictMode 下技能正文重新建立读取，离页不残留正文和订阅", async () => {
  const f = await fixture();
  await f.render(h(SkillDetail, { skill: testSkill() }));
  expect(f.el.textContent).toContain("Proof");
  await f.render(null);
  expect(f.el.textContent).toBe("");
});
it("MCP 编辑空白已存密钥传 null，未展示配置保留；失败不退出表单", async () => {
  const f = await fixture(),
    saved = vi.fn();
  vi.mocked(f.capabilities.mcp.list).mockResolvedValue([
    {
      name: "proof",
      config: {
        command: "node",
        env: { TOKEN: null },
        tool_timeout_sec: 42,
        disabled_tools: ["unsafe"],
      },
      state: "ready",
      authStatus: "unsupported",
      tools: [],
    },
  ]);
  await f.cap.refresh();
  await f.render(h(McpEditor, { name: "proof", onBack() {}, onSaved: saved }));
  const save = [...f.el.querySelectorAll("button")].find(
    (b) => b.textContent === "保存",
  )!;
  await click(save);
  expect(f.capabilities.mcp.update).toHaveBeenCalledWith(
    "proof",
    expect.objectContaining({
      env: { TOKEN: null },
      tool_timeout_sec: 42,
      disabled_tools: ["unsafe"],
    }),
  );
  expect(saved).toHaveBeenCalledWith("proof");
  vi.mocked(f.capabilities.mcp.update).mockRejectedValueOnce(
    new Error("offline"),
  );
  await click(save);
  // 保存失败用页面提示而不是表单内的错误条，表单保留。
  expect(f.app.foundation.notices.store.getState().notice?.message).toContain("offline");
  expect(f.el.textContent).toContain("编辑 MCP");
  expect(saved).toHaveBeenCalledTimes(1);
});
it("切换 MCP 传输不带旧传输字段和密钥", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.mcp.list).mockResolvedValue([
    {
      name: "proof",
      config: { command: "node", env: { TOKEN: null } },
      state: "ready",
      authStatus: "unsupported",
      tools: [],
    },
  ]);
  await f.cap.refresh();
  await f.render(h(McpEditor, { name: "proof", onBack() {}, onSaved() {} }));
  await act(async () => {
    f.el
      .querySelector('[role="combobox"]')!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
  });
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((item) => item.textContent === "HTTP stream")!
      .click(),
  );
  const fields = [...f.el.querySelectorAll("label")],
    urlLabel = fields.find((item) => item.textContent === "URL")!;
  await fill(
    document.getElementById(urlLabel.htmlFor) as HTMLInputElement,
    "http://localhost:9377/mcp",
  );
  await click(
    [...f.el.querySelectorAll("button")].find((b) => b.textContent === "保存")!,
  );
  const config = vi.mocked(f.capabilities.mcp.update).mock.calls[0][1];
  expect(config.url).toBe("http://localhost:9377/mcp");
  expect(config.command).toBeUndefined();
  expect(config.env).toBeUndefined();
});
it("导航历史恢复能力详情与 MCP 编辑；设置里没有能力包，旧的页面 id 打不开", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.packs.list).mockResolvedValue([testPack()]);
  await f.cap.refresh();
  f.shell.openCapabilities();
  f.shell.history.flush();
  f.cap.navigate({ tab: "packs", id: "proof@manual" });
  f.shell.history.flush();
  f.cap.navigate({ tab: "mcp", editor: "new" });
  f.shell.history.flush();
  await f.render(h(CapabilityCenter));
  expect(f.el.textContent).toContain("添加 MCP");
  await act(async () => f.shell.history.back());
  expect(f.cap.store.getState().location.id).toBe("proof@manual");
  await act(async () => f.shell.history.forward());
  expect(f.cap.store.getState().location).toEqual({ tab: "mcp", editor: "new" });
  for (const id of ["plugins", "packs", "skills", "mcp"]) {
    f.shell.openSettings(id);
    expect(f.shell.store.getState().settingsOpen).toBe(false);
  }
  expect(f.shell.store.getState().coreView).toBe("capabilities");
});
it("按包名安装必须先确认权限，非法规格不提交；功能元数据未知时只列出、不给入口", async () => {
  const f = await fixture();
  await f.render(h(CapabilityCenter));
  // 「插件」Tab 右上角的「添加 → 按包名安装」
  await openMenu([...f.el.querySelectorAll("button")].find((b) => b.textContent?.includes("添加"))!);
  await chooseMenuItem("按包名安装");
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  const submit = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "安装")!;
  await fill(field, "https://bad.test");
  expect(submit().disabled).toBe(true);
  expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
  await fill(field, "proof@1.2.0");
  await click(submit());
  // 未上架的插件：换成警告样式，列出源上的发布信息与声明的能力，勾选「我已了解上述风险」之后才能装
  const dialog = () => document.querySelector('[role="dialog"]')!;
  expect(dialog().textContent).toContain("安装未上架的插件");
  expect(dialog().textContent).toContain("切勿安装来源不明或作者不可信的插件");
  expect(f.management.inspect).toHaveBeenCalledExactlyOnceWith("proof", "1.2.0");
  await act(async () => {});
  expect(dialog().textContent).toContain("alice");
  expect(dialog().textContent).toContain("代为批准操作");
  const anyway = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "继续安装")!;
  expect(anyway().disabled).toBe(true);
  await click(dialog().querySelector('input[type="checkbox"]')!);
  expect(f.management.installPlugin).not.toHaveBeenCalled();
  await click(anyway());
  expect(f.management.installPlugin).toHaveBeenCalledExactlyOnceWith("proof@1.2.0");
  await f.render(null);
  vi.mocked(f.management.listFeaturePlugins).mockResolvedValue([
    {

      name: "unknown",
      enabled: true,
      title: { en: "Unknown" },
      description: null,

    },
  ]);
  await f.app.pluginManagement!.refresh();
  await f.render(h(PluginManagement));
  // 不知道它能不能关：没有开关，也不能进详情
  expect(f.el.querySelector('[role="switch"]')).toBeNull();
  expect(f.el.querySelector(".settings-row-link")).toBeNull();
  expect(f.el.textContent).toContain("Unknown");
  expect(f.el.textContent).toContain(f.app.foundation.messages.t("settings.features.status.unavailable"));
});
it("AppShell 的能力入口消费统一视图，设置覆盖与返回保持同一详情", async () => {
  const f = await fixture();
  f.shell.openCapabilities();
  await f.render(
    h(AppShell, { application: f.app, features: f.features, shell: f.shell }),
  );
  expect(f.el.querySelector("[data-capability-center]")).not.toBeNull();
  expect(
    f.el.querySelector('[aria-label="插件"]')?.getAttribute("aria-current"),
  ).toBe("page");
  await act(async () => f.shell.openSettings("general"));
  expect(f.shell.store.getState().coreView).toBe('capabilities');
  await act(async () => f.shell.closeSettings());
  expect(f.el.querySelector("[data-capability-center]")).not.toBeNull();
});

it("市场能力包点击整页下钻统一详情，区分未安装/已安装/更新/需更新应用/已撤回，并走 installFromMarket", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.market).mockResolvedValue({
    categories: [
      { id: "productivity", name: { "zh-CN": "协同效率", "en-US": "Productivity" } },
    ],
    packs: [
      {
        name: "proof",
        locales: {
          "zh-CN": { displayName: "Proof", description: "Market proof" },
        },
        category: "productivity",
        preinstalled: false,
        versions: [
          {
            version: "1.0.0",
            source: { type: "url", url: "https://example.com/proof.zip" },
            capabilities: { skills: 1, mcpServers: 0, apps: 0, hooks: 0, hasStdioMcp: false },
            withdrawn: false,
            compatible: true,
          },
        ],
        status: "installed",
        managedByMarket: false,
        installedId: "proof@manual",
        installedScope: "manual",
        installedVersion: "1.0.0",
        targetVersion: "1.0.0",
        installedWithdrawn: false,
      },
      {
        name: "fresh-pack",
        locales: {
          "zh-CN": { displayName: "Fresh Pack", description: "Fresh market pack" },
        },
        category: "productivity",
        preinstalled: false,
        versions: [
          {
            version: "2.0.0",
            source: {
              type: "npm",
              package: "@ftai-packs/fresh-pack",
              integrity: "sha512-abc",
            },
            capabilities: { skills: 2, mcpServers: 1, apps: 0, hooks: 0, hasStdioMcp: false },
            withdrawn: false,
            compatible: true,
          },
        ],
        status: "notInstalled",
        managedByMarket: false,
        installedId: null,
        installedScope: null,
        installedVersion: null,
        targetVersion: "2.0.0",
        installedWithdrawn: false,
      },
      {
        name: "future-pack",
        locales: {
          "zh-CN": { displayName: "Future Pack", description: "Needs newer app" },
        },
        category: "productivity",
        preinstalled: false,
        versions: [
          {
            version: "3.0.0",
            source: {
              type: "npm",
              package: "@ftai-packs/future-pack",
              integrity: "sha512-def",
            },
            minAppVersion: "9.0.0",
            capabilities: { skills: 1, mcpServers: 0, apps: 0, hooks: 0, hasStdioMcp: false },
            withdrawn: false,
            compatible: false,
          },
        ],
        status: "incompatible",
        managedByMarket: false,
        installedId: null,
        installedScope: null,
        installedVersion: null,
        targetVersion: null,
        installedWithdrawn: false,
      },
    ],
  });
  vi.mocked(f.capabilities.packs.list).mockResolvedValue([testPack()]);
  await f.cap.refresh();
  f.cap.navigate({ tab: "packs" });
  await f.render(h(CapabilityCenter));
  await vi.waitFor(() =>
    expect(f.el.textContent).toContain("Market proof"),
  );
  // 需更新应用按钮可见且禁用，手动安装条目显示「手动安装」徽章
  expect(f.el.textContent).toContain("需更新应用");
  expect(f.el.textContent).toContain("手动安装");

  // 市场行整行可点（role=link），已安装直接进同一个 PackDetail 详情页，不再弹弹窗
  const installedMarketRow = [...f.el.querySelectorAll('[role="link"]')].find(
    (b) =>
      b.textContent?.includes("Proof") &&
      b.textContent?.includes("Market proof"),
  )!;
  await click(installedMarketRow);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.cap.store.getState().location).toEqual({
    tab: "packs",
    id: "proof@manual",
  });
  expect(f.el.textContent).toContain("已启用");
  expect(f.el.textContent).toContain("手动安装版本");

  // 市场未安装的能力包也进统一详情页，显示安装按钮与能力预览，点击安装走 installFromMarket
  await act(async () => f.cap.navigate({ tab: "packs", id: "fresh-pack" }));
  expect(f.el.textContent).toContain("Fresh market pack");
  const installBtn = [...f.el.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("安装能力包"),
  )!;
  await click(installBtn);
  expect(f.capabilities.packs.installFromMarket).toHaveBeenCalledWith(
    "fresh-pack",
    expect.anything(),
  );
});

it("MCP 新建默认优先表单配置与 HTTP 协议，支持粘贴 JSON 导入与工具详情审批标签", async () => {
  const f = await fixture(),
    saved = vi.fn();
  await f.render(h(McpEditor, { onBack() {}, onSaved: saved }));
  // 默认位于「表单配置」且默认协议为 HTTP（直接展示 URL 输入框）
  const formTab = [...f.el.querySelectorAll('[role="tab"]')].find((el) =>
    el.textContent?.includes("表单配置"),
  )!;
  expect(formTab.getAttribute("aria-selected")).toBe("true");
  expect(f.el.textContent).toContain("URL");
  expect(f.el.textContent).not.toContain("启动命令");

  // 切换到「粘贴 JSON」，粘贴标准 mcpServers JSON 并直接保存
  const jsonTab = [...f.el.querySelectorAll('[role="tab"]')].find((el) =>
    el.textContent?.includes("粘贴 JSON"),
  )!;
  await click(jsonTab);
  const textarea = f.el.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(
      textarea,
      JSON.stringify({
        mcpServers: {
          docs: { url: "https://docs.example.com/mcp" },
        },
      }),
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(
    [...f.el.querySelectorAll("button")].find((b) => b.textContent === "保存")!,
  );
  expect(f.capabilities.mcp.add).toHaveBeenCalledWith(
    "docs",
    expect.objectContaining({ url: "https://docs.example.com/mcp" }),
  );
  expect(saved).toHaveBeenCalledWith("docs");

  // MCP 详情页展示工具搜索、审批策略标签与内容区标签页
  vi.mocked(f.capabilities.mcp.list).mockResolvedValue([
    {
      name: "docs",
      config: { url: "https://docs.example.com/mcp" },
      state: "ready",
      authStatus: "bearerToken",
      tools: [
        {
          name: "read_doc",
          publicName: "mcp__docs__read_doc",
          title: "Read Doc",
          description: "Read documentation",
          approvalMode: "approve",
        },
        {
          name: "write_doc",
          publicName: "mcp__docs__write_doc",
          title: "Write Doc",
          description: "Write documentation",
          approvalMode: "prompt",
        },
      ],
    },
  ]);
  await f.cap.refresh();
  await act(async () => f.cap.navigate({ tab: "mcp", id: "docs" }));
  await f.render(h(CapabilityCenter));
  expect(f.el.textContent).toContain("始终允许");
  expect(f.el.textContent).toContain("每次询问");
  const toolInput = f.el.querySelector<HTMLInputElement>('input[placeholder*="筛选"]')!;
  await fill(toolInput, "write");
  expect(f.el.textContent).toContain("Write Doc");
  expect(f.el.textContent).not.toContain("Read Doc");
});

it("FtAi 功能的行进详情页，在详情页停用并撤销当前视图；alwaysOn 不列在这一页，安装入口不在这一页", async () => {
  const f = await fixture(),
    Component = () => null,
    plugin = {

      name: "proof-client",
      enabled: true,
      title: { en: "Proof Client" },
      description: null,

    };
  vi.mocked(f.management.listFeaturePlugins).mockResolvedValue([
    plugin,
    {
      ...plugin,

      name: "always-client",
      title: { en: "Always" },
    },
  ]);
  f.app.identity.setState({
    account: { ...f.app.identity.getState().account!, internal: true },
  });
  const remove = f.registry.register(
    {
      id: "proof",
      name: () => "Proof",
      description: () => "",
      view: {
        internal: true,
        component: Component,
        rail: {
          label: () => "Proof",
          icon: Component,
          activeIcon: Component,
          order: 1,
        },
        toolbar: { title: () => "Proof" },
      },
    },
    "proof-client",
  );
  f.registry.register(
    {
      id: "always",
      name: () => "Always",
      description: () => "",
      alwaysOn: true,
    },
    "always-client",
  );
  f.features.start();
  f.shell.openView("proof");
  f.shell.openSettings("features");
  await f.app.pluginManagement!.refresh();
  vi.mocked(f.management.setFeaturePluginEnabled).mockImplementation(
    async () => {
      remove();
      plugin.enabled = false;
      return "applied";
    },
  );
  await f.render(h(PluginManagement));
  const t = f.app.foundation.messages.t;
  expect(f.el.textContent).not.toContain("Always");
  // 列表上没有开关，行上只说开没开
  expect(f.el.querySelector('[role="switch"]')).toBeNull();
  const row = f.el.querySelector(".settings-row-link")!;
  expect(row.textContent).toContain("Proof Client");
  expect(row.textContent).toContain(t("settings.features.status.on"));
  expect(f.el.textContent).toContain(t("settings.features.ftaiGroup"));
  // 第三方插件的浏览与安装在能力中心的「插件」Tab；没装插件时这一页没有「已安装的插件」
  expect(f.el.textContent).not.toContain(t("settings.features.pluginsDescription"));
  expect(f.el.textContent).not.toContain(t("settings.pluginManager.empty"));
  expect(f.el.textContent).not.toContain(t("settings.pluginManager.install.title"));
  expect(f.el.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
    f.app.foundation.messages.t("internalUser.markLabel"),
  );
  await click(row);
  expect(f.shell.store.getState().settingsDetail).toBe("proof-client");
  const toggle = f.el.querySelector(`[aria-label="${t("settings.features.detail.enableLabel", { name: "Proof Client" })}"]`)!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await click(toggle);
  expect(f.management.setFeaturePluginEnabled).toHaveBeenCalledWith(
    "proof-client",
    false,
  );
  expect(f.features.store.getState().view).toBeNull();
  // 停用后留在详情页，开关关着，可以再打开
  expect(f.shell.store.getState().settingsDetail).toBe("proof-client");
  expect(f.el.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

it("常驻的一方功能关着时：入口与设置都在，功能页由应用画开启说明与「开启」，详情页的开关下列出同一份说明；开关在别处变了也跟上", async () => {
  const f = await fixture(),
    Page = () => h("p", null, "reader page"),
    Icon = () => null,
    Settings = () => h(SettingsPage, { title: "Reader settings" }, h("p", null, "reader settings body")),
    plugin = {
      name: "reader-client",
      enabled: false,
      title: { en: "Reader" },
      description: { en: "Reads local messages." },
      enableNotice: { en: ["Imports right away.", "Stays on this device."] },
    };
  vi.mocked(f.management.listFeaturePlugins).mockImplementation(async () => [{ ...plugin }]);
  vi.mocked(f.management.setFeaturePluginEnabled).mockImplementation(async (_name, enabled) => {
    plugin.enabled = enabled;
  });
  // 插件常驻：关着时界面一半照样注册着
  f.registry.register(
    {
      id: "reader",
      name: () => "Reader",
      description: () => "",
      view: { component: Page, more: { label: () => "Reader", icon: Icon, order: 1 }, toolbar: { title: () => "Reader" } },
      settings: { label: () => "Reader", icon: Icon, group: "integrations", order: 1, component: Settings },
    },
    "reader-client",
  );
  f.features.start();
  await f.app.pluginManagement!.refresh();
  await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell }));
  const t = f.app.foundation.messages.t,
    byLabel = (label: string) => f.el.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;

  // 功能页：应用画的关闭页，插件页面不渲染；按「开启」原地换成插件页面，不弹确认
  await act(async () => { f.shell.openView("reader"); });
  expect(f.el.textContent).toContain("Stays on this device.");
  expect(f.el.textContent).not.toContain("reader page");
  await click(byLabel(t("settings.features.offPage.actionLabel", { name: "Reader" }))!);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.management.setFeaturePluginEnabled).toHaveBeenLastCalledWith("reader-client", true);
  expect(f.el.textContent).toContain("reader page");

  // 详情页：关上之后插件的设置页还在，开关下面列出开启说明；从这里打开后接着打开功能页
  await act(async () => { f.shell.openSettings("features"); f.shell.setSettingsDetail("reader-client"); });
  expect(f.el.textContent).toContain("reader settings body");
  const toggle = () => byLabel(t("settings.features.detail.enableLabel", { name: "Reader" }))!;
  expect(f.el.textContent).not.toContain("Stays on this device.");
  await click(toggle());
  expect(f.management.setFeaturePluginEnabled).toHaveBeenLastCalledWith("reader-client", false);
  expect(f.shell.store.getState().settingsDetail).toBe("reader-client");
  expect(f.el.textContent).toContain("reader settings body");
  expect(f.el.textContent).toContain("Stays on this device.");
  await click(toggle());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.features.store.getState().view).toBe("feature:reader");
  expect(f.shell.store.getState().settingsOpen).toBe(false);
  expect(f.el.textContent).toContain("reader page");

  // 命令行或插件自己的入口关上：推来变化后功能页换回关闭页
  plugin.enabled = false;
  await act(async () => { f.switchesChanged(); });
  await act(async () => {});
  expect(f.el.textContent).not.toContain("reader page");
  expect(f.el.textContent).toContain("Imports right away.");
});

it("功能与插件页：FtAi 功能与已安装的插件整行进详情、开关在详情最前面，插件声明的分组不生效", async () => {
  const f = await fixture(),
    t = f.app.foundation.messages.t,
    icon = () => null,
    onInnerBack = vi.fn(),
    page = (title: string, props = {}) => () =>
      h(SettingsPage, { title, ...props }, h("p", null, `${title} body`)),
    settings = (label: string, component: () => ReactNode, group: "personal" | "integrations" | "coding", order = 1) => ({
      label: () => label, icon, group, order, component,
    }),
    definition = (id: string) => ({ id, name: () => id, description: () => "" });
  const firstParty = { name: "first-party", enabled: true, title: { en: "First party" }, description: null };
  vi.mocked(f.management.listFeaturePlugins).mockImplementation(async () => [
    { ...firstParty },
    { name: "always-client", enabled: true, title: { en: "Always" }, description: null },
    { name: "plain-client", enabled: true, title: { en: "Plain" }, description: null },
  ]);
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "third-party", title: null, version: "1.0.0", enabled: true, description: null, problem: null, contractIssue: null, capabilities: null },
  ]);
  const removeFirst = f.registry.register({ ...definition("first"), settings: settings("First page", page("First page"), "coding") }, "first-party");
  // 第三方插件的设置页：`thirdInner` 时它在画自己内部的详情，自己声明返回
  let thirdInner = false;
  const thirdPage = () => h(SettingsPage, { title: "Third page", ...(thirdInner ? { back: true, onBack: onInnerBack } : {}) }, h("p", null, "Third page body"));
  const removeThird = f.registry.register({ ...definition("third"), settings: settings("Third page", thirdPage, "personal") }, "third-party");
  f.registry.register({ ...definition("plain") }, "plain-client");
  f.registry.register({ ...definition("always"), alwaysOn: true, settings: settings("Always page", page("Always page"), "integrations", 50) }, "always-client");
  f.features.start();
  await f.app.pluginManagement!.refresh();
  f.shell.openSettings("features");
  await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell }));

  const sidebar = () => f.el.querySelector(".react-shell-settings")!,
    content = () => f.el.querySelector(".settings-content")!,
    crumbs = () => f.el.querySelector(".page-toolbar-path")!,
    labels = () => [...sidebar().querySelectorAll("button")].map((button) => button.textContent?.trim()),
    row = (name: string) => [...content().querySelectorAll(".settings-row-link")].find((button) => button.textContent?.includes(name))!,
    enable = (name: string) => content().querySelector(`[aria-label="${t("settings.features.detail.enableLabel", { name })}"]`),
    backButton = () => content().querySelector(`[aria-label="${t("common.back")}"]`)!;
  // 侧栏只有这一页，声明了分组的插件页不占位；不能关的功能留在通用，排在网络之后。
  expect(labels()).toContain(t("settings.tabs.features"));
  expect(labels()).not.toContain("First page");
  expect(labels()).not.toContain("Third page");
  expect(sidebar().textContent).not.toContain("编码");
  expect(labels().indexOf("Always page")).toBeGreaterThan(labels().indexOf(t("settings.tabs.network")));
  expect(labels().indexOf("Always page")).toBeLessThan(labels().indexOf(t("settings.tabs.features")));
  // FtAi 功能与已安装的插件的行都整行进入，不放开关；不能关的功能不列。
  expect(content().textContent).not.toContain("Always");
  expect(row("First party")).toBeDefined();
  expect(row("Plain")).toBeDefined();
  expect(row("First party").querySelector('[role="switch"]')).toBeNull();
  // 第三方插件列在「已安装的插件」，包里没有名称时用包名，行上说启用没有
  expect(content().textContent).toContain(t("settings.features.pluginsGroup"));
  expect(row("third-party").textContent).toContain(t("settings.features.status.enabled"));
  expect(row("third-party").querySelector('[role="switch"]')).toBeNull();

  // 有设置页的：详情就是插件的设置页，开关由外层放在最前面；侧栏高亮父页，面包屑三级，返回回到列表。
  await click(row("First party"));
  expect(content().textContent).toContain("First page body");
  expect(enable("First party")?.getAttribute("aria-checked")).toBe("true");
  expect(sidebar().querySelector('[aria-current="page"]')?.textContent).toContain(t("settings.tabs.features"));
  expect(crumbs().textContent).toBe(`${t("settings.title")}/${t("settings.tabs.features")}/First party`);
  await click(backButton());
  expect(f.shell.store.getState().settingsDetail).toBeNull();
  expect(content().textContent).toContain(t("settings.features.ftaiGroup"));

  // 没有设置页的：应用画整页，只有开关；没有功能页就没有「打开」。
  await click(row("Plain"));
  expect(enable("Plain")).not.toBeNull();
  expect(content().querySelector(`[aria-label="${t("settings.features.openPageLabel", { name: "Plain" })}"]`)).toBeNull();
  await click(backButton());

  // 直达插件设置页也带开关；在那里关掉时换到这一行的详情，不随插件撤销跳回「常规」。
  vi.mocked(f.management.setFeaturePluginEnabled).mockImplementation(async () => {
    removeFirst();
    firstParty.enabled = false;
    return "applied";
  });
  await act(async () => f.shell.openSettings("first"));
  expect(f.features.store.getState().settings).toBe("feature:first");
  await click(enable("First party")!);
  expect(f.management.setFeaturePluginEnabled).toHaveBeenCalledWith("first-party", false);
  expect(f.shell.store.getState().settingsId).toBe("features");
  expect(f.shell.store.getState().settingsDetail).toBe("first-party");
  expect(content().textContent).not.toContain("First page body");
  expect(enable("First party")?.getAttribute("aria-checked")).toBe("false");
  await click(backButton());
  expect(row("First party").textContent).toContain(t("settings.features.status.off"));

  // 第三方插件：详情同样是开关在前、插件自己的设置页在后，直达的设置页（如「插件」Tab 的「设置」）也是这一页。
  const enablePlugin = () => content().querySelector(`[aria-label="${t("settings.pluginManager.toggleLabel", { name: "third-party" })}"]`);
  await click(row("third-party"));
  expect(f.shell.store.getState().settingsDetail).toBe("third-party");
  expect(content().textContent).toContain("Third page body");
  expect(enablePlugin()?.getAttribute("aria-checked")).toBe("true");
  await act(async () => f.shell.openSettings("third"));
  expect(content().textContent).toContain("Third page body");
  expect(enablePlugin()?.getAttribute("aria-checked")).toBe("true");
  // 插件页在画内部详情时自己声明的返回优先，外层不放开关；面包屑的父页回到这一页。
  thirdInner = true;
  await act(async () => f.shell.openSettings("third"));
  expect(enablePlugin()).toBeNull();
  await click(backButton());
  expect(onInnerBack).toHaveBeenCalledOnce();
  expect(content().textContent).toContain("Third page body");
  await click([...crumbs().querySelectorAll("button")].find((button) => button.textContent === t("settings.tabs.features"))!);
  expect(f.features.store.getState().settings).toBeNull();
  expect(content().textContent).toContain(t("settings.features.pluginsGroup"));

  // 在直达的设置页停用：两半一起停下、设置页随之没有，换到这一行的详情，只剩开关与去「插件」的入口。
  const thirdParty = { name: "third-party", title: null, version: "1.0.0", enabled: true, description: null, problem: null, contractIssue: null, capabilities: null };
  vi.mocked(f.management.listPlugins).mockImplementation(async () => [{ ...thirdParty }]);
  vi.mocked(f.management.setPluginEnabled).mockImplementation(async (_name, enabled) => {
    if (!enabled) removeThird();
    thirdParty.enabled = enabled;
  });
  thirdInner = false;
  await act(async () => f.shell.openSettings("third"));
  await click(enablePlugin()!);
  expect(f.management.setPluginEnabled).toHaveBeenCalledWith("third-party", false);
  expect(f.shell.store.getState().settingsId).toBe("features");
  expect(f.shell.store.getState().settingsDetail).toBe("third-party");
  expect(content().textContent).not.toContain("Third page body");
  expect(enablePlugin()?.getAttribute("aria-checked")).toBe("false");
  await click(content().querySelector(`[aria-label="${t("settings.features.detail.manageLabel", { name: "third-party" })}"]`)!);
  expect(f.shell.store.getState().settingsOpen).toBe(false);
  expect(f.shell.store.getState().coreView).toBe("capabilities");
  expect(f.app.capabilities!.store.getState().location).toEqual({ tab: "plugins", id: "third-party" });
  f.shell.openSettings("features");
  await act(async () => {});
  expect(row("third-party").textContent).toContain(t("settings.features.status.disabled"));
  // 启用失败当场提示；回到列表照常列出，不当成没读到列表
  vi.mocked(f.management.setPluginEnabled).mockRejectedValueOnce(new PluginManagerError("operationFailed", "boom"));
  await click(row("third-party"));
  await click(enablePlugin()!);
  expect(f.app.foundation.notices.store.getState().notice).toMatchObject({
    type: "error",
    message: t("settings.pluginManager.errors.operationFailed", { detail: "boom", rows: "" }),
  });
  await click(backButton());
  expect(row("third-party").textContent).toContain(t("settings.features.status.disabled"));
  expect(content().textContent).not.toContain(t("settings.pluginManager.listFailed"));

  // 不能关的功能在侧栏，不算二级页：没有返回键，面包屑两级。
  await click([...sidebar().querySelectorAll("button")].find((button) => button.textContent === "Always page")!);
  expect(content().textContent).toContain("Always page body");
  expect(backButton()).toBeNull();
  expect(crumbs().textContent).toBe(`${t("settings.title")}/Always page`);
});

// 页内返回与窗口栏的后退交替点只往回走：详情页点「打开」进功能页，再用窗口栏退回详情时，设置底下盖着功能页，
// 但用户是从列表进来的，页内返回要回列表，之后的后退也不再回到详情；按「底下盖着什么」判断会与窗口栏的后退互相指向。
it("功能设置页的页内返回与窗口栏的后退交替点只往回走，不来回跳", async () => {
  const f = await fixture(),
    t = f.app.foundation.messages.t,
    icon = () => null;
  vi.mocked(f.management.listFeaturePlugins).mockResolvedValue([
    { name: "journal-client", enabled: true, title: { en: "Journal" }, description: null },
    { name: "other-client", enabled: true, title: { en: "Other" }, description: null },
  ]);
  f.registry.register({
    id: "journal", name: () => "journal", description: () => "",
    view: { component: () => h("p", null, "journal page"), toolbar: { title: () => "Journal" }, more: { label: () => "Journal", icon, order: 1 } },
  }, "journal-client");
  f.registry.register({
    id: "other", name: () => "other", description: () => "",
    settings: { label: () => "Other", icon, group: "integrations", order: 1, component: () => h(SettingsPage, { title: "Other page" }, h("p", null, "Other body")) },
  }, "other-client");
  f.features.start();
  await f.app.pluginManagement!.refresh();
  f.shell.openSettings("features");
  await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell }));
  const content = () => f.el.querySelector(".settings-content")!,
    row = () => [...content().querySelectorAll(".settings-row-link")].find((button) => button.textContent?.includes("Journal"))!,
    pageBack = () => content().querySelector(`[aria-label="${t("common.back")}"]`)!,
    windowBack = () => f.el.querySelector(`.app-shell-navigation-history [aria-label="${t("navigationHistory.back")}"]`)!;

  await click(row());
  await click(content().querySelector(`[aria-label="${t("settings.features.openPageLabel", { name: "Journal" })}"]`)!);
  expect(f.shell.store.getState().settingsOpen).toBe(false);
  expect(f.features.store.getState().view).toBe("feature:journal");
  await click(windowBack());
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: "features", settingsDetail: "journal-client" });
  await click(pageBack());
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: "features", settingsDetail: null });
  expect(row()).toBeDefined();
  await click(windowBack());
  expect(f.shell.store.getState().settingsDetail).toBeNull();

  // 上一步既不是功能页也不是列表（能力中心里点「设置」直达）：页内返回去列表并替换掉这一页，后退回到能力中心。
  await act(async () => f.shell.openCapabilities());
  await act(async () => f.shell.openSettings("other"));
  expect(content().textContent).toContain("Other body");
  await click(pageBack());
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: "features", settingsDetail: null });
  expect(f.features.store.getState().settings).toBeNull();
  await click(windowBack());
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: false, coreView: "capabilities" });
});

it("设置侧栏的集成组收到四个入口，没有能力包", async () => {
  const f = await fixture();
  f.shell.openSettings("features");
  await f.render(
    h(AppShell, { application: f.app, features: f.features, shell: f.shell }),
  );
  const items = [...f.el.querySelectorAll(".react-shell-settings button")].map(
    (button) => button.textContent?.trim(),
  );
  expect(items).toContain("功能与插件");
  expect(items).not.toContain("能力包");
  expect(items).not.toContain("技能");
  expect(items).not.toContain("MCP");
});

it("MCP 状态面板的管理入口跳到能力中心的 MCP 分区，并关闭面板", async () => {
  const f = await fixture(),
    onClose = vi.fn();
  f.cap.navigate({ tab: "plugins", id: "proof@manual" });
  await f.render(h(McpStatusPanel, { onClose }));
  const manage = f.app.foundation.messages.t("capabilityCenter.mcp.manage");
  await click(f.el.querySelector(`[aria-label="${manage}"]`)!);
  expect(f.shell.store.getState().coreView).toBe("capabilities");
  expect(f.cap.store.getState().location).toEqual({ tab: "mcp" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("已安装能力包卡片直接标出问题与同名区分，支持行内开关", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.packs.list).mockResolvedValue([
    testPack(),
    {
      ...testPack("proof@manual-abcdefgh12345678"),
      namespace: "manual-abcdefgh12345678",
      error: { code: "manifest-missing" },
    } as never,
  ]);
  await f.cap.refresh();
  await f.render(h(CapabilityList, { tab: "packs" }));
  const cards = [...f.el.querySelectorAll('[role="link"][aria-label="查看 Proof 详情"]')];
  expect(cards).toHaveLength(2);
  expect(cards[0]!.querySelector(".bg-destructive")).toBeNull();
  expect(cards[1]!.querySelector(".bg-destructive")).not.toBeNull();
  expect(cards[1]!.textContent).toContain("12345678");
  expect(cards[1]!.textContent).toContain(
    f.app.foundation.messages.t("chat.pluginErrors.manifestMissing"),
  );
});

it("能力包列表读取失败时显示原因，不说成还没有能力包", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.packs.list).mockRejectedValue(new Error("boom"));
  await f.cap.refresh().catch(() => {});
  await f.render(h(CapabilityList, { tab: "packs" }));
  expect(f.el.querySelector('[role="alert"]')).not.toBeNull();
  expect(f.el.textContent).not.toContain(
    f.app.foundation.messages.t("settings.pluginSettings.empty"),
  );
});

/** 插件市场上的一个插件；状态由宿主算好。 */
function marketPlugin(name: string, overrides: Partial<MarketPlugin> = {}): MarketPlugin {
  const localized = (zh: string, en = zh) => ({ "zh-CN": zh, "en-US": en });
  return {
    package: name, name: localized(`${name} 中文`, `${name} English`), summary: localized(`${name} 简介`, `${name} summary`),
    icon: null, category: null, tags: [], featured: null, internalOnly: false, author: null,
    homepage: null, repository: null, origin: null, upstreamRepository: null, forkRepository: null,
    versions: [marketVersion("1.0.0")], status: "notInstalled", installedVersion: null,
    targetVersion: "1.0.0", installedWithdrawn: false, ...overrides,
  };
}
function marketVersion(version: string, overrides: Partial<MarketVersion> = {}): MarketVersion {
  return {
    version, integrity: `sha512-${version}`, contract: "^2.0.0", clientExternal: [], host: true, client: true,
    publishedAt: null, releaseNotes: null, withdrawn: false, hasReadme: false, compatible: true, ...overrides,
  };
}

it("插件 Tab：已装的在上、市场按精选与分类分组，状态按钮跟着宿主算的状态，双语即时切换", async () => {
  const f = await fixture();
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "@acme/old", title: null, version: "1.0.0", description: null, enabled: true, problem: null, contractIssue: null, capabilities: null },
    { name: "@acme/manual", title: { en: "Manual", "zh-cn": "手装的" }, version: "0.1.0", description: null, enabled: false, problem: null, contractIssue: null, capabilities: null },
  ]);
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [{ id: "dev", name: { "zh-CN": "研发", "en-US": "Development" } }],
    plugins: [
      marketPlugin("@acme/new", { featured: 1, category: "dev" }),
      marketPlugin("@acme/old", {
        status: "updateAvailable", installedVersion: "1.0.0", targetVersion: "1.1.0", installedWithdrawn: true,
        versions: [marketVersion("1.1.0"), marketVersion("1.0.0", { withdrawn: true, compatible: false })], category: "dev",
      }),
      marketPlugin("@acme/future", { status: "incompatible", targetVersion: null, versions: [marketVersion("2.0.0", { compatible: false })] }),
    ],
  });
  await f.render(h(CapabilityList, { tab: "plugins" }));
  const text = () => f.el.textContent ?? "";
  expect(f.management.market).toHaveBeenCalledWith(false);
  // 已装的：市场上的用市场名称，没上架的标「未上架」，装着的版本撤回了标「已撤回」，可更新的行上直接给「更新」
  expect(text()).toContain("@acme/old 中文");
  expect(text()).toContain("手装的");
  expect(text()).toContain("未上架");
  expect(text()).toContain("已撤回");
  // 市场：精选在前，其余按分类，没有分类的归入「其他」；没有能装版本的显示「需更新应用」
  const headings = [...f.el.querySelectorAll("h3")].map((node) => node.textContent);
  expect(headings).toEqual(["精选", "研发", "其他"]);
  expect(text()).toContain("需更新应用");
  // 安装第一次装的包先确认信任；更新已装的不再问
  const install = [...f.el.querySelectorAll("button")].find((b) => b.textContent === "安装")!;
  await click(install);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("相同的权限");
  await click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "安装")!);
  expect(f.management.installFromMarket).toHaveBeenCalledExactlyOnceWith("@acme/new", "1.0.0", "sha512-1.0.0");
  const update = [...f.el.querySelectorAll("button")].find((b) => b.textContent === "更新")!;
  await click(update);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.management.installFromMarket).toHaveBeenLastCalledWith("@acme/old", "1.1.0", "sha512-1.1.0");
  // 刷新重取市场目录
  await click(f.el.querySelector('button[aria-label="刷新插件市场"]')!);
  expect(f.management.market).toHaveBeenLastCalledWith(true);
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(text()).toContain("@acme/new English");
  expect(text()).toContain("Requires app update");
  expect(text()).toContain("Featured");
});

it("全部更新：装着的有更新时给出数量（含停用的、不看搜索词），更新期间页上的操作都锁住、这一批标更新中，按结果提示", async () => {
  const f = await fixture();
  const installed = (name: string, enabled = true) => ({
    name, title: null, version: "1.0.0", description: null, dataLabel: null, enabled, problem: null, contractIssue: null, capabilities: null,
  });
  vi.mocked(f.management.listPlugins).mockResolvedValue([installed("@acme/a"), installed("@acme/b", false), installed("@acme/c")]);
  const update = { status: "updateAvailable", installedVersion: "1.0.0", targetVersion: "1.1.0", versions: [marketVersion("1.1.0"), marketVersion("1.0.0")] } as const;
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [],
    plugins: [marketPlugin("@acme/a", update), marketPlugin("@acme/b", update), marketPlugin("@acme/c", { status: "installed", installedVersion: "1.0.0" })],
  });
  await f.render(h(CapabilityList, { tab: "plugins" }));
  const buttons = (label: string) => [...f.el.querySelectorAll("button")].filter((b) => b.textContent === label);
  const notice = () => f.app.foundation.notices.store.getState().notice;
  expect(buttons("全部更新（2）")).toHaveLength(1);
  // 搜索只过滤列表，不改要更新的那一批
  await fill(f.el.querySelector<HTMLInputElement>('input[aria-label="搜索插件"]')!, "@acme/c");
  expect(buttons("全部更新（2）")).toHaveLength(1);

  let finish!: (outcome: Awaited<ReturnType<typeof f.management.installBatchFromMarket>>) => void;
  vi.mocked(f.management.installBatchFromMarket).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click(buttons("全部更新（2）")[0]!);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.management.installBatchFromMarket).toHaveBeenCalledExactlyOnceWith([
    { name: "@acme/a", version: "1.1.0", integrity: "sha512-1.1.0" },
    { name: "@acme/b", version: "1.1.0", integrity: "sha512-1.1.0" },
  ]);
  await fill(f.el.querySelector<HTMLInputElement>('input[aria-label="搜索插件"]')!, "");
  expect(buttons("更新中…").map((b) => b.disabled)).toEqual([true]);
  // 已装列表与市场里这一批的两行都是更新中；开关与刷新都锁住
  expect(buttons("更新中").map((b) => b.disabled)).toEqual([true, true, true, true]);
  expect([...f.el.querySelectorAll<HTMLButtonElement>("[role=switch]")].every((toggle) => toggle.disabled)).toBe(true);
  expect(f.el.querySelector<HTMLButtonElement>('button[aria-label="刷新插件市场"]')!.disabled).toBe(true);
  await act(async () => finish({
    succeeded: ["@acme/a"],
    failed: [{ name: "@acme/b", error: new PluginManagerError("integrityMismatch", "@acme/b@1.1.0") }],
  }));
  expect(notice()).toMatchObject({
    type: "error",
    message: "已更新 1 个插件，1 个失败（@acme/b 中文）：插件源上的 @acme/b@1.1.0 与插件市场审核过的不是同一个包，已拒绝安装。",
  });
  expect(buttons("更新中…")).toHaveLength(0);
  expect(buttons("更新中")).toHaveLength(0);

  // 全部装上
  await click(buttons("全部更新（2）")[0]!);
  expect(notice()).toMatchObject({ type: "success", message: "已更新 2 个插件" });
  // 都没装上：列出插件与第一个原因
  vi.mocked(f.management.installBatchFromMarket).mockResolvedValueOnce({
    succeeded: [],
    failed: ["@acme/a", "@acme/b"].map((name) => ({ name, error: new PluginManagerError("installedUnavailable", "@acme/gone") })),
  });
  await click(buttons("全部更新（2）")[0]!);
  expect(notice()?.message).toBe("全部更新失败（@acme/a 中文和@acme/b 中文）：已安装的插件 @acme/gone 在插件源里查不到，暂时无法安装新插件。请先卸载它，再重试。");
  // 宿主本身出错：同单个更新的失败提示
  vi.mocked(f.management.installBatchFromMarket).mockRejectedValueOnce(new PluginManagerError("operationFailed", "plugin process did not restart"));
  await click(buttons("全部更新（2）")[0]!);
  expect(notice()).toMatchObject({ type: "error", message: "操作失败：plugin process did not restart" });

  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(buttons("Update all (2)")).toHaveLength(1);
  await click(buttons("Update all (2)")[0]!);
  expect(notice()).toMatchObject({ type: "success", message: "Updated 2 plugins" });
  // 没有可更新的插件时没有这个按钮
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [],
    plugins: ["@acme/a", "@acme/b", "@acme/c"].map((name) => marketPlugin(name, { status: "installed", installedVersion: "1.0.0" })),
  });
  await click(f.el.querySelector('button[aria-label="Refresh the plugin market"]')!);
  expect([...f.el.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Update all"))).toBe(false);
});

it("插件详情：插件自己的设置页从这里进，README 跟着装着的版本，版本列表标出撤回与需更新应用，读不到市场时提示可重试", async () => {
  const f = await fixture();
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "@acme/hello", title: null, version: "1.0.0", description: null, enabled: true, problem: null, contractIssue: null, capabilities: null },
  ]);
  vi.mocked(f.management.marketReadme).mockResolvedValue("**详情** 正文<script>alert(1)</script>");
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [],
    plugins: [marketPlugin("@acme/hello", {
      status: "installed", installedVersion: "1.0.0", homepage: "https://example.com/hello",
      repository: "git+https://github.com/acme/hello.git",
      versions: [
        marketVersion("2.0.0", { compatible: false, hasReadme: true }),
        marketVersion("1.0.0", { releaseNotes: { "zh-CN": "第一版", "en-US": "First" }, hasReadme: true }),
        marketVersion("0.9.0", { withdrawn: true, compatible: false }),
      ],
    })],
  });
  f.registry.register({
    id: "hello", name: () => "Hello", description: () => "",
    settings: { component: () => null, icon: () => null, label: () => "Hello settings", group: "personal", order: 1 },
  }, "@acme/hello");
  f.features.start();
  f.shell.openCapabilities({ tab: "plugins", id: "@acme/hello" });
  await f.render(h(CapabilityCenter));
  const text = () => f.el.textContent ?? "";
  expect(text()).toContain("@acme/hello 中文");
  // README 渲染完放进不跑脚本的 iframe：取的是装着的 1.0.0，不是市场上更新的 2.0.0；脚本被清洗掉
  await vi.waitFor(() => expect(f.el.querySelector("iframe")).not.toBeNull());
  expect(f.management.marketReadme).toHaveBeenLastCalledWith("@acme/hello", "1.0.0");
  const frame = f.el.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
  expect(frame.getAttribute("srcdoc")).toContain("<strong>详情</strong> 正文");
  expect(frame.getAttribute("srcdoc")).not.toContain("alert(1)");
  expect(frame.getAttribute("srcdoc")).toContain("script-src 'none'");
  expect(text()).toContain("https://github.com/acme/hello");
  expect(text()).toContain("第一版");
  expect(text()).toContain("当前");
  expect(text()).toContain("已撤回");
  expect(text()).toContain("需更新应用");
  await click(f.el.querySelector('button[aria-label="打开 @acme/hello 中文 的设置"]')!);
  expect(f.shell.store.getState().settingsOpen).toBe(true);
  expect(f.features.store.getState().settings).toBe("feature:hello");
  await act(async () => f.shell.closeSettings());
  await click([...f.el.querySelectorAll("button")].find((b) => b.textContent?.includes("https://example.com/hello"))!);
  expect(f.capabilities.openExternal).toHaveBeenCalledWith("https://example.com/hello");

  // 回到列表时重读市场，这次读不到（StrictMode 下进页的读取会跑两次，都失败）；重试时重取目录
  vi.mocked(f.management.market).mockRejectedValue(new PluginManagerError("marketUnavailable"));
  await act(async () => f.cap.navigate({ tab: "plugins" }));
  expect(text()).toContain("读取插件市场失败");
  expect(text()).toContain("暂时连不上插件市场");
  vi.mocked(f.management.market).mockResolvedValue({ categories: [], plugins: [] });
  await click([...f.el.querySelectorAll("button")].find((b) => b.textContent === "重试")!);
  expect(f.management.market).toHaveBeenLastCalledWith(true);
  expect(text()).not.toContain("读取插件市场失败");
});

it("插件来源：卡片与详情页标「官方」「社区」；社区插件的详情页有免责声明、列出原版与 Fork 仓库，官方的照旧列 package.json 的仓库", async () => {
  const f = await fixture();
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [],
    plugins: [
      marketPlugin("@acme/port", {
        origin: "community", repository: "git+https://github.com/us/port.git",
        upstreamRepository: "https://github.com/upstream/port", forkRepository: "https://github.com/us/port",
      }),
      marketPlugin("@acme/ours", { origin: "official", repository: "git+https://github.com/acme/ours.git" }),
      // 旧版服务端没给来源：不标来源，仓库照旧
      marketPlugin("@acme/plain", { repository: "https://github.com/acme/plain" }),
    ],
  });
  f.shell.openCapabilities({ tab: "plugins" });
  await f.render(h(CapabilityCenter));
  const text = () => f.el.textContent ?? "";
  const card = (name: string) =>
    [...f.el.querySelectorAll('[role="link"]')].find((node) => node.textContent?.includes(`${name} 中文`))?.textContent ?? "";
  expect(card("@acme/port")).toContain("社区");
  expect(card("@acme/ours")).toContain("官方");
  expect(card("@acme/plain")).not.toMatch(/社区|官方/);
  // 免责声明只在详情页
  expect(text()).not.toContain("社区开发或移植");

  await act(async () => f.cap.navigate({ tab: "plugins", id: "@acme/port" }));
  expect(text()).toContain("该插件由社区开发或移植，可能会出错。");
  expect(text()).toContain("原版仓库https://github.com/upstream/port");
  expect(text()).toContain("Fork 仓库https://github.com/us/port");
  expect(text()).not.toContain("仓库https://github.com/us/port.git");
  await click([...f.el.querySelectorAll("button")].find((b) => b.textContent === "https://github.com/upstream/port")!);
  expect(f.capabilities.openExternal).toHaveBeenCalledWith("https://github.com/upstream/port");
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(text()).toContain("This plugin is developed or ported by the community and may not work correctly.");
  expect(text()).toContain("Original repository");
  await act(async () => f.app.foundation.preferences.setLocale("zh-CN"));

  await act(async () => f.cap.navigate({ tab: "plugins", id: "@acme/ours" }));
  expect(text()).toContain("官方");
  expect(text()).not.toContain("社区开发或移植");
  expect(text()).toContain("仓库https://github.com/acme/ours");
  expect(text()).not.toContain("原版仓库");
  await act(async () => f.cap.navigate({ tab: "plugins", id: "@acme/plain" }));
  expect(text()).toContain("仓库https://github.com/acme/plain");
  expect(text()).not.toMatch(/社区|官方/);
});

it("插件详情的 README：读不到时可重试，没有时说明没有；未上架的已装插件读本机的；版本超过 5 个时折叠", async () => {
  const f = await fixture();
  const versions = ["1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.1.0", "1.0.0"].map((version) => marketVersion(version, { hasReadme: true }));
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [],
    plugins: [marketPlugin("@acme/many", { versions, targetVersion: "1.5.0" })],
  });
  vi.mocked(f.management.marketReadme).mockRejectedValueOnce(new PluginManagerError("readmeUnavailable"));
  f.shell.openCapabilities({ tab: "plugins", id: "@acme/many" });
  await f.render(h(CapabilityCenter));
  const text = () => f.el.textContent ?? "";
  await vi.waitFor(() => expect(text()).toContain("读取插件说明失败"));
  expect(text()).toContain("暂时取不到插件说明");
  vi.mocked(f.management.marketReadme).mockResolvedValueOnce("# 多个版本");
  await click([...f.el.querySelectorAll("button")].find((b) => b.textContent === "重试")!);
  await vi.waitFor(() => expect(f.el.querySelector("iframe")?.getAttribute("srcdoc")).toContain("多个版本"));
  expect(f.management.marketReadme).toHaveBeenLastCalledWith("@acme/many", "1.5.0");

  expect(text()).not.toContain("1.0.0");
  await click([...f.el.querySelectorAll("button")].find((b) => b.textContent === "显示全部 6 个版本")!);
  expect(text()).toContain("1.0.0");
  expect(text()).not.toContain("显示全部");

  // 按包名装的、市场上没有的插件：读本机包里的 README；本机也没有时说明没有
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "@acme/local", title: null, version: "0.1.0", description: null, enabled: true, problem: null, contractIssue: null, capabilities: null },
  ]);
  vi.mocked(f.management.installedReadme).mockResolvedValueOnce(null);
  await act(async () => f.cap.navigate({ tab: "plugins", id: "@acme/local" }));
  await vi.waitFor(() => expect(text()).toContain("这个插件没有提供说明。"));
  expect(f.management.installedReadme).toHaveBeenLastCalledWith("@acme/local");
});

it("下载源：读到宿主的设置才显示，切换当场保存，失败时提示并保持原来的选择", async () => {
  const f = await fixture();
  await f.render(h(PluginRegistryGroup));
  const option = (label: string) => [...f.el.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((input) => input.parentElement?.textContent === label)!;
  expect(option("npmmirror").checked).toBe(true);
  await act(async () => { option("npm 官方源").click(); });
  expect(f.management.setRegistry).toHaveBeenCalledWith("npmjs");
  expect(option("npm 官方源").checked).toBe(true);
  vi.mocked(f.management.setRegistry).mockRejectedValueOnce(new Error("disk full"));
  await act(async () => { option("npmmirror").click(); });
  expect(f.app.foundation.notices.store.getState().notice?.message).toBe("没有切换成功，请稍后重试");
  expect(option("npm 官方源").checked).toBe(true);
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Download source");
});

/** 「插件权限」的替身：授权与请求都在内存里，`push` 模拟宿主推来的请求。 */
function trustService(grants: PluginTrust["grants"] = []) {
  let current: PluginTrust = { grants, trustedHosts: [] };
  let push: (requests: GrantRequest[]) => void = () => {};
  const service: PluginTrustService = {
    read: vi.fn(async () => current),
    grant: vi.fn(async (plugin, capability) => (current = { ...current, grants: [...current.grants, { plugin, capability }] })),
    revokeGrant: vi.fn(async (plugin, capability, user) => (current = {
      ...current,
      grants: current.grants.filter((grant) => grant.plugin !== plugin || grant.capability !== capability || grant.user !== user),
    })),
    addTrustedHost: vi.fn(async () => current),
    removeTrustedHost: vi.fn(async () => current),
    watchGrantRequests: vi.fn((onRequests) => {
      push = onRequests;
      onRequests([]);
      return () => {};
    }),
    answerGrantRequest: vi.fn(async () => {}),
  };
  return { service, push: (requests: Parameters<typeof push>[0]) => push(requests) };
}

it("插件详情的「能力」：装着的列出声明与授权状态、可以撤销；旧版契约的标未声明；市场安装确认列出要装的版本声明的能力", async () => {
  const trust = trustService([{ plugin: "@acme/agent", capability: "approval.answer" }]);
  const f = await fixture({ pluginTrust: trust.service });
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "@acme/agent", title: null, version: "1.0.0", description: null, enabled: true, problem: null, contractIssue: null, capabilities: ["approval.answer", "tools.intercept", "permissions.full-access"] },
    { name: "@acme/legacy", title: null, version: "1.0.0", description: null, enabled: true, problem: null, contractIssue: null, capabilities: null },
  ]);
  vi.mocked(f.management.market).mockResolvedValue({
    categories: [],
    plugins: [marketPlugin("@acme/new", { versions: [marketVersion("1.0.0", { contract: "^2.3.0", capabilities: ["llm.rewrite"] })] })],
  });
  const text = () => f.el.textContent ?? "";
  f.shell.openCapabilities({ tab: "plugins", id: "@acme/agent" });
  await f.render(h(CapabilityCenter));
  await vi.waitFor(() => expect(text()).toContain("代为批准操作"));
  expect(text()).toContain("插件申请的敏感权限");
  // 按已知的顺序列出，每项带一句说明；危险的标状态：授权过的「已授权」能撤销，没授权的「需你允许」
  const rows = [...f.el.querySelectorAll("li")];
  expect(rows.map((row) => row.querySelector("p")?.textContent)).toEqual(["拦截工具调用", "切换为完全访问", "代为批准操作"]);
  expect(rows[0]!.textContent).toContain("在模型执行命令、读写文件等操作前进行检查");
  expect(rows[0]!.textContent).not.toContain("授权");
  expect(rows[1]!.textContent).toContain("需你允许");
  expect(rows[2]!.textContent).toContain("已授权");
  expect(text()).toContain("敏感权限仅涉及 FtAi 提供的接口。插件仍可访问你有权访问的全部文件与网络。");
  await click([...f.el.querySelectorAll("li button")].find((button) => button.textContent === "撤销授权")!);
  expect(trust.service.revokeGrant).toHaveBeenCalledExactlyOnceWith("@acme/agent", "approval.answer", undefined);

  await act(async () => f.shell.openCapabilities({ tab: "plugins", id: "@acme/legacy" }));
  expect(text()).toContain("该插件基于旧版插件契约开发，未申报所需权限");

  await act(async () => f.shell.openCapabilities({ tab: "plugins" }));
  const install = [...f.el.querySelectorAll("button")].find((b) => b.textContent === "安装")!;
  await click(install);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("相同的权限");
  expect(dialog.textContent).toContain("修改模型输出");
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Modify model output");
});

const fullAccess = (id: string, plugin: string, sessionId: string): GrantRequest => ({ id, plugin, capability: "permissions.full-access", sessionId });

it("切到完全访问的请求：一次弹一个，三个答复各交给宿主，关掉按拒绝", async () => {
  const trust = trustService();
  const f = await fixture({ pluginTrust: trust.service });
  f.app.pluginTrust!.connect();
  await f.render(h(GrantRequestPrompt));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => trust.push([fullAccess("r1", "@acme/agent", "s1"), fullAccess("r2", "@acme/other", "s2")]));
  const dialog = () => document.querySelector('[role="dialog"]');
  expect(dialog()?.textContent).toContain("插件 @acme/agent 请求将对话");
  expect(dialog()?.textContent).not.toContain("@acme/other");
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!;
  await click(button("仅允许本次"));
  expect(trust.service.answerGrantRequest).toHaveBeenLastCalledWith("r1", "once");
  await act(async () => trust.push([fullAccess("r2", "@acme/other", "s2")]));
  await click(button("始终允许此插件"));
  expect(trust.service.answerGrantRequest).toHaveBeenLastCalledWith("r2", "always");
  await act(async () => trust.push([fullAccess("r3", "@acme/agent", "s1")]));
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(trust.service.answerGrantRequest).toHaveBeenLastCalledWith("r3", "deny");
});

it("FTShare 令牌的请求写明以账号访问、消耗额度，与会话无关；双语即时切换", async () => {
  const trust = trustService();
  const f = await fixture({ pluginTrust: trust.service });
  f.app.pluginTrust!.connect();
  await f.render(h(GrantRequestPrompt));
  await act(async () => trust.push([{ id: "g1", plugin: "@acme/data", capability: "ftshare.token" }]));
  const dialog = () => document.querySelector('[role="dialog"]');
  expect(dialog()?.textContent).toContain("允许插件使用你的 FTShare 订阅？");
  expect(dialog()?.textContent).toContain("插件 @acme/data 请求以你的 FtAi 账号访问 FTShare 金融数据");
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(dialog()?.textContent).toContain("Allow this plugin to use your FTShare subscription?");
  const allow = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Always allow this plugin")!;
  await click(allow);
  expect(trust.service.answerGrantRequest).toHaveBeenLastCalledWith("g1", "always");
});

it("按用户记的授权只算当前用户的：详情页标状态、撤销时带上用户", async () => {
  const trust = trustService([
    { plugin: "@acme/data", capability: "ftshare.token", user: "someone-else" },
  ]);
  const f = await fixture({ pluginTrust: trust.service });
  const user = "u1";
  f.app.identity.setState({ account: { ...f.app.identity.getState().account!, user: { id: user, name: user, email: "" } } });
  vi.mocked(f.management.listPlugins).mockResolvedValue([
    { name: "@acme/data", title: null, version: "1.0.0", description: null, enabled: true, problem: null, contractIssue: null, capabilities: ["ftshare.token"] },
  ]);
  f.shell.openCapabilities({ tab: "plugins", id: "@acme/data" });
  await f.render(h(CapabilityCenter));
  const row = async () => {
    await vi.waitFor(() => expect(f.el.querySelector("li")?.textContent).toContain("使用你的 FTShare 订阅"));
    return f.el.querySelector("li")!;
  };
  // 别的用户给过的授权不算：仍是「需你允许」
  expect((await row()).textContent).toContain("需你允许");
  await act(async () => {
    vi.mocked(trust.service.read).mockResolvedValue({
      grants: [
        { plugin: "@acme/data", capability: "ftshare.token", user: "someone-else" },
        { plugin: "@acme/data", capability: "ftshare.token", user },
      ],
      trustedHosts: [],
    });
    await f.app.pluginTrust!.refresh();
  });
  expect((await row()).textContent).toContain("已授权");
  await click([...f.el.querySelectorAll("li button")].find((button) => button.textContent === "撤销授权")!);
  expect(trust.service.revokeGrant).toHaveBeenLastCalledWith("@acme/data", "ftshare.token", user);
});

it("审批卡：想代答、没授权的插件写明建议；选「批准，以后让它代答」时批准这一次并授权", async () => {
  const trust = trustService();
  const f = await fixture({ pluginTrust: trust.service });
  const approve = vi.spyOn(f.app.interactions, "approve").mockResolvedValue(undefined as never);
  const request = { type: "approval" as const, id: "a1", sessionId: "s1", kind: "toolCall" as const, toolName: "demo", suggestedBy: "@acme/answer" };
  await f.render(h(ApprovalCard, { request, globalKeyboardNavigation: false }));
  expect(f.el.textContent).toContain("插件 @acme/answer 建议批准");
  await openMenu(f.el.querySelector('button[aria-label="更多允许选项"]')!);
  await chooseMenuItem("批准，并允许 @acme/answer 今后代为批准");
  expect(trust.service.grant).toHaveBeenCalledExactlyOnceWith("@acme/answer", "approval.answer");
  expect(approve).toHaveBeenCalledExactlyOnceWith(request, "accept", undefined);
});

it("「更多」里的功能页可以固定到图标栏，右键入口移回「更多」；固定后入口按固定先后排在原有入口之后", async () => {
  const f = await fixture(),
    Page = () => h("p", null, "alpha page"),
    Icon = () => null,
    more = (label: string, order: number) => ({
      id: label.toLowerCase(),
      name: () => label,
      description: () => "",
      view: { component: Page, more: { label: () => label, icon: Icon, order }, toolbar: { title: () => label } },
    });
  f.registry.register(more("Alpha", 1), "alpha-client");
  f.registry.register(more("Beta", 2), "beta-client");
  f.features.start();
  await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell }));
  const t = f.app.foundation.messages.t,
    byLabel = (label: string) => f.el.querySelector(`[aria-label="${label}"]`) as HTMLElement | null,
    moreTrigger = () => byLabel(t("sidebar.moreFeatures"))!,
    railButton = () => byLabel("Alpha"),
    // 菜单内容门户到 body，不在 f.el 里
    menuLabels = () => [...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent ?? ""),
    menuItem = (label: string) => document.querySelector(`[role="menuitem"][aria-label="${label}"]`) as HTMLElement | null,
    pressEnter = async (element: Element) =>
      act(async () => {
        element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }),
    closeMenu = async () =>
      act(async () => {
        (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });

  // 一开始两个都在「更多」里，图标栏上没有 Alpha
  expect(railButton()).toBeNull();
  await openMenu(moreTrigger());
  expect(menuLabels().some((label) => label.includes("Alpha"))).toBe(true);
  expect(menuLabels().some((label) => label.includes("Beta"))).toBe(true);

  // 固定 Alpha：菜单里不再有它，图标栏上出现入口，Beta 还在菜单里
  await pressEnter(menuItem(t("sidebar.pinFeature", { name: "Alpha" }))!);
  expect(railButton()).not.toBeNull();
  await openMenu(moreTrigger());
  expect(menuLabels().some((label) => label.includes("Alpha"))).toBe(false);
  expect(menuLabels().some((label) => label.includes("Beta"))).toBe(true);
  await closeMenu();

  // 点固定入口打开功能页，入口高亮；「更多」不再高亮
  await click(railButton()!);
  expect(f.features.store.getState().view).toBe("feature:alpha");
  expect(railButton()!.getAttribute("aria-current")).toBe("page");
  expect(moreTrigger().getAttribute("aria-current")).toBeNull();

  // 右键固定入口移回「更多」：入口消失，Alpha 回到菜单；正在看的功能页不跳走
  await act(async () => {
    railButton()!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 0, clientY: 0 }));
    // 右键菜单晚一帧才打开（避免首帧画在旧锚点上），等这一帧再找菜单项。
    await new Promise(requestAnimationFrame);
  });
  const unpin = [...document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent?.includes(t("sidebar.unpinFromRail")));
  expect(unpin).toBeTruthy();
  await pressEnter(unpin!);
  expect(railButton()).toBeNull();
  expect(f.features.store.getState().view).toBe("feature:alpha");
  await closeMenu();
  await openMenu(moreTrigger());
  expect(menuLabels().some((label) => label.includes("Alpha"))).toBe(true);
});

it("市场托管已安装能力包在列表卡与详情页复用市场下发的图标，且精选标签可跨分类筛选", async () => {
  const f = await fixture();
  const marketIcon = "https://cdn.ft.tech/uploads/desktop-pack-market/icons/finance-motion-video.png";
  const installedPack = {
    ...testPack("finance-motion-video@market"),
    name: "finance-motion-video",
    namespace: "market",
    displayName: "财经动态视频",
    description: "基于真实财经数据生成动态视频",
    icon: undefined,
  };
  vi.mocked(f.capabilities.packs.list).mockResolvedValue([installedPack]);
  vi.mocked(f.capabilities.market).mockResolvedValue({
    categories: [
      { id: "productivity", name: { "zh-CN": "效率", "en-US": "Productivity" } },
      { id: "development", name: { "zh-CN": "研发协作", "en-US": "Development" } },
    ],
    packs: [
      {
        name: "finance-motion-video",
        locales: {
          "zh-CN": {
            displayName: "财经动态视频",
            description: "基于真实财经数据生成动态视频",
            tags: ["财经视频"],
          },
        },
        author: "FtAi Team",
        category: "productivity",
        icon: marketIcon,
        preinstalled: true,
        featured: true,
        versions: [
          {
            version: "1.0.0",
            source: { type: "npm", package: "@ftai-packs/finance-motion-video", integrity: "sha512-TEST" },
            capabilities: { skills: 1, mcpServers: 0, apps: 0, hooks: 0, mcpServerNames: [], hasStdioMcp: false },
            withdrawn: false,
            compatible: true,
          },
        ],
        status: "installed",
        managedByMarket: true,
        installedId: "finance-motion-video@market",
        installedScope: "market",
        installedVersion: "1.0.0",
        targetVersion: "1.0.0",
        installedWithdrawn: false,
      },
      {
        name: "github",
        locales: {
          "zh-CN": { displayName: "GitHub", description: "GitHub 仓库协作", tags: [] },
        },
        category: "development",
        preinstalled: false,
        featured: false,
        versions: [
          {
            version: "1.0.0",
            source: { type: "git", url: "https://example.com/github.git" },
            capabilities: { skills: 1, mcpServers: 1, apps: 0, hooks: 0, mcpServerNames: ["github"], hasStdioMcp: true },
            withdrawn: false,
            compatible: true,
          },
        ],
        status: "notInstalled",
        managedByMarket: false,
        installedId: null,
        installedScope: null,
        installedVersion: null,
        targetVersion: "1.0.0",
        installedWithdrawn: false,
      },
    ],
  });

  f.shell.openCapabilities({ tab: "packs" });
  await f.render(h(CapabilityCenter));
  await vi.waitFor(() => {
    const imgs = [...f.el.querySelectorAll<HTMLImageElement>('img[alt="finance-motion-video"]')];
    // 顶部已安装卡片 + 底部市场条目均展示市场图标
    expect(imgs.length).toBe(2);
    expect(imgs.every((img) => img.src === marketIcon)).toBe(true);
  });

  // 点击「精选」筛选，仅保留 featured 条目
  const featuredTab = [...f.el.querySelectorAll("button")].find(
    (btn) => btn.textContent?.includes("精选") && btn.textContent?.includes("1"),
  );
  expect(featuredTab).toBeTruthy();
  await click(featuredTab!);
  expect(f.el.textContent).not.toContain("GitHub 仓库协作");

  // 进入已安装能力包详情页，同样显示市场图标
  f.shell.openCapabilities({ tab: "packs", id: "finance-motion-video@market" });
  await vi.waitFor(() => {
    const detailImg = f.el.querySelector<HTMLImageElement>('img[alt="finance-motion-video"]');
    expect(detailImg?.src).toBe(marketIcon);
  });
});
