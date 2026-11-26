// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { automationSetupPrompt } from "@/prompts/automation-setup";
import {
  automationFixture,
  delivery,
  scheduledTask,
} from "./helpers/react-automations";
import { deferred, hostSession } from "./helpers/react-application";
import { createShell } from "@/stores/react/shell";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createFeatureRegistry } from "@/stores/react/features";
import { chatTurnId } from "@/services/chat.service";
import type {
  ScheduleCatalogEntry,
} from "@/services/schedule.service";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function fixture() {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const f = await automationFixture();
  cleanup.push(() => f.app.dispose());
  return f;
}
async function enableSending(fixture: Awaited<ReturnType<typeof automationFixture>>) {
  fixture.app.browserRuntime.setLayer(document.createElement("div"));
  await vi.waitFor(() => expect(fixture.app.browserTools.store.getState().executorReady).toBe(true));
  fixture.services.chat.streamMessage.mockImplementation(async function* (request) {
    const turnId = chatTurnId(request.sessionId, 1);
    await request.onAccepted?.({ turnId });
    yield { type: "turn-started", turnId, operation: "turn" };
    yield { type: "done", messageId: "reply" };
  });
}
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
it("目录忽略迟到读取，刷新失败保留有效目录并可恢复", async () => {
  const f = await fixture(),
    slow = deferred<ScheduleCatalogEntry[]>();
  vi.mocked(f.service.schedules.catalog).mockImplementationOnce(
    () => slow.promise,
  );
  const first = f.a.refresh();
  f.setTasks([scheduledTask("new")]);
  await f.a.refresh();
  slow.resolve([scheduledTask("old")]);
  await first;
  expect(f.a.store.getState().tasks[0]?.id).toBe("new");
  vi.mocked(f.service.schedules.catalog).mockRejectedValueOnce(
    new Error("offline"),
  );
  await f.a.refresh();
  expect(f.a.store.getState()).toMatchObject({
    status: "ready",
    catalogError: true,
  });
  expect(f.a.task("new")).toBeTruthy();
  await f.a.refresh();
  expect(f.a.store.getState().catalogError).toBe(false);
});
it("任务切换改用选中会话的面板，首页选中和草稿保持不变", async () => {
  const f = await fixture(), registry = createFeatureRegistry(), features = createFeatureHost(registry, f.app), shell = createShell(f.app, features);
  cleanup.push(() => { shell.dispose(); features.dispose(); registry.dispose(); });
  f.app.workspace.updateLocal("a", { draft: "home draft" });
  const remote = scheduledTask("other", { sessionId: "b" });
  f.setTasks([scheduledTask(), remote]);
  await f.a.refresh();
  shell.openAutomations();
  f.a.select(remote);
  expect(shell.panels.store.getState().scopeKey).toBe("chat:b");
  expect(shell.panels.store.getState().mainSessionId).toBe("b");
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.app.workspace.drafts.get("a").draft).toBe("home draft");
  shell.openHome();
  expect(shell.panels.store.getState().scopeKey).toBe("chat:a");
  expect(shell.panels.store.getState().mainSessionId).toBe("a");
  shell.openAutomations();
  expect(shell.panels.store.getState().scopeKey).toBe("chat:b");
});
it("主会话转移后已安排页跟随新会话，首页选中和草稿保持不变", async () => {
  const f = await fixture(), registry = createFeatureRegistry(), features = createFeatureHost(registry, f.app), shell = createShell(f.app, features);
  cleanup.push(() => { shell.dispose(); features.dispose(); registry.dispose(); });
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a"), hostSession("b"), hostSession("c")], sideChats: [] });
  f.app.workspace.updateLocal("a", { draft: "home draft" });
  const entry = scheduledTask("other", { sessionId: "b" });
  f.setTasks([entry]);
  await f.a.refresh();
  shell.openAutomations();
  f.a.select(entry);
  expect(await f.app.replacements.replace("b", "c")).toBe(true);
  expect(f.service.schedules.transfer).toHaveBeenCalledExactlyOnceWith("b", "c");
  expect(f.app.workspace.getSession("b")?.archived).toBe(true);
  await f.a.refresh();
  expect(f.a.store.getState().selected).toEqual({ taskId: entry.id, sessionId: "c" });
  expect(shell.panels.store.getState().mainSessionId).toBe("c");
  expect(shell.panels.store.getState().scopeKey).toBe("chat:c");
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.app.workspace.drafts.get("a").draft).toBe("home draft");
});
it("主会话转移不切走正在查看的历史运行会话", async () => {
  const f = await fixture();
  const entry = f.a.task("task-a")!;
  f.a.select(entry, "historical-run");
  f.setTasks([{ ...entry, sessionId: "b" }]);
  await f.a.refresh();
  expect(f.a.store.getState().selected).toEqual({ taskId: entry.id, sessionId: "historical-run" });
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
});
it.each(["task", "history", "creation"] as const)("目录读取期间切到 %s 时不被原任务的主会话转移抢回", async target => {
  const f = await fixture(), slow = deferred<ScheduleCatalogEntry[]>();
  const entry = f.a.task("task-a")!, other = scheduledTask("other", { sessionId: "b" });
  f.setTasks([entry, other]);
  await f.a.refresh();
  f.a.select(entry);
  vi.mocked(f.service.schedules.catalog).mockImplementationOnce(() => slow.promise);
  const refreshing = f.a.refresh();
  if (target === "task") f.a.select(other);
  else if (target === "history") f.a.select(entry, "historical-run");
  else f.a.store.setState({ creationSessionId: "setup-chat" });
  const selected = f.a.store.getState().selected;
  slow.resolve([{ ...entry, sessionId: "b" }, other]);
  await refreshing;
  expect(f.a.store.getState().selected).toEqual(selected);
  expect(f.a.store.getState().creationSessionId).toBe(target === "creation" ? "setup-chat" : null);
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
});
it("已安排页的 Goal 订阅与作用于对话的快捷键跟着右栏会话，首页侧栏快捷键不可用", async () => {
  const f = await fixture(), registry = createFeatureRegistry(), features = createFeatureHost(registry, f.app), shell = createShell(f.app, features);
  cleanup.push(() => { shell.dispose(); features.dispose(); registry.dispose(); });
  const remote = scheduledTask("other", { sessionId: "b" });
  f.setTasks([scheduledTask(), remote]);
  await f.a.refresh();
  const watch = vi.mocked(f.services.goal.watch);
  expect(watch).toHaveBeenLastCalledWith("a", expect.any(Function));
  shell.openAutomations();
  f.a.select(remote);
  expect(watch).toHaveBeenLastCalledWith("b", expect.any(Function));
  const open = vi.spyOn(f.app.sideChats, "open").mockResolvedValue(undefined as never);
  vi.spyOn(f.app.sideChats, "parentAvailable").mockReturnValue(true);
  expect(f.app.foundation.keybindings.run("openSideChat")).toBe(true);
  expect(open).toHaveBeenCalledWith("b");
  expect(shell.store.getState().coreView).toBe("automations");
  expect(f.app.foundation.keybindings.run("nextSession")).toBe(false);
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  shell.openHome();
  expect(watch).toHaveBeenLastCalledWith("a", expect.any(Function));
});
it("保存使用打开时的基线，未改规则不把90秒改成分钟；冲突保留草稿", async () => {
  const f = await fixture();
  f.a.open({ mode: "edit", automationId: "task-a" });
  f.a.patch({ name: "mine" });
  f.setTasks([scheduledTask("task-a", { title: "external" })]);
  await f.a.refresh();
  vi.mocked(f.service.schedules.update).mockRejectedValueOnce({
    code: "schedule_conflict",
  });
  expect(await f.a.save()).toBe(false);
  expect(f.a.store.getState().editor?.draft.name).toBe("mine");
  expect(f.service.schedules.update).toHaveBeenCalledWith(
    expect.objectContaining({ title: "task-a" }),
    expect.objectContaining({ title: "mine" }),
  );
  f.a.reload();
  expect(f.a.store.getState().pending?.kind).toBe("reload");
  f.a.confirmDiscard();
  expect(f.a.store.getState().editor?.draft.name).toBe("external");
});
it("手动设置只发送提示词，由模型创建任务；目录确认后改名", async () => {
  const f = await fixture(), gate = deferred<void>();
  await enableSending(f);
  vi.mocked(f.service.session.create).mockImplementationOnce(() => gate.promise);
  f.a.open({ mode: "create", suggestionId: "dailyBrief" });
  f.a.patch({ prompt: "Verify A\n  and B", newChatPerRun: true, archiveSuccessfulRuns: true });
  const saving = f.a.save();
  expect(await f.a.save()).toBe(false);
  gate.resolve();
  expect(await saving).toBe(true);
  const id = f.a.store.getState().creationSessionId!;
  expect(f.service.session.create).toHaveBeenCalledExactlyOnceWith(id, null);
  expect(f.service.session.setPermissionMode).toHaveBeenCalledWith(id, "autoReview");
  expect(f.service.session.setWebSearchEnabled).toHaveBeenCalledWith(id, true);
  expect(f.service.session.setDataSourceSelections).toHaveBeenCalledWith(id, []);
  expect(f.service.schedules.create).not.toHaveBeenCalled();
  expect(f.services.chat.streamMessage).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.services.chat.streamMessage.mock.calls[0])).toContain("archive_successful_runs");
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.a.store.getState().editor).toBeNull();
  f.setTasks([scheduledTask("new", { sessionId: id, title: "Named by model" })]);
  await f.a.refresh();
  await f.a.refresh();
  expect(f.service.session.rename).toHaveBeenCalledExactlyOnceWith(id, "Named by model");
  expect(f.a.store.getState().selected).toEqual({ taskId: "new", sessionId: id });
  expect(f.service.tracking!.trackScheduleCreate).toHaveBeenCalledExactlyOnceWith({ target: "existing_chat", repeat: "interval", suggestionId: "dailyBrief" });
});
it("引导设置开一份待发新对话：提示词只填进输入框，可改项目，发送后才在所选项目建会话并出现在首页", async () => {
  const f = await fixture();
  await enableSending(f);
  f.events.projects.emit({ ready: true, projects: [
    { id: "repo", name: "repo", folderPath: "/repo", createdAt: 1, updatedAt: 1 },
    { id: "far", name: "far", folderPath: "/far", device: "remote-1", createdAt: 1, updatedAt: 1 },
  ] });
  expect(await f.a.startGuided()).toBe(true);
  const id = f.a.store.getState().creationSessionId!;
  const workspace = f.app.workspace;
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled();
  expect(f.service.session.create).not.toHaveBeenCalled();
  expect(workspace.drafts.get(id).draft).toBe(automationSetupPrompt("zh-CN"));
  expect(f.app.threads.store.getState().focusRequest?.sessionId).toBe(id);
  // 首页当前会话不动；没发出前不列进首页侧栏，首页「新对话」也不复用这份草稿。
  expect(workspace.store.getState().currentSessionId).toBe("a");
  expect(workspace.getSession(id)?.pending).toBe(true);
  expect(workspace.visibleIds()).not.toContain(id);
  workspace.newChat();
  expect(workspace.store.getState().currentSessionId).not.toBe(id);
  workspace.selectSession("a");
  // 默认不选项目；只能选本机项目。
  expect(workspace.getSession(id)?.projectId).toBeNull();
  expect(workspace.isDetachedChat(id)).toBe(true);
  expect(workspace.setPendingProject(id, "far")).toBe(false);
  expect(workspace.setPendingProject(id, "repo")).toBe(true);
  // 改过草稿后离开再点一次：回到同一份草稿，项目与改过的内容都不动；清空后再点才重新填入。
  workspace.updateLocal(id, { draft: "每天早上提醒我看盘" });
  f.a.showSuggestions();
  expect(await f.a.startGuided()).toBe(true);
  expect(f.a.store.getState().creationSessionId).toBe(id);
  expect(workspace.getSession(id)?.projectId).toBe("repo");
  expect(workspace.drafts.get(id).draft).toBe("每天早上提醒我看盘");
  workspace.updateLocal(id, { draft: "" });
  expect(await f.a.startGuided()).toBe(true);
  expect(workspace.drafts.get(id).draft).toBe(automationSetupPrompt("zh-CN"));
  await f.app.composer.requestSubmit(id);
  expect(f.service.session.create).toHaveBeenCalledWith(id, "repo", undefined, undefined);
  expect(f.services.chat.streamMessage).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.services.chat.streamMessage.mock.calls[0])).toContain("帮我设置一个已安排任务");
  expect(workspace.getSession(id)?.pending).toBe(false);
  expect(workspace.visibleIds()).toContain(id);
  expect(workspace.store.getState().currentSessionId).toBe("a");
  expect(f.a.store.getState().creationSessionId).toBe(id);
  expect(f.a.store.getState().tasks.map(task => task.id)).toEqual(["task-a"]);
  expect(f.service.session.rename).not.toHaveBeenCalled();
  expect(f.service.session.archive).not.toHaveBeenCalled();
  expect(f.service.tracking!.trackScheduleCreate).not.toHaveBeenCalled();
  f.setTasks([scheduledTask("guided", { sessionId: id, newChatPerRun: true, kind: "daily", localTime: "09:00" } as Partial<ScheduleCatalogEntry>)]);
  await f.a.refresh();
  expect(f.service.tracking!.trackScheduleCreate).toHaveBeenCalledExactlyOnceWith({ target: "new_chat", repeat: "daily", suggestionId: undefined });
});
it("新建会话期间销毁不会发送迟到的消息", async () => {
  const f = await fixture(), gate = deferred<void>();
  f.a.open({ mode: "create" });
  f.a.patch({ prompt: "proof" });
  vi.mocked(f.service.session.create).mockImplementationOnce(() => gate.promise);
  const saving = f.a.save();
  f.app.dispose();
  gate.resolve();
  await saving;
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled();
  expect(f.a.store.getState().editor).toBeNull();
});
it("选中的任务被筛掉、搜不到或从目录删掉时回到工作建议，不自动选别的", async () => {
  const f = await fixture();
  const second = scheduledTask("second", { sessionId: "b", status: "paused" });
  const third = scheduledTask("third");
  f.setTasks([scheduledTask(), second, third]);
  await f.a.refresh();
  // 首次进入不自动选中，右侧显示工作建议。
  expect(f.a.store.getState().selected).toBeNull();
  f.a.select(f.a.task("task-a")!);
  f.a.setFilter("paused");
  expect(f.a.store.getState().selected).toBeNull();
  f.a.setFilter("all");
  expect(f.a.store.getState().selected).toBeNull();
  f.a.select(f.a.task("task-a")!);
  f.a.setSearch("no-such-task");
  expect(f.a.store.getState().selected).toBeNull();
  f.a.setSearch("");
  f.a.select(f.a.task("third")!);
  f.a.setFilter("active");
  expect(f.a.store.getState().selected?.taskId).toBe("third");
  f.setTasks([scheduledTask(), second]);
  await f.a.refresh();
  expect(f.a.store.getState().selected).toBeNull();
});
it("在已安排页再点左侧入口取消选中，之后的目录刷新也不自动选中", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask(), scheduledTask("second", { sessionId: "b" })]);
  await f.a.refresh();
  f.a.select(f.a.task("second")!);
  // 选中状态归应用实例：离开页面再回来（页面重挂）仍是这条。
  expect(f.a.store.getState().selected).toEqual({ taskId: "second", sessionId: "b" });
  f.a.showSuggestions();
  await f.a.refresh();
  expect(f.a.store.getState().selected).toBeNull();
});
it("投递按消息归组，初始目录不通知；停止不通知，焦点和现有提示守住 FIFO", async () => {
  vi.useFakeTimers();
  const f = await fixture(),
    registry = createFeatureRegistry(),
    features = createFeatureHost(registry, f.app),
    shell = createShell(f.app, features);
  cleanup.push(() => {
    shell.dispose();
    features.dispose();
    registry.dispose();
  });
  shell.windowChrome.store.setState({ focused: false });
  f.app.foundation.notices.showNotice("success", "foreground");
  const receipt = delivery("new-delivery");
  f.setTasks([
    scheduledTask("one", { lastDelivery: receipt }),
    scheduledTask("two", { lastDelivery: receipt }),
  ]);
  await f.a.refresh();
  await settle();
  await f.a.refresh();
  await settle();
  expect(f.service.schedules.deliveryOutcome).toHaveBeenCalledOnce();
  expect(f.service.schedules.deliveryOutcome).toHaveBeenCalledWith(
    "a",
    "new-delivery",
  );
  expect(f.service.session.create).not.toHaveBeenCalled();
  expect(f.a.store.getState().notices).toHaveLength(1);
  expect(
    f.services.foundation.notifications.notifyAutomationCompleted,
  ).toHaveBeenCalledOnce();
  shell.windowChrome.store.setState({ focused: true });
  expect(f.a.store.getState().notices).toHaveLength(1);
  vi.mocked(f.service.schedules.deliveryOutcome).mockResolvedValueOnce(
    "failed",
  );
  f.setTasks([scheduledTask("one", { lastDelivery: delivery("second") })]);
  await f.a.refresh();
  await settle();
  f.app.foundation.notices.dismissNotice();
  expect(f.app.foundation.notices.store.getState().notice?.message).toContain(
    "one、two",
  );
  expect(f.a.store.getState().notices).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.app.foundation.notices.store.getState().notice?.type).toBe("error");
  expect(f.a.store.getState().notices).toHaveLength(0);
  vi.mocked(f.service.schedules.deliveryOutcome).mockResolvedValueOnce(
    "stopped",
  );
  f.setTasks([scheduledTask("one", { lastDelivery: delivery("stopped") })]);
  await f.a.refresh();
  await settle();
  expect(f.a.store.getState().notices).toEqual([]);
});
it("通知与目录迟到不能在销毁后复活", async () => {
  const f = await fixture(),
    result = deferred<"completed">();
  vi.mocked(f.service.schedules.deliveryOutcome).mockImplementationOnce(
    () => result.promise,
  );
  f.setTasks([scheduledTask("task-a", { lastDelivery: delivery("pending") })]);
  await f.a.refresh();
  f.app.dispose();
  result.resolve("completed");
  await settle();
  expect(f.a.store.getState().notices).toEqual([]);
  expect(
    f.services.foundation.notifications.notifyAutomationCompleted,
  ).not.toHaveBeenCalled();
});
it("删除失败保留确认和草稿，接替会话后按新绑定重试，成功关闭本对象", async () => {
  const f = await fixture();
  f.a.open({ mode: "edit", automationId: "task-a" });
  f.a.patch({ name: "keep" });
  f.a.requestDelete(f.a.task("task-a")!);
  vi.mocked(f.service.schedules.remove).mockRejectedValueOnce(
    new Error("offline"),
  );
  expect(await f.a.remove()).toBe(false);
  expect(f.service.tracking!.trackScheduleDelete).not.toHaveBeenCalled();
  expect(f.a.store.getState().deleteTarget).toBeTruthy();
  expect(f.a.store.getState().editor?.draft.name).toBe("keep");
  f.setTasks([
    scheduledTask("task-a", {
      sessionId: "b",
    } as Partial<ScheduleCatalogEntry>),
  ]);
  await f.a.refresh();
  expect(f.a.store.getState().editor?.expected?.sessionId).toBe("b");
  expect(await f.a.remove()).toBe(true);
  expect(f.service.schedules.remove).toHaveBeenLastCalledWith(
    expect.objectContaining({ sessionId: "b" }),
  );
  expect(f.a.store.getState().editor).toBeNull();
  expect(f.service.tracking!.trackScheduleDelete).toHaveBeenCalledOnce();
});
it("暂停、恢复与立即运行在宿主确认后各报一次，失败不报", async () => {
  const f = await fixture(),
    tracking = f.service.tracking!;
  expect(await f.a.toggle(f.a.task("task-a")!)).toBe(true);
  expect(tracking.trackScheduleToggle).toHaveBeenLastCalledWith(false);
  expect(await f.a.toggle(f.a.task("task-a")!)).toBe(true);
  expect(tracking.trackScheduleToggle).toHaveBeenLastCalledWith(true);
  vi.mocked(f.service.schedules.trigger).mockRejectedValueOnce(
    new Error("offline"),
  );
  expect(await f.a.runNow(f.a.task("task-a")!)).toBe(false);
  expect(tracking.trackScheduleRunNow).not.toHaveBeenCalled();
  expect(await f.a.runNow(f.a.task("task-a")!)).toBe(true);
  expect(tracking.trackScheduleRunNow).toHaveBeenCalledOnce();
  expect(tracking.trackScheduleToggle).toHaveBeenCalledTimes(2);
});
it("编辑超长名称不提交，模型和两个开关保存到各自的宿主接口", async () => {
  const f = await fixture();
  f.a.open({ mode: "edit", automationId: "task-a" });
  f.a.patch({ name: "x".repeat(121) });
  expect(await f.a.save()).toBe(false);
  expect(f.service.schedules.update).not.toHaveBeenCalled();
  f.a.patch({ name: "New", newChatPerRun: true, archiveSuccessfulRuns: true,
    session: { ...f.a.store.getState().editor!.draft.session, reasoningEffort: "high" } });
  expect(await f.a.save()).toBe(true);
  expect(f.service.schedules.update).toHaveBeenCalledWith(expect.objectContaining({ title: "task-a" }),
    expect.objectContaining({ title: "New", newChatPerRun: true, archiveSuccessfulRuns: true }));
  expect(f.service.session.selectModel).toHaveBeenCalledWith("a", expect.objectContaining({ model: "flash" }));
});
it("新聊天投递的通知指向运行会话", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask("task-a", { lastDelivery: { ...delivery("new"), sessionId: "b" } })]);
  await f.a.refresh();
  await settle();
  expect(f.service.schedules.deliveryOutcome).toHaveBeenCalledWith("b", "new");
  expect(f.services.foundation.notifications.notifyAutomationCompleted).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "b" }));
});
it("点系统通知回到已安排页并选中这次运行，首页当前会话不变", async () => {
  const f = await fixture(), registry = createFeatureRegistry(), features = createFeatureHost(registry, f.app), shell = createShell(f.app, features);
  cleanup.push(() => { shell.dispose(); features.dispose(); registry.dispose(); });
  const notify = vi.mocked(f.services.foundation.notifications.notifyAutomationCompleted);
  notify.mockResolvedValueOnce(true);
  f.setTasks([scheduledTask("task-a", { newChatPerRun: true, lastDelivery: { ...delivery("run"), sessionId: "b" } })]);
  await f.a.refresh();
  await settle();
  const tag = (notify.mock.calls.at(-1)![0] as { tag?: string }).tag;
  expect(tag).toBeTruthy();
  f.events.notificationClick.emit({ tag: tag! });
  expect(shell.store.getState().coreView).toBe("automations");
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "b" });
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.app.foundation.notifications.store.getState().targetSessionId).toBeNull();
});
it("冷启动已有的投递只登记，不把历史结果重复通知", async () => {
  const f = await automationFixture([
    scheduledTask("old", { lastDelivery: delivery("before-open") }),
  ]);
  cleanup.push(() => f.app.dispose());
  await f.a.refresh();
  await settle();
  expect(f.service.schedules.deliveryOutcome).not.toHaveBeenCalled();
  expect(f.a.store.getState().notices).toEqual([]);
});
