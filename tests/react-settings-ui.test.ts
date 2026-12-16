import { AccountGate } from "@/components/react/auth/AccountGate";
import { registerInternalSso } from "@/lib/internal-sso-registry";
import { registerManagedModelExtension } from "@/lib/managed-provider-registry";
// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { settingsFixture } from "./helpers/react-settings";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { createShell } from "@/stores/react/shell";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createFeatureRegistry } from "@/stores/react/features";
import { ModelsSettings } from "@/components/react/settings/ModelsSettings";
import { DataSourcesSettings } from "@/components/react/settings/DataSourcesSettings";
import { AccountSettings } from "@/components/react/settings/AccountSettings";
import { ImportSettings } from "@/components/react/settings/ImportSettings";
import { GeneralSettings } from "@/components/react/settings/GeneralSettings";
import { Blocks } from "@/components/react/chat/Blocks";
import { FeatureSlot } from "@/components/react/FeatureSlot";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function fixture() {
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
  const f = await settingsFixture(),
    registry = createFeatureRegistry(),
    features = createFeatureHost(registry, f.app),
    shell = createShell(f.app, features),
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
            { application: f.app },
            h(
              CoreMessagesProvider,
              { messages: f.app.foundation.messages },
              h(ShellProvider, { shell }, h(TooltipProvider, null, child)),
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
    f.app.dispose();
  });
  return { ...f, shell, features, el, render };
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) =>
      el.textContent?.trim() === name || el.getAttribute("aria-label") === name,
  )!;
