// @vitest-environment jsdom
import { act, createElement as h, Fragment as ReactFragment, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  automationFixture,
  delivery,
  scheduledTask,
} from "./helpers/react-automations";
import { AutomationDialogs } from "@/components/react/automations/Editor";
import { AppShell } from "@/components/react/AppShell";
import { AutomationSidebar, AutomationsView } from "@/components/react/automations/View";
import { ApplicationProvider } from "@/composables/react/useApplication";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { ShellProvider } from "@/composables/react/useShell";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { createShell } from "@/stores/react/shell";
import { createFeatureRegistry } from "@/stores/react/features";
import { createFeatureHost } from "@/stores/react/feature-host";
import { hostSession, deferred } from "./helpers/react-application";
import { usePluginChat } from "@/composables/react/usePluginChat";
import { useOpenSubAgent } from "@/components/react/chat/SubAgent";
import { usePluginWorkspace } from "@/composables/react/usePluginWorkspace";
import { McpAppAnchor, McpAppLayer } from "@/components/react/chat/McpApps";
import { TabContent } from "@/components/react/panels/TabContent";
import { mcpAppKey } from "@/stores/react/mcp-apps";
import type { ChatItem } from "@/types";
import type { ScheduleHistoryPage } from "@/services/schedule.service";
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
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) =>
      el.textContent?.trim() === name || el.getAttribute("aria-label") === name,
  )!;
