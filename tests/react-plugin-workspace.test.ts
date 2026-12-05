// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createApplication } from "@/stores/react/application";
import { createFeatureRegistry } from "@/stores/react/features";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createShell } from "@/stores/react/shell";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { ShellProvider } from "@/composables/react/useShell";
import {
  usePluginWorkspace,
  usePluginHostSession,
  usePluginShortcuts,
  usePluginNotice,
} from "@/composables/react/usePluginWorkspace";
import { applicationFixture, hostSession } from "./helpers/react-application";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllGlobals();
});
async function fixture() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const f = applicationFixture(),
    app = createApplication(f.services);
  await app.ready;
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession("a", { cwd: "/repo" }),
      hostSession("b", { cwd: "/other" }),
    ],
    sideChats: [],
  });
  app.workspace.selectSession("a");
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app),
    shell = createShell(app, features);
  features.start();
  let workspace!: ReturnType<typeof usePluginWorkspace>,
    ensure!: ReturnType<typeof usePluginHostSession>,
    shortcut!: ReturnType<typeof usePluginShortcuts>,
    notice!: ReturnType<typeof usePluginNotice>;
  function Consumer() {
    workspace = usePluginWorkspace();
    ensure = usePluginHostSession();
    shortcut = usePluginShortcuts();
    notice = usePluginNotice();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      h(
        StrictMode,
        null,
        h(
          ApplicationProvider,
          { application: app },
          h(ShellProvider, { shell, children: h(Consumer) }),
        ),
      ),
    ),
  );
  const unmount = async () => {
    await act(async () => root.unmount());
  };
  cleanups.push(async () => {
    await unmount();
    shell.dispose();
    features.dispose();
    registry.dispose();
    app.dispose();
  });
  return {
    f,
    app,
    shell,
    get workspace() {
      return workspace;
    },
    get ensure() {
      return ensure;
    },
    shortcut: () => shortcut,
    notice: () => notice,
    unmount,
  };
}
it("窄工作区快照跟随会话和设置，读取不创建宿主会话", async () => {
  const h = await fixture();
  expect(h.workspace).toEqual({
    sessionId: "a",
    hostSessionId: "a",
    cwd: "/repo",
    localAvailable: true,
    settingsOpen: false,
  });
  expect(h.f.services.session.create).not.toHaveBeenCalled();
  await act(async () => {
    h.app.workspace.selectSession("b");
    h.shell.openSettings();
  });
  expect(h.workspace).toMatchObject({
    sessionId: "b",
    cwd: "/other",
    settingsOpen: true,
  });
  expect(h.f.services.session.create).not.toHaveBeenCalled();
});
it("仅显式有效目标可转正，卸载后的旧操作不改会话、提示或快捷键", async () => {
  const h = await fixture(),
    ensure = h.ensure,
    shortcut = h.shortcut(),
    notice = h.notice();
  await expect(ensure("missing")).rejects.toThrow("unknown_session");
  await ensure("a");
  const unregister = h.app.foundation.keybindings.registerAction(
    "feature:terminal:new",
    () => {},
    "ctrl+shift+`",
  );
  expect(shortcut("ctrl+shift+`")).toBe(true);
  unregister();
  expect(shortcut("ctrl+shift+`")).toBe(false);
  await h.unmount();
  await expect(ensure("a")).rejects.toThrow("unknown_session");
  notice.showNotice("error", "stale");
  expect(h.app.foundation.notices.store.getState().notices).toHaveLength(0);
});