it("直接挂载内部设置插槽仍受身份约束，撤权卸载正文", async () => {
  const f = await fixture(), rendered = vi.fn()
  await act(async () => {
    f.features.start()
    f.app.identity.setState({ account: { ...f.app.identity.getState().account!, internal: false } })
    f.features.registry.register({ id: 'private-settings', name: () => '', description: () => '',
      settings: { label: () => '', icon: () => null, component: () => { rendered(); return h('p', null, 'private slot proof') }, group: 'integrations', order: 1, internal: true },
    })
  })
  await f.render(h(FeatureSlot, { host: f.features, kind: 'settings', featureId: 'private-settings' }))
  expect(rendered).not.toHaveBeenCalled()
  await act(async () => f.app.identity.setState({ account: { ...f.app.identity.getState().account!, internal: true } }))
  expect(f.el.textContent).toContain('private slot proof')
  await act(async () => f.app.identity.setState({ account: null }))
  expect(f.el.textContent).not.toContain('private slot proof')
})
async function click(name: string) {
  expect(button(name), name).toBeTruthy();
  await act(async () => button(name).click());
}
it("自定义服务的名称与请求头收在高级选项里：默认收起，存了请求头的打开时展开", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages,
    labels = () =>
      [...f.el.querySelectorAll("input")].map((el) => el.getAttribute("aria-label") ?? el.labels?.[0]?.textContent ?? null);
  await act(async () => f.shell.openSettings("models"));
  await f.render(h(ModelsSettings));
  await act(async () => f.shell.setSettingsDetail("__new__:custom"));
  const toggle = button(t("settings.providers.editor.advanced"))!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(labels()).not.toContain(t("settings.providers.editor.name"));
  expect(f.el.textContent).not.toContain(t("settings.providers.editor.headers"));
  await click(t("settings.providers.editor.advanced"));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(labels()).toContain(t("settings.providers.editor.name"));
  expect(f.el.textContent).toContain(t("settings.providers.editor.headers"));
  // 存了请求头的服务：打开就是展开的
  await act(async () =>
    f.app.identity.setState({
      customProviders: [
        {
          id: "gw",
          displayName: "Gateway",
          endpoints: [{ api: "openai-completions", baseUrl: "https://gw.test/v1" }],
          apiKeyConfigured: true,
          keyless: false,
          models: [{ id: "m1", api: "openai-completions" }],
          headers: { "X-Title": "FtAi" },
        },
      ],
    }),
  );
  await act(async () => f.shell.setSettingsDetail("gw"));
  expect(
    button(t("settings.providers.editor.advanced"))?.getAttribute("aria-expanded"),
  ).toBe("true");
});
it("编辑已接入的 OpenRouter 时点添加模型自动拉取目录、支持勾选新增与手动添加自定义 ID", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages;
  const openrouter = {
    id: "or",
    displayName: "OpenRouter",
    endpoints: [
      { api: "openai-completions" as const, baseUrl: "https://openrouter.ai/api/v1" },
      { api: "openai-responses" as const, baseUrl: "https://openrouter.ai/api/v1" },
      { api: "anthropic-messages" as const, baseUrl: "https://openrouter.ai/api" },
    ],
    apiKeyConfigured: true,
    keyless: false,
    models: [
      {
        id: "~anthropic/claude-opus-latest",
        name: "Anthropic: Claude Opus Latest",
        api: "anthropic-messages" as const,
      },
    ],
    headers: {},
  };
  vi.mocked(f.models.provider.listCustomProviders).mockResolvedValue([openrouter]);
  vi.mocked(f.models.provider.discoverModels).mockResolvedValue([
    {
      id: "~anthropic/claude-opus-latest",
      name: "Anthropic: Claude Opus Latest",
    },
    {
      id: "google/gemini-2.5-pro",
      name: "Google: Gemini 2.5 Pro",
      contextWindow: 1000000,
    },
  ]);
  await act(async () => {
    f.app.identity.setState({ customProviders: [openrouter] });
    f.shell.openSettings("models");
    f.shell.setSettingsDetail("or");
  });
  await f.render(h(ModelsSettings));
  await click(t("settings.providers.editor.addModel"));
  expect(document.body.textContent).toContain("Google: Gemini 2.5 Pro");
  // 目录里每个模型是一行「复选框 + 名称」的 label，点整行即勾选
  const geminiRow = [...document.querySelectorAll<HTMLLabelElement>("label")].find(
    (el) => el.textContent?.includes("Google: Gemini 2.5 Pro"),
  )!;
  expect(geminiRow).toBeTruthy();
  await act(async () => geminiRow.click());
  expect(
    f.app.modelsSettings!.store.getState().editor?.models.map((item) => item.id),
  ).toEqual(["~anthropic/claude-opus-latest", "google/gemini-2.5-pro"]);
  await click(t("settings.providers.picker.addManual"));
  expect(
    f.app.modelsSettings!.store.getState().editor?.models[0],
  ).toMatchObject({ id: "", expanded: true });
  // 新建 OpenRouter 验证并获取模型后不默认预选，直接弹出目录挑选框
  await act(async () => f.shell.setSettingsDetail("__new__:openrouter"));
  await act(async () =>
    f.app.modelsSettings!.update({ apiKey: "not-a-real-key" }),
  );
  await click(t("settings.providers.discovery.validate"));
  expect(f.app.modelsSettings!.store.getState().editor?.models).toEqual([]);
  expect(document.body.textContent).toContain(t("settings.providers.picker.title"));
  expect(document.body.textContent).toContain("Google: Gemini 2.5 Pro");
});
it("FTShare 数据源详情在已登录且未手填时提示自动使用账号 Key，配置自定义值后提示覆盖", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages;
  vi.mocked(f.services.composer.data.list).mockResolvedValue([
    {
      id: "ftshare",
      version: "1.2.0",
      protocolVersion: 1,
      supported: true,
      locales: { "zh-CN": { name: "FTShare", description: "金融数据" } },
      auth: { type: "headers", names: ["FTSHARE_API_KEY"], optional: true },
      visibility: "public",
      categories: [],
      topLevelItemCount: 1,
      totalItemCount: 1,
    },
  ]);
  vi.mocked(f.data.credentials.status).mockResolvedValue({
    sourceId: "ftshare",
    configuredFields: [],
  });
  vi.mocked(f.data.credentials.set).mockResolvedValue({
    sourceId: "ftshare",
    configuredFields: ["FTSHARE_API_KEY"],
  });
  vi.mocked(f.data.credentials.clear).mockResolvedValue({
    sourceId: "ftshare",
    configuredFields: [],
  });
  await act(async () => {
    f.shell.openSettings("dataSources");
    f.shell.setSettingsDetail("ftshare");
  });
  await f.render(h(DataSourcesSettings));
  expect(f.el.textContent).toContain(
    t("settings.dataSources.credentials.descriptionFtshareAccount"),
  );
  expect(f.el.textContent).toContain(
    t("settings.dataSources.credentials.usingAccountKey"),
  );
  const input = [...f.el.querySelectorAll<HTMLInputElement>("input")].find(
    (el) => (el.getAttribute("aria-label") ?? el.labels?.[0]?.textContent) === "FTSHARE_API_KEY",
  );
  expect(input?.placeholder).toBe(
    t("settings.dataSources.credentials.placeholderAccountKey"),
  );

  // 手动保存自定义 Key 后提示覆盖默认账号 Key；清除后恢复跟随账号 Key
  await act(async () => {
    await f.app.dataSourcesSettings!.credentials("ftshare", {
      FTSHARE_API_KEY: "custom-key",
    });
  });
  expect(f.el.textContent).toContain(
    t("settings.dataSources.credentials.configuredOverridingAccountKey"),
  );
  await act(async () => {
    await f.app.dataSourcesSettings!.credentials("ftshare", null);
  });
  expect(f.el.textContent).toContain(
    t("settings.dataSources.credentials.usingAccountKey"),
  );

  // 退出登录后不再提示使用账号 Key，回落到免费额度提示
  await act(async () =>
    f.app.identity.setState({
      account: { ...f.app.identity.getState().account!, user: null },
    }),
  );
  expect(f.el.textContent).toContain(
    t("settings.dataSources.credentials.missingOptional"),
  );
  expect(input?.placeholder).toBe(
    t("settings.dataSources.credentials.placeholderEmpty"),
  );
});
it("额度合进账户页：登录后同页显示，未登录不读额度、只留账户行的登录入口", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages;
  await f.render(h(AccountSettings));
  expect(f.el.textContent).toContain(t("settings.account.management"));
  expect(f.el.textContent).toContain(t("settings.quota.current.title"));
  const calls = vi.mocked(f.personal.quota).mock.calls.length;
  await act(async () =>
    f.app.identity.setState({
      account: { ...f.app.identity.getState().account!, user: null },
    }),
  );
  expect(f.el.textContent).not.toContain(t("settings.quota.current.title"));
  expect(f.el.textContent).toContain(t("settings.account.signIn"));
  expect(vi.mocked(f.personal.quota).mock.calls).toHaveLength(calls);
});
it("账户页的企业 SSO 区块通过注册槽位注入，仅对内部用户渲染", async () => {
  const f = await fixture();
  await f.render(h(AccountSettings));
  expect(f.el.textContent).not.toContain("Enterprise SSO Slot");
  const unregister = registerInternalSso({
    status: async () => ({ connected: true, username: "alice" }),
    origins: async () => ["https://intranet.example"],
    setOrigins: async (origins) => origins,
    connect: async () => ({ connected: true }),
    cancel: async () => {},
    disconnect: async () => ({ connected: false }),
    AccountSection: ({ status }) =>
      h("section", null, `Enterprise SSO Slot:${status.connected ? "on" : "off"}`),
  });
  try {
    await act(async () => {
      f.app.identity.setState({
        account: { ...f.app.identity.getState().account!, internal: true },
      });
    });
    expect(f.el.textContent).toContain("Enterprise SSO Slot");
    await act(async () => {
      f.app.identity.setState({
        account: { ...f.app.identity.getState().account!, internal: false },
      });
    });
    expect(f.el.textContent).not.toContain("Enterprise SSO Slot");
  } finally {
    unregister();
  }
});
it("旧版数据说明用途和下线安排，导入完成后的操作是重新检查", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages,
    controller = f.app.importSettings!;
  await act(async () =>
    controller.store.setState({ status: { state: "finished", steps: [] } }),
  );
  await f.render(h(ImportSettings));
  expect(f.el.textContent).toContain(t("settings.import.sunset.title"));
  expect(button(t("settings.import.status.recheck"))).toBeDefined();
  await act(async () =>
    controller.store.setState({ status: { state: "stopped", steps: [] } }),
  );
  expect(button(t("settings.import.status.retry"))).toBeDefined();
  expect(button(t("settings.import.status.recheck"))).toBeUndefined();
});
it("引导页接管展示且隐藏工作区焦点，发起登录失败回到同一引导页", async () => {
  const f = await fixture();
  await act(async () => {
    f.events.account.emit({
      user: null,
      internal: false,
      signIn: null,
      modelsFailure: null,
    });
    f.app.accountFlow!.logout();
  });
  await f.render(h(AccountGate, null, h("button", null, "Workspace proof")));
  expect(document.querySelector("[data-account-view=onboarding]")).toBeTruthy();
  expect(f.el.querySelector("[aria-hidden=true][inert]")).toBeTruthy();
  vi.mocked(f.personal.auth.startSignIn).mockRejectedValueOnce(
    new Error("offline"),
  );
  await click(f.app.foundation.messages.t("onboarding.getStarted"));
  expect(f.el.textContent).toContain(
    f.app.foundation.messages.t("onboarding.openFailed"),
  );
  expect(f.personal.auth.startSignIn).toHaveBeenCalledOnce();
});
it("托管模型扩展补充授权门禁：扩展可调用 SSO 并在授权完成后放行进入主界面", async () => {
  let authorized = false;
  const listeners = new Set<() => void>();
  const unregister = registerManagedModelExtension({
    providerId: "managed-ext",
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isApplicable: (account) => account.signedIn && account.internal,
    isReady: () => true,
    isAuthorized: () => authorized,
    PostAuthGate: ({ onContinue, sso }) =>
      h(
        "button",
        {
          className: "window-no-drag",
          onClick: async () => {
            authorized = true;
            for (const listener of listeners) listener();
            if (sso.available) await sso.connect();
            onContinue();
          },
        },
        "Authorize extension",
      ),
  });
  try {
    const f = await fixture();
    await act(async () =>
      f.events.account.emit({
        user: { id: "user", name: "User", email: "user@test", activeCompanyId: "0" },
        internal: true,
        signIn: null,
        modelsFailure: null,
      }),
    );
    await f.render(h(AccountGate, null, h("main")));
    expect(f.app.accountFlow!.store.getState().view).toBe("authorize-extension");
    await click("Authorize extension");
    expect(f.personal.sso.connect).toHaveBeenCalledOnce();
    expect(f.app.accountFlow!.store.getState().view).toBe("app");
  } finally {
    unregister();
  }
});

