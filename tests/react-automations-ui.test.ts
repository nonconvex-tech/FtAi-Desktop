// @vitest-environment jsdom
import { act, createElement as h, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { automationFixture, delivery, scheduledTask } from "./helpers/react-automations";
import { AutomationsView } from "@/components/react/automations/View";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { createShell } from "@/stores/react/shell";
import { createFeatureRegistry } from "@/stores/react/features";
import { createFeatureHost } from "@/stores/react/feature-host";
import { hostSession } from "./helpers/react-application";
import { usePluginChat } from "@/composables/react/usePluginChat";
import { useOpenSubAgent } from "@/components/react/chat/SubAgent";
import { usePluginWorkspace } from "@/composables/react/usePluginWorkspace";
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
  const f = await automationFixture(),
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
  return { ...f, shell, features, render, el };
}
it("已安排页里插件与子 agent 按右栏会话工作，首页当前会话不变", async () => {
  const f = await fixture();
  const remote = scheduledTask("other", { sessionId: "b" });
  f.setTasks([scheduledTask(), remote]);
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("b")], sideChats: [] });
  await f.a.refresh();
  let openSubAgent: ReturnType<typeof useOpenSubAgent> = () => {};
  function Probe() {
    const chat = usePluginChat();
    openSubAgent = useOpenSubAgent();
    return h("output", null, chat.sessionId ?? "none");
  }
  await f.render(h(Probe));
  expect(document.querySelector("output")?.textContent).toBe("a");
  await act(async () => { f.shell.openAutomations(); f.a.select(remote); });
  expect(document.querySelector("output")?.textContent).toBe("b");
  await act(async () => openSubAgent({ sessionId: "sub", label: "helper", cwd: "/" }));
  expect(f.app.subAgents.store.getState().panel?.parentId).toBe("b");
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  await act(async () => f.shell.openHome());
  expect(document.querySelector("output")?.textContent).toBe("a");
});

it("插件工作区跟随任务和运行会话的目录，归档或无选择时不误取首页", async () => {
  const f = await fixture(), entry = scheduledTask("other", { sessionId: "b" });
  f.setTasks([entry]);
  f.events.sessions.emit({ ready: true, sessions: [
    hostSession("a", { cwd: "/home-project" }),
    hostSession("b", { cwd: "/task-project" }),
    hostSession("run", { cwd: "/run-project", archived: true }),
  ], sideChats: [] });
  await f.a.refresh();
  let workspace!: ReturnType<typeof usePluginWorkspace>;
  function Probe() { workspace = usePluginWorkspace(); return null; }
  await f.render(h(Probe));
  expect(workspace).toMatchObject({ sessionId: "a", hostSessionId: "a", cwd: "/home-project" });
  await act(async () => { f.shell.openAutomations(); f.a.select(entry); });
  expect(workspace).toMatchObject({ sessionId: "b", hostSessionId: "b", cwd: "/task-project", localAvailable: true });
  await act(async () => f.a.select(entry, "run"));
  expect(workspace).toMatchObject({ sessionId: "run", hostSessionId: null, cwd: "/run-project" });
  await act(async () => f.shell.openHome());
  expect(workspace).toMatchObject({ sessionId: "a", hostSessionId: "a", cwd: "/home-project" });
  await act(async () => f.shell.openAutomations());
  expect(workspace.sessionId).toBe("run");
  await act(async () => { f.setTasks([]); await f.a.refresh(); });
  expect(workspace).toMatchObject({ sessionId: null, hostSessionId: null, cwd: null, localAvailable: false });
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.services.session.create).not.toHaveBeenCalled();
});
it("运行记录：加载更早的失败后重试成功，错误消失；选一条就切到那次运行", async () => {
  const f = await fixture(), a = f.app.automations!;
  f.events.sessions.emit({ ready: true, sessions: ["a", "new", "old"].map(id => hostSession(id)), sideChats: [] });
  const run = (id: string) => ({ ...delivery(id), sessionId: id });
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true, lastDelivery: run("new") })]);
  vi.mocked(f.service.schedules.history).mockImplementation(async (_task, _limit, before) => before ? { records: [run("old")] } : { records: [run("new")], nextBefore: "new" });
  await act(async () => a.refresh());
  await f.render(h(AutomationsView));
  await act(async () => a.select(a.task("task-a")!));
  const trigger = f.el.querySelector<HTMLElement>('[aria-label="运行记录"]')!;
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const runs = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
  const more = () => act(async () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "加载更早的运行")!.click());
  const failed = () => document.body.textContent!.includes("无法读取运行记录");
  expect(runs()).toHaveLength(1);
  vi.mocked(f.service.schedules.history).mockRejectedValueOnce(new Error("offline"));
  await more();
  expect(failed()).toBe(true);
  await more();
  expect(failed()).toBe(false);
  expect(runs()).toHaveLength(2);
  await act(async () => runs()[1]!.click());
  expect(a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "old", messageId: "old" });
});