async function click(name: string) {
  expect(button(name), name).toBeTruthy();
  await act(async () => button(name).click());
}
async function input(label: string, value: string) {
  const node = [
    ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "input,textarea",
    ),
  ].find(
    (el) =>
      el.getAttribute("aria-label") === label ||
      el.closest("label")?.querySelector("span")?.textContent?.trim() === label,
  )!;
  expect(node, label).toBeTruthy();
  await act(async () => {
    const prototype =
      node.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () =>
    document
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}
it("手动任务弹窗没有名称，显示条件开关并在切换语言时保留草稿", async () => {
  const f = await fixture();
  f.a.open({ mode: "create" });
  await f.render(h(AutomationDialogs));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("设置定时任务");
  expect(document.querySelectorAll("input[type=text]")).toHaveLength(0);
  expect(button("归档成功运行记录")).toBeFalsy();
  await click("每次运行时都开启新聊天");
  expect(button("归档成功运行记录")).toBeTruthy();
  await click("归档成功运行记录");
  await click("每次运行时都开启新聊天");
  expect(f.a.store.getState().editor?.draft.archiveSuccessfulRuns).toBe(false);
  await input("说明", "保留输入");
  await act(async () => f.app.foundation.messages.apply("en-US"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Set up scheduled task");
  expect(document.querySelector("textarea")?.value).toBe("保留输入");
  expect(f.changed.handlers.size).toBe(1);
});
it("空状态的工作建议打开手动设置并填好说明", async () => {
  const f = await fixture();
  f.setTasks([]);
  await f.a.refresh();
  await f.render(h(ReactFragment, null, h(AutomationsView), h(AutomationDialogs)));
  const suggestion = [...document.querySelectorAll("button")].find(button => button.textContent?.startsWith("每日工作简报"));
  expect(suggestion).toBeTruthy();
  await act(async () => suggestion!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("设置定时任务");
  expect(document.querySelector("textarea")?.value).not.toBe("");
});
it("任务行的展开和更多按钮显示提示，原有展开和编辑操作不改变任务选择", async () => {
  const f = await fixture(), entry = scheduledTask("other", { sessionId: "b", newChatPerRun: true });
  f.setTasks([scheduledTask(), entry]);
  await f.a.refresh();
  await f.render(h(AutomationSidebar));
  const selected = f.a.store.getState().selected;
  async function expectHint(label: string) {
    const target = button(label);
    expect(target).toBeTruthy();
    // jsdom 不判定键盘的 :focus-visible，由用例提供；提示仍使用真实 Tooltip 渲染。
    const matches = target.matches.bind(target);
    const focusVisible = vi.spyOn(target, "matches").mockImplementation(selector =>
      selector === ":focus-visible" ? true : selector === ":hover" ? false : matches(selector));
    try {
      await act(async () => { target.blur(); target.focus(); });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(label);
    } finally { focusVisible.mockRestore(); }
  }
  await expectHint("展开");
  await click("展开");
  expect(button("收起").getAttribute("aria-expanded")).toBe("true");
  await expectHint("收起");
  await click("收起");
  expect(button("展开").getAttribute("aria-expanded")).toBe("false");
  const more = f.app.foundation.messages.t("automations.actions.more", { name: entry.title });
  await expectHint(more);
  await act(async () => button(more).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(button(more).getAttribute("aria-expanded")).toBe("true");
  expect(button(more).getAttribute("data-state")).toBe("open");
  const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find(node => node.textContent === f.app.foundation.messages.t("automations.editor.editTitle"));
  expect(edit).toBeTruthy();
  await act(async () => edit!.click());
  expect(f.a.store.getState().editor?.expected?.id).toBe(entry.id);
  expect(f.a.store.getState().selected).toEqual(selected);
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
});
it("运行子列表取分页回执，选择归档会话不改变首页选中", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true })]);
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("b", { archived: true })], sideChats: [] });
  await f.a.refresh();
  // 收起时也会读第一页（StrictMode 下读两次），按游标区分首页与更早一页。
  vi.mocked(f.service.schedules.history).mockImplementation(async (_task, _limit, before) => before ? { records: [{ ...delivery("one"), sessionId: "b" }] } : { records: [], nextBefore: "cursor" });
  await f.render(h(AutomationSidebar));
  await click("展开");
  const next = [...document.querySelectorAll("button")].find(node => node.textContent === "加载更早的运行");
  expect(next).toBeTruthy();
  await act(async () => next!.click());
  expect(f.service.schedules.history).toHaveBeenLastCalledWith(expect.objectContaining({ id: "task-a" }), 100, "cursor");
  const run = document.querySelector<HTMLButtonElement>('button[aria-label^="打开聊天"]');
  expect(run).toBeTruthy();
  await act(async () => run!.click());
  expect(f.a.store.getState().selected?.sessionId).toBe("b");
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.app.workspace.getSession("b")?.archived).toBe(true);
});
it("会话目录读好后，不再列出已删除的运行会话", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true })]);
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("b")], sideChats: [] });
  await f.a.refresh();
  vi.mocked(f.service.schedules.history).mockResolvedValue({ records: [{ ...delivery("kept"), sessionId: "b" }, { ...delivery("gone"), sessionId: "deleted" }] });
  await f.render(h(AutomationSidebar));
  await click("展开");
  const runs = document.querySelectorAll('button[aria-label^="打开聊天"]');
  expect(runs).toHaveLength(1);
});
it("编辑保存冲突保留说明，提交期间不能重复提交", async () => {
  const f = await fixture();
  f.a.open({ mode: "edit", automationId: "task-a" });
  const gate = deferred<ReturnType<typeof scheduledTask>>();
  vi.mocked(f.service.schedules.update).mockImplementationOnce(() => gate.promise);
  await f.render(h(AutomationDialogs));
  await input("说明", "mine");
  await submit();
  expect(button("保存").disabled).toBe(true);
  await submit();
  expect(f.service.schedules.update).toHaveBeenCalledOnce();
  await act(async () => gate.reject({ code: "schedule_conflict" }));
  expect(document.querySelector("textarea")?.value).toBe("mine");
  expect(document.querySelector('[role="alert"]')).toBeTruthy();
});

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

