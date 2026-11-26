import { expect, it, vi } from "vitest";
import type { ClientTerminals } from "../src/client/service.ts";
import type { AppPorts } from "../src/client/react/runtime.ts";
import {
  createTerminalBridge,
  createTerminalHandles,
} from "../src/client/react/runtime.ts";
import type { TerminalSessions } from "../src/client/feature/session-resources.ts";
const tab = { sessionId: "a", contentId: "one", cwd: "/tmp", title: "" };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function fixture() {
  const invalidate = vi.fn(),
    bridge = createTerminalBridge(invalidate),
    view = {},
    model = {
      view: vi.fn(() => view),
      retainTabs: vi.fn(),
      close: vi.fn(),
    } as unknown as ClientTerminals;
  const app: AppPorts = {
    workspace: {
      sessionId: "a",
      hostSessionId: null,
      cwd: "/tmp",
      localAvailable: true,
      settingsOpen: false,
    },
    ensureHostSession: vi.fn(async () => {}),
    isAppShortcut: () => true,
    openFeatureTab: vi.fn(() => true),
  };
  return { bridge, app, model, view, invalidate };
}
it("端口未到时关闭立即结束等待，不补起 shell", async () => {
  const h = fixture(),
    controller = new AbortController(),
    pending = h.bridge.openTerminalView(tab, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  h.bridge.bindApp(h.app);
  h.bridge.bindModel(h.model);
  expect(h.app.ensureHostSession).not.toHaveBeenCalled();
  expect(h.model.view).not.toHaveBeenCalled();
  h.bridge.dispose();
});
it("草稿转正期间关闭，不在宿主分配终端", async () => {
  const h = fixture(),
    wait = deferred(),
    controller = new AbortController();
  h.app.ensureHostSession = vi.fn(() => wait.promise);
  h.bridge.bindApp(h.app);
  h.bridge.bindModel(h.model);
  const pending = h.bridge.openTerminalView(tab, controller.signal);
  await Promise.resolve();
  controller.abort();
  wait.resolve();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(h.model.view).not.toHaveBeenCalled();
  h.bridge.dispose();
});
it("显式目标不会跟随当前会话漂移，旧端口撤销不能摘掉接手者", async () => {
  const h = fixture(),
    stopApp = h.bridge.bindApp(h.app),
    stopModel = h.bridge.bindModel(h.model);
  const next = {
    ...h.model,
    view: vi.fn(() => h.view),
    retainTabs: vi.fn(),
    close: vi.fn(),
  } as unknown as ClientTerminals;
  h.bridge.bindApp({
    ...h.app,
    workspace: { ...h.app.workspace, sessionId: "b" },
  });
  h.bridge.bindModel(next);
  stopApp();
  stopModel();
  expect(
    await h.bridge.openTerminalView(tab, new AbortController().signal),
  ).toBe(h.view);
  expect(next.view).toHaveBeenCalledWith("a", "one", "one");
  await h.bridge.closeTerminal(tab);
  expect(next.close).toHaveBeenCalledWith("a", "one", "one");
  h.bridge.dispose();
});
it("撤销立即拒绝等待者，迟到端口和旧操作不复活资源", async () => {
  const h = fixture(),
    pending = h.bridge.openTerminalView(tab, new AbortController().signal);
  h.bridge.dispose();
  h.bridge.dispose();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  h.bridge.bindApp(h.app);
  h.bridge.bindModel(h.model);
  expect(h.bridge.openFeatureTab()).toBe(false);
  await expect(h.bridge.closeTerminal(tab)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(h.model.view).not.toHaveBeenCalled();
});
it("命名空间重连只持有最新的完整标签集合", async () => {
  const h = fixture();
  await h.bridge.retainTerminals([tab]);
  await h.bridge.retainTerminals([]);
  const stop = h.bridge.bindModel(h.model);
  expect(h.model.retainTabs).toHaveBeenLastCalledWith([]);
  await h.bridge.retainTerminals([tab]);
  expect(h.model.retainTabs).toHaveBeenLastCalledWith([
    { sessionId: "a", tabId: "one", contentId: "one" },
  ]);
  stop();
  await h.bridge.retainTerminals([]);
  h.bridge.bindModel(h.model);
  expect(h.model.retainTabs).toHaveBeenLastCalledWith([]);
  h.bridge.dispose();
});
it("StrictMode 和视图重挂载沿用一个句柄，更新标签前关闭也能回收它", () => {
  const live = new Set<string>(),
    resources = {
      createTerminalSession: vi.fn(() => {
        live.add("handle");
        return "handle";
      }),
      hasTerminalSession: (id: string) => live.has(id),
      disposeTerminalSession: vi.fn((id: string) => live.delete(id)),
      disposeTerminalSessions: vi.fn(),
    } as unknown as TerminalSessions;
  const handles = createTerminalHandles(resources);
  expect(handles.ensure(tab)).toBe(handles.ensure({ ...tab }));
  expect(resources.createTerminalSession).toHaveBeenCalledOnce();
  handles.close(tab);
  handles.close(tab);
  expect(resources.disposeTerminalSession).toHaveBeenCalledOnce();
  handles.ensure(tab);
  expect(resources.createTerminalSession).toHaveBeenCalledTimes(2);
  handles.dispose();
  expect(resources.disposeTerminalSessions).toHaveBeenCalledOnce();
});
