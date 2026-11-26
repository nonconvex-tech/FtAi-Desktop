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
import { GeneralSettings } from "@/components/react/settings/GeneralSettings";
import { PersonalizationSettings } from "@/components/react/settings/PersonalizationSettings";
import { KeybindingsSettings } from "@/components/react/settings/KeybindingsSettings";
import { ModelsSettings } from "@/components/react/settings/ModelsSettings";
import { DataSourcesSettings } from "@/components/react/settings/DataSourcesSettings";
import { AccountDialogs } from "@/components/react/settings/AccountMenu";
import { ArchivedSettings } from "@/components/react/settings/ArchivedSettings";
import { AccountSettings } from "@/components/react/settings/AccountSettings";
import { ImportSettings } from "@/components/react/settings/ImportSettings";
import { SettingsBreadcrumbs } from "@/components/react/settings/SettingsBreadcrumbs";
import { settingsPages } from "@/components/react/settings/settings-pages";
import { FeatureSlot } from "@/components/react/FeatureSlot";
import { deferred } from "./helpers/react-application";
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
async function input(label: string, value: string) {
  const node = [...document.querySelectorAll<HTMLInputElement>("input")].find(
    (el) => el.getAttribute("aria-label") === label,
  )!;
  expect(node, label).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("常规设置与聊天共用偏好，许可从属视图切页复位，中英文即时变化", async () => {
  const f = await fixture();
  await act(async () => f.shell.openSettings("general"));
  await f.render(h(GeneralSettings));
  expect(f.el.querySelectorAll("[role=switch]")).toHaveLength(2);
  expect([...f.el.querySelectorAll("h3")].map((el) => el.textContent)).toEqual(
    ["appearanceGroup", "conversationGroup", "aboutGroup"].map((key) =>
      f.app.foundation.messages.t(`settings.general.${key}`),
    ),
  );
  await click(
    f.app.foundation.messages.t("settings.general.contextUsage.title"),
  );
  expect(f.app.composer.store.getState().showContextUsage).toBe(true);
  await act(async () =>
    f.el
      .querySelector<HTMLInputElement>("input[type=radio][value=steer]")!
      .click(),
  );
  expect(f.app.workspace.store.getState().queueModeEnabled).toBe(false);
  await click("查看");
  expect(f.el.querySelector("pre")?.textContent).toContain(
    "Mozilla Public License",
  );
  expect(f.shell.store.getState().settingsDetail).toBe("licenses");
  await act(async () => f.shell.openSettings("keybindings"));
  await act(async () => f.shell.openSettings("general"));
  expect(f.shell.store.getState().settingsDetail).toBeNull();
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Translucent sidebar");
  expect(document.documentElement.lang).toBe("en-US");
});
it("录制阻止全局快捷键，拒绝冲突和无修饰键，离页恢复分发", async () => {
  const f = await fixture();
  await f.render(h(KeybindingsSettings));
  const recorder = f.el.querySelector<HTMLButtonElement>(
    '[data-keybinding-recorder="newChat"]',
  )!;
  await act(async () => recorder.click());
  expect(f.app.foundation.keybindings.store.getState().recording).toBe(true);
  await act(async () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "b",
        code: "KeyB",
        ctrlKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(f.el.textContent).toContain("冲突");
  await act(async () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(f.app.foundation.keybindings.store.getState().overrides.newChat).toBe(
    "alt+shift+z",
  );
  expect(f.app.foundation.keybindings.store.getState().recording).toBe(false);
  await act(async () => recorder.click());
  await f.render(h("div"));
  expect(f.app.foundation.keybindings.store.getState().recording).toBe(false);
});
it("供应商表单提交期间禁用重复保存，切走后回包不抢页面", async () => {
  const f = await fixture();
  await act(async () => f.shell.openSettings("models"));
  await f.render(h(ModelsSettings));
  await act(async () => f.shell.setSettingsDetail("__new__:custom"));
  await click("高级选项");
  await input("名称", "Proof");
  await input(
    f.app.foundation.messages.t("settings.providers.editor.endpointUrl", { index: 1 }),
    "https://proof.test",
  );
  await input("API Key", "not-real");
  await click("添加模型");
  await input(
    f.app.foundation.messages.t("settings.providers.editor.modelIdHeader"),
    "proof-model",
  );
  const save = deferred<string>();
  vi.mocked(f.models.provider.saveCustomProvider).mockReturnValueOnce(
    save.promise,
  );
  await click("保存");
  expect(
    vi.mocked(f.models.provider.saveCustomProvider),
  ).toHaveBeenCalledOnce();
  expect(
    button(f.app.foundation.messages.t("settings.providers.editor.saving"))
      ?.disabled,
  ).toBe(true);
  await act(async () => f.shell.openSettings("general"));
  await f.render(h(GeneralSettings));
  await act(async () => save.resolve("custom"));
  expect(f.shell.store.getState().settingsId).toBe("general");
  expect(f.el.textContent).toContain("常规");
});
it("自定义服务每种协议一个地址；有两个地址时模型行上要选协议", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages,
    label = (key: string, params?: Record<string, unknown>) =>
      t(`settings.providers.editor.${key}`, params),
    find = (aria: string) =>
      f.el.querySelector<HTMLButtonElement>(`[aria-label="${aria}"]`);
  await act(async () => f.shell.openSettings("models"));
  await f.render(h(ModelsSettings));
  await act(async () => f.shell.setSettingsDetail("__new__:custom"));
  // 只有一个地址时不能删，模型也不露出协议
  expect(find(label("removeEndpoint", { index: 1 }))?.disabled).toBe(true);
  await click("添加模型");
  expect(find(label("modelProtocolLabel"))).toBeNull();
  // 加的地址取还没用上的协议，模型行上出现协议下拉
  await click(label("addEndpoint"));
  expect(find(label("endpointUrl", { index: 2 }))).toBeTruthy();
  expect(find(label("endpointProtocol", { index: 2 }))?.textContent).toContain("Responses");
  expect(find(label("modelProtocolLabel"))?.textContent).toContain("Chat Completions");
  // 四种协议都有地址后不能再加
  await click(label("addEndpoint"));
  expect(find(label("endpointProtocol", { index: 3 }))?.textContent).toContain("Anthropic Messages");
  await click(label("addEndpoint"));
  expect(find(label("endpointProtocol", { index: 4 }))?.textContent).toContain("Gemini API");
  expect(button(label("addEndpoint"))).toBeFalsy();
});
it("自定义服务的名称与请求头收在高级选项里：默认收起，存了请求头的打开时展开", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages,
    labels = () =>
      [...f.el.querySelectorAll("input")].map((el) => el.getAttribute("aria-label"));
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
it("模型页只列可添加的服务商；预设表单只要 API Key", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages;
  await act(async () => f.shell.openSettings("models"));
  await f.render(h(ModelsSettings));
  const text = () => f.el.textContent ?? "";
  expect(text()).toContain(t("settings.providers.catalog.title"));
  expect(text()).toContain("OpenRouter");
  expect(text()).toContain(t("settings.providers.catalog.customTitle"));
  await click("DeepSeek" + t("settings.providers.presets.deepseek.description"));
  expect(f.shell.store.getState().settingsDetail).toBe("__new__:deepseek");
  expect(text()).toContain(t("settings.providers.editor.addPresetTitle", { name: "DeepSeek" }));
  // 说明只写请求发往的域名
  expect(text()).toContain(t("settings.providers.editor.presetEndpoint", { url: "api.deepseek.com" }));
  const labels = [...f.el.querySelectorAll("input")].map((el) => el.getAttribute("aria-label"));
  expect(labels).toContain(t("settings.providers.editor.apiKey"));
  expect(labels).not.toContain(t("settings.providers.editor.apiBaseUrl"));
  expect(labels).not.toContain(t("settings.providers.editor.name"));
  await click(t("settings.providers.editor.getApiKey"));
  expect(f.models.openExternal).toHaveBeenCalledWith("https://platform.deepseek.com/api_keys");
  // 已接入的服务商从可添加清单里拿掉
  await act(async () => f.shell.setSettingsDetail(null));
  await act(async () =>
    f.app.identity.setState({
      customProviders: [
        {
          id: "custom-ds",
          displayName: "DeepSeek",
          endpoints: [{ api: "openai-completions", baseUrl: "https://api.deepseek.com" }],
          apiKeyConfigured: true,
          keyless: false,
          models: [{ id: "deepseek-v4-flash" }],
        },
      ],
    }),
  );
  expect(text()).toContain(t("settings.providers.listTitle"));
  expect(
    [...f.el.querySelectorAll("button")].some((el) =>
      el.textContent?.includes(t("settings.providers.presets.deepseek.description")),
    ),
  ).toBe(false);
});
it("本机服务的预设表单露出地址与选填的 Key，没有获取 Key 的链接；不用 key 的服务不提示缺 Key", async () => {
  const f = await fixture(),
    { t } = f.app.foundation.messages;
  await act(async () => f.shell.openSettings("models"));
  await f.render(h(ModelsSettings));
  const text = () => f.el.textContent ?? "";
  await click("Ollama" + t("settings.providers.presets.ollama.description"));
  expect(f.shell.store.getState().settingsDetail).toBe("__new__:ollama");
  const url = f.el.querySelector<HTMLInputElement>(
    `input[aria-label="${t("settings.providers.editor.apiBaseUrl")}"]`,
  );
  expect(url?.value).toBe("http://localhost:11434/v1");
  const labels = [...f.el.querySelectorAll("input")].map((el) => el.getAttribute("aria-label"));
  expect(labels).toContain(t("settings.providers.editor.apiKey"));
  expect(labels).not.toContain(t("settings.providers.editor.name"));
  expect(text()).toContain(t("settings.providers.editor.apiKeyOptionalHint"));
  expect(text()).not.toContain(t("settings.providers.editor.getApiKey"));
  await act(async () => f.shell.setSettingsDetail(null));
  await act(async () =>
    f.app.identity.setState({
      customProviders: [
        {
          id: "custom-ol",
          displayName: "Ollama",
          endpoints: [{ api: "openai-completions", baseUrl: "http://localhost:11434/v1" }],
          apiKeyConfigured: false,
          keyless: true,
          models: [{ id: "qwen3:8b" }],
        },
      ],
    }),
  );
  expect(text()).toContain(t("settings.providers.listTitle"));
  expect(text()).not.toContain(t("settings.providers.apiKeyMissing"));
});
it("数据源市场列出宿主给的条目，安装按源 id 交给宿主，没有私有市场入口", async () => {
  const f = await fixture();
  vi.mocked(f.data.data.getDataSourceMarket).mockResolvedValue({
    sources: [
      {
        id: "proof",
        package: "@ftai-data-sources/proof",
        versions: [
          {
            version: "1.0.0",
            integrity: "sha512-x",
            protocolVersion: 1,
            visibility: "public",
            locales: { "zh-CN": { name: "演示源", description: "说明" } },
            withdrawn: false,
            compatible: true,
          },
        ],
        status: "notInstalled",
        installedVersion: null,
        targetVersion: "1.0.0",
        installedWithdrawn: false,
      },
    ],
  });
  await act(async () => f.shell.openSettings("dataSources"));
  await f.render(h(DataSourcesSettings));
  await click("浏览数据源市场");
  expect(document.body.textContent).toContain("演示源");
  expect(button("添加私有市场")).toBeFalsy();
  await click("安装");
  expect(f.data.data.installDataSource).toHaveBeenCalledWith("proof");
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
  const input = f.el.querySelector<HTMLInputElement>(
    'input[aria-label="FTSHARE_API_KEY"]',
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
it("配额支持失败重试、金额与账本时区格式，切换主体清掉上次用量", async () => {
  const f = await fixture();
  vi.mocked(f.personal.quota).mockRejectedValueOnce(new Error("offline"));
  await f.render(h(AccountSettings));
  // StrictMode 第二次 setup 会重新读取，第一份失败不会盖掉接手的成功结果。
  expect(f.el.textContent).toContain("75.00");
  expect(
    f.el.querySelector("[role=meter]")?.getAttribute("aria-valuenow"),
  ).toBe("75");
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(f.el.textContent).toContain("Current cycle");
  f.personal.quota = vi.fn(async () => {
    throw new Error("offline");
  });
  await click("Refresh");
  expect(f.el.textContent).toContain("Try again");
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
it("面包屑说得出子视图的名字，已注册托管模型扩展详情页不显示成编辑", async () => {
  const unregister = registerManagedModelExtension({
    providerId: "managed-ext",
    subscribe: () => () => {},
    isApplicable: () => true,
    isReady: () => true,
    isAuthorized: () => true,
    settings: {
      primaryDetailId: "__managed_status__",
      detailIds: ["__managed_status__", "managed-ext"],
      shouldShowRow: () => true,
      detailTitle: () => "Managed Model Service",
      SummaryRow: () => null,
      DetailView: () => null,
    },
  });
  try {
    const f = await fixture(),
      { t } = f.app.foundation.messages;
    await f.render(h(SettingsBreadcrumbs, { label: "parent" }));
    async function crumb(id: string, detail: string) {
      await act(async () => {
        f.shell.openSettings(id);
        f.shell.setSettingsDetail(detail);
      });
      return f.el.textContent;
    }
    expect(await crumb("models", "__managed_status__")).toContain(
      "Managed Model Service",
    );
    expect(await crumb("models", "__new__:custom")).toContain(
      t("settings.newProvider"),
    );
    expect(await crumb("models", "custom")).toContain(t("settings.editProvider"));
    expect(await crumb("general", "licenses")).toContain(
      t("settings.licenses.title"),
    );
    expect(await crumb("general", "unknown")).toBe(
      `${t("settings.title")}/parent`,
    );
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
it("主体单选和确认禁用符合当前身份，关闭弹窗保留当前主体", async () => {
  const f = await fixture();
  await f.render(h(AccountDialogs));
  await act(async () => f.app.personalSettings!.openSwitch());
  expect(document.querySelectorAll("[role=radio]")).toHaveLength(2);
  expect(button("切换")?.disabled).toBe(true);
  const radio = document.querySelectorAll<HTMLButtonElement>("[role=radio]")[1];
  await act(async () => radio.click());
  expect(button("切换")?.disabled).toBe(false);
  await click("取消");
  expect(f.personal.auth.switchCompany).not.toHaveBeenCalled();
});
it("归档筛选与恢复共用会话操作，不清当前草稿，恢复后不抢当前会话", async () => {
  const f = await fixture();
  f.app.workspace.selectSession("b");
  f.app.workspace.updateLocal("b", { draft: "keep" });
  await act(async () => f.shell.openSettings("archivedProjects"));
  await f.render(h(ArchivedSettings));
  // 工具条先排序、后项目筛选，都是下拉菜单触发按钮；分组标题后带对话数量。
  const triggers = [
    ...f.el.querySelectorAll<HTMLButtonElement>("button[aria-haspopup=menu]"),
  ].map((el) => el.getAttribute("aria-label"));
  expect(triggers).toEqual([
    f.app.foundation.messages.t("settings.archivedProjects.sortLabel"),
    f.app.foundation.messages.t("settings.archivedProjects.projectFilterLabel"),
  ]);
  expect(f.el.querySelector("select")).toBeNull();
  expect(f.el.textContent).toContain(
    f.app.foundation.messages.t(
      "settings.archivedProjects.conversationCount",
      { count: 1 },
      1,
    ),
  );
  await input(
    f.app.foundation.messages.t("settings.archivedProjects.searchLabel"),
    "missing",
  );
  expect(f.el.textContent).toContain(
    f.app.foundation.messages.t("settings.archivedProjects.noMatches"),
  );
  await input(
    f.app.foundation.messages.t("settings.archivedProjects.searchLabel"),
    "",
  );
  await click(f.app.foundation.messages.t("settings.archivedProjects.restore"));
  expect(f.services.session.unarchive).toHaveBeenCalledWith("a");
  expect(f.app.workspace.drafts.get("b").draft).toBe("keep");
  expect(f.app.workspace.store.getState().currentSessionId).toBe("b");
});
it("个性化页改回复风格与新对话的联网默认值，自动记忆开关在这里，个人指令在子视图里保存", async () => {
  const f = await fixture(),
    t = f.app.foundation.messages.t;
  await act(async () => f.shell.openSettings("personalization"));
  await f.render(h(PersonalizationSettings));
  // 自动记忆、定期整理记忆（开启自动记忆时展示）与新对话联网搜索三个开关
  expect(f.el.querySelectorAll("[role=switch]")).toHaveLength(3);
  expect(button(t("settings.personalization.memory.auto.title"))).toBeTruthy();
  expect(button(t("settings.personalization.memory.autoConsolidate.title"))).toBeTruthy();
  // 亲切在下拉里选「更多」：整份交给宿主
  const trigger = f.el.querySelector<HTMLButtonElement>(
    `[role="combobox"][aria-label="${t("settings.personalization.style.warmth.title")}"]`,
  )!;
  expect(trigger.textContent).toBe(t("settings.personalization.style.levels.default"));
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  const more = [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')].find(
    (node) => node.textContent === t("settings.personalization.style.levels.more"),
  )!;
  await act(async () => more.click());
  expect(f.personalization.personalization.set).toHaveBeenCalledWith(
    expect.objectContaining({ warmth: "more", baseStyle: "default" }),
  );
  await click(t("settings.personalization.webSearch.title"));
  expect(f.app.workspace.store.getState().defaultWebSearch).toBe(false);

  await click(t("settings.personalization.instructions.edit"));
  expect(f.shell.store.getState().settingsDetail).toBe("instructions");
  const editor = f.el.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "先给结论");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(f.el.textContent).toContain("4 / 8,000");
  await click(t("settings.personalization.instructions.save"));
  expect(f.personalization.personalization.setInstructions).toHaveBeenCalledWith("先给结论");
  // 换页再回来：子视图复位
  await act(async () => f.shell.openSettings("general"));
  await act(async () => f.shell.openSettings("personalization"));
  expect(f.shell.store.getState().settingsDetail).toBeNull();
});
it("设置表的分组、可用性和历史回退同源，没有导入结果时隐藏旧版数据", async () => {
  const f = await fixture(),
    groups = settingsPages(f.features, f.app.foundation.messages, f.app);
  expect(groups.map((group) => group.id)).toEqual([
    "personal",
    "integrations",
    "local",
  ]);
  const ids = (id: string) =>
    groups.find((group) => group.id === id)?.items.map((item) => item.id);
  expect(ids("personal")).toEqual([
    "account",
    "general",
    "personalization",
    "keybindings",
    "network",
  ]);
  // 画中画是核心页（order 62，排在电脑操控之后）；这个夹具没有插件管理与浏览器设置，电脑操控与浏览器页不出现。
  expect(ids("integrations")).toEqual(["models", "dataSources", "agentView"]);
  expect(ids("local")).toEqual(["worktrees", "archivedProjects"]);
  f.shell.openSettings("worktrees");
  expect(f.shell.store.getState().settingsId).toBe("worktrees");
  f.shell.openSettings("general");
  f.shell.openSettings();
  expect(f.shell.store.getState().settingsId).toBe("account");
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
it("账号页每一步都整页可拖，控件都退出拖窗", async () => {
  const unregister = registerManagedModelExtension({
    providerId: "managed-ext",
    subscribe: () => () => {},
    isApplicable: (account) => account.signedIn && account.internal,
    isReady: () => true,
    isAuthorized: () => false,
    PostAuthGate: ({ onContinue }) =>
      h("button", { className: "window-no-drag", onClick: onContinue }, "Continue"),
  });
  try {
    const f = await fixture();
    await f.render(h(AccountGate, null, h("button", null, "Workspace proof")));
    await act(async () => {
      f.events.account.emit({
        user: {
          id: "user",
          name: "User",
          email: "user@test",
          availableCompanies: [{ id: "company", name: "Company" }],
        },
        internal: true,
        signIn: null,
        modelsFailure: null,
      });
    });
    for (const state of [
      { view: "loading" },
      { view: "signing-in" },
      { view: "onboarding", errorKey: "onboarding.openFailed" },
      { view: "login", errorKey: null, waiting: true },
      { view: "select-subject", waiting: false },
      { view: "authorize-extension" },
    ] as const) {
      await act(async () => f.app.accountFlow!.store.setState(state));
      const page = document.querySelector(`[data-account-view=${state.view}]`)!;
      expect(page.classList).toContain("window-drag-region");
      // 拖窗区域里的元素收不到点击，也选不中文字：控件与错误说明最近的声明不能是拖窗。
      for (const control of page.querySelectorAll("button, [role=alert]")) {
        expect(
          control
            .closest(".window-drag-region, .window-no-drag, .window-no-drag-clip")!
            .classList.contains("window-drag-region"),
        ).toBe(false);
      }
    }
    // 列表里的行由滚动容器统一退出拖窗，覆盖到了才算数。
    await act(async () =>
      f.app.accountFlow!.store.setState({ view: "select-subject" }),
    );
    expect(
      document.querySelectorAll(".window-no-drag-clip [role=radio]"),
    ).toHaveLength(2);
  } finally {
    unregister();
  }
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
it("完整主体选择流程复用主体列表；关于信息按语言即时切换", async () => {
  const f = await fixture();
  await f.render(h(AccountGate, null, h(AccountDialogs)));
  await act(async () => {
    await f.app.accountFlow!.startLogin();
    f.events.account.emit({
      user: {
        id: "user",
        name: "User",
        email: "user@test",
        availableCompanies: [{ id: "company", name: "Company" }],
      },
      internal: false,
      signIn: { id: "sign-in", phase: "succeeded" },
      modelsFailure: null,
    });
  });
  expect(
    document.querySelector("[data-account-view=select-subject]"),
  ).toBeTruthy();
  expect(document.querySelectorAll("[role=radio]")).toHaveLength(2);
  // 进入本屏首帧即选中默认主体，确认按钮可用。
  expect(
    document.querySelectorAll("[role=radio][aria-checked=true]"),
  ).toHaveLength(1);
  expect(button(f.app.foundation.messages.t("selectSubject.confirm")).disabled).toBe(
    false,
  );
  // 切换失败留在本屏、以页面顶部提示告知，列表下不插行内错误。
  vi.mocked(f.personal.auth.switchCompany).mockRejectedValueOnce(
    new Error("offline"),
  );
  await click(f.app.foundation.messages.t("selectSubject.confirm"));
  expect(f.app.accountFlow!.store.getState().view).toBe("select-subject");
  expect(f.app.foundation.notices.store.getState().notice).toMatchObject({
    type: "error",
    message: f.app.foundation.messages.t("selectSubject.switchFailed"),
  });
  expect(
    document.querySelector("[data-account-view=select-subject] [role=alert]"),
  ).toBeNull();
  await click(f.app.foundation.messages.t("selectSubject.confirm"));
  expect(f.personal.auth.switchCompany).toHaveBeenCalledWith({
    companyId: null,
  });
  expect(f.app.accountFlow!.store.getState().view).toBe("app");
  await act(async () => f.app.personalSettings!.openAbout());
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "1.2.3",
  );
  await act(async () => f.app.foundation.preferences.setLocale("en-US"));
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "About",
  );
});

it("切换组织弹窗的套餐徽标按 plan_key 区分档位，团队免费版不误用企业版样式", async () => {
  const f = await fixture();
  vi.mocked(f.personal.plans).mockResolvedValue({
    personal: { planKey: "personal_pro", planName: "专业版" },
    companies: {
      c_ent: { planKey: "business_enterprise", planName: "企业版" },
      c_team: { planKey: "business_team", planName: "商业版" },
      c_free: { planKey: null, planName: null },
      c_bfree: { planKey: "business_free", planName: "团队免费版" },
    },
  });
  await f.render(h(AccountDialogs));
  await act(async () => {
    f.events.account.emit({
      user: {
        id: "u1",
        name: "测试用户",
        email: "z@example.com",
        activeCompanyId: "c_ent",
        availableCompanies: [
          { id: "c_ent", name: "示例科技" },
          { id: "c_team", name: "商业团队" },
          { id: "c_free", name: "示例工作室" },
          { id: "c_bfree", name: "免费团队" },
        ],
      },
      internal: false,
      signIn: null,
      modelsFailure: null,
    });
  });
  await act(async () => f.app.personalSettings!.openSwitch());
  const rows = [...document.querySelectorAll<HTMLElement>("[role=dialog] [role=radio]")];
  expect(rows).toHaveLength(5);
  const badgeClasses = rows.map((row) => row.querySelector(".plan-badge")?.className ?? "");
  expect(badgeClasses).toEqual([
    "plan-badge plan-badge-pro",
    "plan-badge plan-badge-enterprise",
    "plan-badge plan-badge-team",
    "plan-badge plan-badge-free",
    "plan-badge plan-badge-free",
  ]);
});
