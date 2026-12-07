// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createApplication, type ApplicationServices } from "@/stores/react/application";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createFeatureRegistry } from "@/stores/react/features";
import { createShell } from "@/stores/react/shell";
import { capabilitiesFixture } from "./helpers/react-capabilities";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { ChatFeatures } from "@/components/react/chat/context";
import { CapabilityList } from "@/components/react/capabilities/Center";
import { McpStatusPanel } from "@/components/react/chat/McpStatusPanel";
import { PluginManagement } from "@/components/react/settings/PluginManagement";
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

it("能力中心详情页返回：从父列表进入时沿历史后退，从设置跨区直达时替换当前历史不乒乓", async () => {
  const f = await fixture();
  // 1) 从「设置 · 功能与插件」跨区直达插件详情：页内返回切到插件列表，之后点窗口栏后退应直接回到设置页，不跳回详情。
  f.shell.openSettings("features");
  f.shell.history.flush();
  f.shell.openCapabilities({ tab: "plugins", id: "demo-plugin" });
  f.shell.history.flush();
  f.shell.backFromCapabilityDetail({ tab: "plugins" });
  expect(f.shell.store.getState().coreView).toBe("capabilities");
  expect(f.cap.store.getState().location).toEqual({ tab: "plugins" });
  f.shell.history.back();
  expect(f.shell.store.getState().settingsOpen).toBe(true);
  expect(f.shell.store.getState().settingsId).toBe("features");

  // 2) 从插件列表正常进入插件详情：页内返回走历史退回一步，再点窗口栏后退回到之前的设置页，不重复压栈。
  f.shell.openCapabilities({ tab: "plugins" });
  f.shell.history.flush();
  f.cap.navigate({ tab: "plugins", id: "demo-plugin" });
  f.shell.history.flush();
  f.shell.backFromCapabilityDetail({ tab: "plugins" });
  expect(f.cap.store.getState().location).toEqual({ tab: "plugins" });
  f.shell.history.back();
  expect(f.shell.store.getState().settingsOpen).toBe(true);
  expect(f.shell.store.getState().settingsId).toBe("features");
});
