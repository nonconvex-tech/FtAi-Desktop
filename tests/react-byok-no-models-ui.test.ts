// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AccountGate } from "@/components/react/auth/AccountGate";
import { SendStatus } from "@/components/react/chat/SendControls";
import { ComposerToolbar } from "@/components/react/chat/ComposerToolbar";
import { renderFixture } from "./helpers/react-render";
import { applicationFixture, hostSession } from "./helpers/react-application";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function withPersonalSettings(allowSkipLogin: boolean) {
  const base = applicationFixture();
  const startSignIn = vi.fn(async () => ({ id: "attempt-1", loginUrl: "https://login.test" }));
  base.services.authPolicy = vi.fn(async () => ({ allowSkipLogin }));
  base.services.modelsSettings = {
    provider: {
      listCustomProviders: vi.fn(async () => []),
      saveCustomProvider: vi.fn(async () => "p1"),
      deleteCustomProvider: vi.fn(async () => {}),
      discoverModels: vi.fn(async () => []),
    },
    authorize: vi.fn(async () => ({ ok: true as const })),
    cancel: vi.fn(),
    verify: vi.fn(async () => ({ status: "missing" as const })),
    openExternal: vi.fn(async () => {}),
  };
  base.services.personalSettings = {
    auth: {
      onAccountChanged: base.services.auth.onAccountChanged,
      startSignIn,
      cancelSignIn: vi.fn(async () => {}),
      switchCompany: vi.fn(async () => ({ id: "u1", name: "User", email: "u@test" })),
      updateSignature: vi.fn(async () => {}),
      logout: vi.fn(async () => {}),
    },
    memory: {
      isEnabled: vi.fn(async () => false),
      setEnabled: vi.fn(async () => {}),
    },
    quota: vi.fn(async () => null as never),
    plans: vi.fn(async () => ({ companies: {} })),
    probe: vi.fn(async () => ({ status: "ok" } as never)),
    openExternal: vi.fn(async () => {}),
    version: vi.fn(async () => "1.0.0"),
  };
  return { base, startSignIn };
}

it("欢迎页按 authPolicy 决定是否显示跳过登录按钮；允许时点击即进入主界面", async () => {
  const blocked = await renderFixture(withPersonalSettings(false).base);
  cleanup.push(blocked.dispose);
  await blocked.render(h(AccountGate, null, h("div", { "data-testid": "main-app" }, "ready")));
  expect(blocked.el.querySelector('[data-account-view="onboarding"]')).not.toBeNull();
  expect(blocked.el.textContent).not.toContain("暂不登录");

  const allowed = await renderFixture(withPersonalSettings(true).base);
  cleanup.push(allowed.dispose);
  await allowed.render(h(AccountGate, null, h("div", { "data-testid": "main-app" }, "ready")));
  const skipButton = [...allowed.el.querySelectorAll("button")].find((btn) =>
    btn.textContent?.includes("暂不登录"),
  );
  expect(skipButton).toBeDefined();
  await act(async () => {
    skipButton!.click();
  });
  expect(allowed.app.accountFlow!.store.getState().view).toBe("app");
  expect(allowed.app.accountFlow!.store.getState().skipLandingToken).toBe(1);
});

it("零模型状态在输入框上方给出配置模型与登录引导，添加模型后自动消失", async () => {
  const { base } = withPersonalSettings(true);
  const f = await renderFixture(base);
  cleanup.push(f.dispose);
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession("a", { permissionMode: "request" })],
    sideChats: [],
  });
  f.app.workspace.selectSession("a");
  await f.render(h(SendStatus, { sessionId: "a" }));

  const row = f.el.querySelector("[data-no-models-status]");
  expect(row).not.toBeNull();
  expect(row!.textContent).toContain("尚未配置模型");

  const configureBtn = [...row!.querySelectorAll("button")].find((btn) =>
    btn.textContent?.includes("配置模型"),
  );
  expect(configureBtn).toBeDefined();
  await act(async () => {
    configureBtn!.click();
  });
  expect(f.shell.store.getState()).toMatchObject({
    settingsOpen: true,
    settingsId: "models",
  });

  // 配好自定义模型后，零模型提示行自动消失。
  await act(async () => {
    f.events.models.emit({
      providers: [
        {
          name: "openai",
          displayName: "OpenAI",
          models: [{ id: "gpt-4o", name: "GPT-4o", provider: "openai", reasoning: false }],
        },
      ],
      defaultModel: { providerName: "openai", model: "gpt-4o" },
    });
  });
  expect(f.el.querySelector("[data-no-models-status]")).toBeNull();
});

it("未登录时隐藏联网搜索开关，登录后出现；零模型下拉提供配置模型入口", async () => {
  const { base } = withPersonalSettings(true);
  const f = await renderFixture(base);
  cleanup.push(f.dispose);
  const session = hostSession("a", { permissionMode: "request", webSearchEnabled: true });
  f.events.sessions.emit({ ready: true, sessions: [session], sideChats: [] });
  f.app.workspace.selectSession("a");

  // 1) 打开「+」菜单：未登录时不应出现联网搜索开关。
  await f.render(
    h(ComposerToolbar, {
      session,
      menu: "add",
      setMenu: vi.fn(),
      attach: vi.fn(),
    }),
  );
  expect(document.body.textContent).not.toContain("联网搜索");

  // 登录后应出现联网搜索开关。
  await act(async () => {
    f.events.account.emit({
      user: { id: "u1", name: "Alice", email: "alice@test" },
      internal: false,
      signIn: null,
      modelsFailure: null,
    });
  });
  expect(document.body.textContent).toContain("联网搜索");

  // 2) 点击模型选择按钮打开菜单：零模型时包含空态提示与可点击的「配置模型」入口。
  let currentMenu: "add" | "model" | "preset" | "permission" | "data" | null = null;
  const renderToolbar = () =>
    f.render(
      h(ComposerToolbar, {
        session,
        menu: currentMenu,
        setMenu: (next) => {
          currentMenu = next;
        },
        attach: vi.fn(),
      }),
    );
  await renderToolbar();
  const modelTrigger = [...f.el.querySelectorAll("button")].find((btn) =>
    btn.textContent?.includes("暂无可用模型"),
  );
  expect(modelTrigger).toBeDefined();
  await act(async () => {
    modelTrigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    modelTrigger!.click();
  });
  await renderToolbar();
  expect(document.body.querySelector("[data-models-empty]")).not.toBeNull();
  expect(document.body.textContent).toContain("配置模型");
});