it("通用设置中的调试模式开关控制执行轨迹的精简合并与原始详情展开", async () => {
  const f = await fixture();
  const { t } = f.app.foundation.messages;

  await f.render(h(GeneralSettings));
  const debugSwitch = button(t("settings.general.debugMode.title"));
  expect(debugSwitch).toBeTruthy();
  expect(debugSwitch.getAttribute("aria-checked")).toBe("false");
  expect(f.app.foundation.preferences.store.getState().debugMode).toBe(false);

  const blocks = [
    {
      type: "tool" as const,
      item: {
        type: "toolCall" as const,
        id: "ts-1",
        tool: "tool_search",
        arguments: { query: "select:computer_hover" },
        status: "completed" as const,
        output: null,
        error: null,
        durationMs: null,
      },
    },
    {
      type: "tool" as const,
      item: {
        type: "toolCall" as const,
        id: "cu-1",
        tool: "computer_get_app_state",
        displayTitle: "读取当前窗口",
        arguments: {},
        status: "completed" as const,
        output: null,
        error: null,
        durationMs: null,
      },
    },
    {
      type: "tool" as const,
      item: {
        type: "toolCall" as const,
        id: "img-1",
        tool: "read_image",
        arguments: { file_path: "../../AppData/Local/Temp/ftai-cu-dev-screenshots/window-1-0.jpg" },
        status: "completed" as const,
        output: null,
        error: null,
        durationMs: null,
      },
    },
    {
      type: "tool" as const,
      item: {
        type: "toolCall" as const,
        id: "cu-2",
        tool: "computer_hover",
        displayTitle: "悬停 Files 按钮",
        arguments: {},
        status: "completed" as const,
        output: null,
        error: null,
        durationMs: null,
      },
    },
    {
      type: "tool" as const,
      item: {
        type: "toolCall" as const,
        id: "cu-3",
        tool: "computer_hover",
        displayTitle: "悬停 Terminal",
        arguments: {},
        status: "completed" as const,
        output: null,
        error: null,
        durationMs: null,
      },
    },
  ];

  // 普通模式：合并为单条「已操控电脑 · 3 步」，隐藏 tool_search 与临时截图路径
  await f.render(h("div", null, h(GeneralSettings), h(Blocks, { blocks })));
  expect(f.el.textContent).toContain(t("chat.tool.computer.used"));
  expect(f.el.textContent).not.toContain("tool_search");
  expect(f.el.textContent).not.toContain("ftai-cu-dev-screenshots");

  // 展开电脑操控子组后，连续 2 次悬停合并为一条
  const cuTrigger = f.el.querySelector<HTMLButtonElement>("[data-computer-group] > button")!;
  await act(async () => cuTrigger.click());
  expect(f.el.textContent).toContain("读取当前窗口");
  expect(f.el.querySelector("[data-merged-tools]")).toBeTruthy();

  // 打开调试模式：立即默认展开并展示全部原始工具细节（含 tool_search 与临时截图路径）
  await click(t("settings.general.debugMode.title"));
  expect(f.app.foundation.preferences.store.getState().debugMode).toBe(true);
  expect(f.el.textContent).toContain("tool_search");
  expect(f.el.textContent).toContain("ftai-cu-dev-screenshots");
  expect(f.el.querySelector("[data-computer-group]")).toBeNull();
  expect(f.el.querySelector("[data-merged-tools]")).toBeNull();
});