it("任务会话的 MCP App 能从内联进入面板，往返首页和切换任务不重建 iframe", async () => {
  const f = await fixture(), entry = scheduledTask("other", { sessionId: "b" });
  f.setTasks([scheduledTask(), entry]);
  await f.a.refresh();
  await act(async () => {
    f.shell.openAutomations(); f.a.select(entry);
    // 先完成历史读取，避免用例放入的工具结果被迟到历史覆盖。
    await f.app.chat.ensureHistory("b");
  });
  const item: Extract<ChatItem, { type: "mcpToolCall" }> = {
    type: "mcpToolCall", id: "scheduled-chart", server: "ftai_visualize", tool: "show_widget", status: "completed",
    resourceUri: "ui://ftai-visualize/widget.html", arguments: { title: "Chart", widget_code: "<svg></svg>" },
    result: { content: [{ type: "text", text: "ok" }] }, durationMs: 1,
  };
  f.app.workspace.updateMessages("b", () => [{ id: "chart-message", sessionId: "b", role: "assistant", content: "", status: "done", createdAt: 1, blocks: [{ type: "tool", item }] }]);
  const key = mcpAppKey("b", item.id);
  function view() {
    const tab = f.shell.panels.current().side.find(tab => tab.kind === "mcpApp");
    return h(ReactFragment, null,
      h(McpAppAnchor, { sessionId: "b", item }),
      tab ? h(TabContent, { tab, visible: true }) : null,
      h(McpAppLayer, { visible: true }));
  }
  await f.render(view());
  const anchor = f.el.querySelector('[data-mcp-app-inline-host="scheduled-chart"]')!;
  const surface = anchor.querySelector<HTMLElement>("[data-mcp-app-key]")!;
  const iframe = surface.querySelector("iframe");
  expect(iframe).not.toBeNull();
  await act(async () => f.app.mcpApps.setMode(key, "fullscreen"));
  await f.render(view());
  const panel = f.el.querySelector('[data-mcp-app-panel-host="scheduled-chart"]')!;
  expect(panel).not.toBeNull();
  expect(panel.contains(surface)).toBe(true);
  expect(panel.querySelector("iframe")).toBe(iframe);
  const stash = f.el.querySelector("[data-mcp-app-stash]")!;
  await act(async () => f.shell.openHome());
  expect(stash.contains(surface)).toBe(true);
  await act(async () => f.shell.openAutomations());
  expect(panel.contains(surface)).toBe(true);
  await act(async () => f.a.select(f.a.task("task-a")!));
  expect(stash.contains(surface)).toBe(true);
  await act(async () => f.a.select(entry));
  expect(panel.contains(surface)).toBe(true);
  expect(panel.querySelector("iframe")).toBe(iframe);
  await act(async () => f.app.mcpApps.setMode(key, "inline"));
  await f.render(view());
  expect(anchor.contains(surface)).toBe(true);
  expect(anchor.querySelector("iframe")).toBe(iframe);
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
});
it("任务侧栏按已开启、已暂停分组，已暂停默认折叠，折叠状态在侧栏重新挂载后保留", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("on", { title: "开着的任务" }), scheduledTask("off", { title: "暂停的任务", status: "paused" })]);
  await f.a.refresh();
  await f.render(h(AutomationSidebar));
  const text = () => document.querySelector("aside")!.textContent!;
  expect(button("已开启").getAttribute("aria-expanded")).toBe("true");
  expect(button("已暂停").getAttribute("aria-expanded")).toBe("false");
  expect(text()).toContain("开着的任务");
  expect(text()).not.toContain("暂停的任务");
  await click("已暂停");
  await click("已开启");
  expect(text()).toContain("暂停的任务");
  expect(text()).not.toContain("开着的任务");
  // 离开再回到已安排页：侧栏重新挂载，折叠状态仍取应用实例里的那份。
  await f.render(null);
  await f.render(h(AutomationSidebar));
  expect(button("已开启").getAttribute("aria-expanded")).toBe("false");
  expect(button("已暂停").getAttribute("aria-expanded")).toBe("true");
});
it("每次开新对话的任务：运行记录行各画自己的状态标，任务行取最近一条有状态的运行", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true })]);
  const read = { lastTurnEnd: { at: 5, reason: "completed" }, readAt: 5, markedUnread: false };
  const failed = { lastTurnEnd: { at: 3, reason: "error" }, readAt: 1, markedUnread: false };
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("new", { readState: read }), hostSession("old", { readState: failed })], sideChats: [] });
  await f.a.refresh();
  // 从新到旧：最新一次已读、空闲，更早一次出错未读。
  vi.mocked(f.service.schedules.history).mockResolvedValue({ records: [{ ...delivery("n"), sessionId: "new" }, { ...delivery("o"), sessionId: "old" }] });
  await f.render(h(AutomationSidebar));
  const error = f.app.foundation.messages.t("sidebar.status.error");
  const marks = (root: Element) => root.querySelectorAll(`[aria-label="${error}"]`).length;
  const runRows = () => [...document.querySelectorAll('button[aria-label^="打开聊天"]')];
  // 收起时任务行就有状态标（运行记录行还没显示）。
  expect(runRows()).toHaveLength(0);
  expect(marks(document.querySelector("aside")!)).toBe(1);
  await click("展开");
  expect(runRows().map(marks)).toEqual([0, 1]);
  // 状态并进按钮的名称，读屏能读到。
  expect(runRows()[1].getAttribute("aria-label")).toContain(error);
  expect(runRows()[0].getAttribute("aria-label")).not.toContain(error);
});
it("已归档的运行不标未读；在已安排页打开未读的运行会话即标已读", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true })]);
  const unread = { lastTurnEnd: { at: 5, reason: "completed" }, readAt: 1, markedUnread: false };
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("done", { archived: true, readState: unread }), hostSession("fresh", { readState: unread })], sideChats: [] });
  await f.a.refresh();
  // 从新到旧：最新一次是自动归档的成功运行（未读但不标），更早一次未归档、未读。
  vi.mocked(f.service.schedules.history).mockResolvedValue({ records: [{ ...delivery("n"), sessionId: "done" }, { ...delivery("o"), sessionId: "fresh" }] });
  await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell }));
  await act(async () => f.shell.openAutomations());
  await click("展开");
  const dot = f.app.foundation.messages.t("sidebar.unreadReply");
  const dots = (root: Element) => root.querySelectorAll(`[aria-label="${dot}"]`).length;
  const runRows = () => [...document.querySelectorAll('button[aria-label^="打开聊天"]')];
  expect(runRows().map(dots)).toEqual([0, 1]);
  await act(async () => (runRows()[1] as HTMLButtonElement).click());
  expect(f.service.session.markRead).toHaveBeenCalledWith("fresh");
  expect(runRows().map(dots)).toEqual([0, 0]);
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
});
it("删除任务后左侧不选中任何行，右侧显示工作建议，之后的目录刷新也不自动选中", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a"), scheduledTask("task-b", { sessionId: "b" })]);
  await f.a.refresh();
  f.a.select(f.a.task("task-a")!);
  f.a.requestDelete(f.a.task("task-a")!);
  f.setTasks([scheduledTask("task-b", { sessionId: "b" })]);
  expect(await f.a.remove()).toBe(true);
  await f.a.refresh();
  expect(f.a.store.getState().selected).toBeNull();
  await f.render(h(ReactFragment, null, h(AutomationSidebar), h(AutomationsView)));
  const t = f.app.foundation.messages.t;
  expect(document.querySelector('[data-sidebar="menu-button"][data-active="true"]')).toBeNull();
  expect(document.body.textContent).toContain(t("automations.start.title"));
  expect(document.body.textContent).toContain(t("automations.suggestions.title"));
  // 再选中任务后恢复正常的自动选中。
  await act(async () => f.a.select(f.a.task("task-b")!));
  expect(f.a.store.getState().selected?.taskId).toBe("task-b");
});
it("暂停、结束的任务行写状态不写下次运行；选中收起分组里的任务时展开该分组；搜索时点分组标题不切换", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("on", { title: "开着的任务" }), scheduledTask("off", { title: "暂停的任务", status: "paused" }), scheduledTask("done", { title: "结束的任务", status: "inactive", sessionId: "b" })]);
  await f.a.refresh();
  await f.render(h(AutomationSidebar));
  const t = f.app.foundation.messages.t;
  expect(button("已结束").getAttribute("aria-expanded")).toBe("false");
  // 通知跳转、自动选中都经 select：选中一个已结束的任务，它的分组展开，行高亮看得见。
  await act(async () => f.a.select(f.a.task("done")!));
  expect(button("已结束").getAttribute("aria-expanded")).toBe("true");
  const row = (title: string) => [...document.querySelectorAll('[data-sidebar="menu-button"]')].find(node => node.textContent?.startsWith(title))!;
  expect(row("结束的任务").getAttribute("data-active")).toBe("true");
  expect(row("结束的任务").textContent).toContain(t("automations.endedAt", { time: f.app.foundation.messages.d(Date.parse(f.a.task("done")!.scheduledAt), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }));
  expect(row("开着的任务").textContent).toContain(t("automations.nextRun", { time: "" }).trim());
  await click("已暂停");
  expect(row("暂停的任务").textContent).toContain(`${t("automations.groups.paused")} · `);
  expect(row("暂停的任务").textContent).not.toContain(t("automations.nextRun", { time: "" }).trim());
  // 搜索时分组强制展开，点标题不改折叠状态。
  await act(async () => f.a.setSearch("任务"));
  await click("已开启");
  expect(f.a.store.getState().collapsed.active).toBe(false);
});
it("有新投递时重读运行记录不闪「正在读取」，已加载的更早记录保留", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true, lastDelivery: delivery("two") })]);
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("s1"), hostSession("s2"), hostSession("s3")], sideChats: [] });
  await f.a.refresh();
  const run = (id: string, sessionId: string) => ({ ...delivery(id), sessionId });
  const pages: Record<string, ScheduleHistoryPage> = {
    first: { records: [run("two", "s2")], nextBefore: "two" },
    older: { records: [run("one", "s1")] },
  };
  const later = deferred<ScheduleHistoryPage>();
  let fresh = false;
  vi.mocked(f.service.schedules.history).mockImplementation(async (_task, _limit, before) => before ? pages.older : fresh ? later.promise : pages.first);
  await f.render(h(AutomationSidebar));
  await click("展开");
  await click("加载更早的运行");
  const runRows = () => document.querySelectorAll('button[aria-label^="打开聊天"]').length;
  expect(runRows()).toBe(2);
  // 来了新的一次投递：重读期间列表照旧，不显示「正在读取」。
  fresh = true;
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true, lastDelivery: delivery("three") })]);
  await f.a.refresh();
  expect(runRows()).toBe(2);
  expect(document.body.textContent).not.toContain(f.app.foundation.messages.t("automations.history.loading"));
  await act(async () => later.resolve({ records: [run("three", "s3"), run("two", "s2")], nextBefore: "two" }));
  expect(runRows()).toBe(3);
  expect(button("加载更早的运行")).toBeFalsy();
});
it("选中的任务被暂停或跑完结束时，展开它进入的分组，行仍可见；之后手动收起不被刷新撑开", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("on", { title: "常规任务" }), scheduledTask("once", { title: "一次性任务", sessionId: "b" })]);
  await f.a.refresh();
  await f.render(h(AutomationSidebar));
  await act(async () => f.a.select(f.a.task("on")!));
  const visible = (title: string) => document.querySelector("aside")!.textContent!.includes(title);
  f.setTasks([scheduledTask("on", { title: "常规任务", status: "paused" }), scheduledTask("once", { title: "一次性任务", sessionId: "b" })]);
  await act(async () => f.a.refresh());
  expect(f.a.store.getState().selected?.taskId).toBe("on");
  expect(button("已暂停").getAttribute("aria-expanded")).toBe("true");
  expect(visible("常规任务")).toBe(true);
  await click("已暂停");
  await act(async () => f.a.refresh());
  expect(button("已暂停").getAttribute("aria-expanded")).toBe("false");
  // 只执行一次的任务开着等它跑完：变成已结束，「已结束」组展开。
  await act(async () => f.a.select(f.a.task("once")!));
  f.setTasks([scheduledTask("on", { title: "常规任务", status: "paused" }), scheduledTask("once", { title: "一次性任务", sessionId: "b", status: "inactive" })]);
  await act(async () => f.a.refresh());
  expect(button("已结束").getAttribute("aria-expanded")).toBe("true");
  expect(visible("一次性任务")).toBe(true);
});
