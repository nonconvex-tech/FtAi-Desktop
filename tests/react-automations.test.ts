// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  automationFixture,
  delivery,
  scheduledTask,
} from "./helpers/react-automations";
import { deferred, hostSession } from "./helpers/react-application";
import { createShell } from "@/stores/react/shell";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createFeatureRegistry } from "@/stores/react/features";
import { clockFrequencyLabel } from "@/lib/schedule-timing";
import { hasUnavailableActiveTask, visibleTasks, type AutomationSort } from "@/stores/react/automations";
import { subscriptionFixture } from "./helpers/subscription-provider";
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
  vi.unstubAllGlobals();
});
async function fixture() {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const f = await automationFixture();
  cleanup.push(() => f.app.dispose());
  return f;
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
it("已安排页的 Goal 订阅与作用于对话的快捷键跟着右栏会话；改首页会话的快捷键不可用，切换会话的可用", async () => {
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
  expect(shell.store.getState().page.kind).toBe("automations");
  expect(f.app.foundation.keybindings.run("togglePinSession")).toBe(false);
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
  expect(f.app.foundation.keybindings.run("nextSession")).toBe(true);
  expect(shell.store.getState().page.kind).toBe("chat");
  f.app.workspace.selectSession("a");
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
it("筛选和搜索不影响选中的任务，从目录删掉时才取消选中，不自动选别的", async () => {
  const f = await fixture();
  const second = scheduledTask("second", { sessionId: "b", status: "paused" });
  const third = scheduledTask("third");
  f.setTasks([scheduledTask(), second, third]);
  await f.a.refresh();
  // 首次进入不自动选中，显示全宽列表。
  expect(f.a.store.getState().selected).toBeNull();
  f.a.select(f.a.task("task-a")!);
  f.a.setFilter("paused");
  expect(f.a.store.getState().selected?.taskId).toBe("task-a");
  f.a.setSearch("no-such-task");
  expect(f.a.store.getState().selected?.taskId).toBe("task-a");
  f.a.setSearch("");
  f.a.select(f.a.task("third")!);
  f.a.setFilter("active");
  expect(f.a.store.getState().selected?.taskId).toBe("third");
  f.setTasks([scheduledTask(), second]);
  await f.a.refresh();
  expect(f.a.store.getState().selected).toBeNull();
});
it("每周的频率不重复「周」字", async () => {
  const { messages } = (await fixture()).app.foundation;
  expect(clockFrequencyLabel({ repeat: "weekly", time: "17:00", weekdays: [1, 5] }, "zh-CN", messages.t)).toBe("每周一、周五 17:00");
});
it("按下次运行、最近运行和名称排序", () => {
  const ran = (deliveredAt: string) => ({ lastDelivery: { deliveredAt, scheduledAt: deliveredAt, messageId: deliveredAt } });
  const tasks = [
    scheduledTask("paused", { title: "C", status: "paused", scheduledAt: "2026-01-01T00:00:00.000Z", ...ran("2026-01-03T00:00:00.000Z") }),
    scheduledTask("later", { title: "B", scheduledAt: "2027-01-02T00:00:00.000Z" }),
    scheduledTask("soon", { title: "A", scheduledAt: "2026-12-31T00:00:00.000Z", ...ran("2026-01-02T00:00:00.000Z") }),
  ];
  const order = (sort?: AutomationSort) => visibleTasks(tasks, "all", "", sort).map(task => task.id);
  expect(order()).toEqual(["soon", "later", "paused"]);
  expect(order("recentRun")).toEqual(["paused", "soon", "later"]);
  expect(order("name")).toEqual(["soon", "later", "paused"]);
});
it("在已安排页再点左侧入口取消选中，之后的目录刷新也不自动选中", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask(), scheduledTask("second", { sessionId: "b" })]);
  await f.a.refresh();
  f.a.select(f.a.task("second")!);
  // 选中状态归应用实例：离开页面再回来（页面重挂）仍是这条。
  expect(f.a.store.getState().selected).toEqual({ taskId: "second", sessionId: "b" });
  f.a.showList();
  await f.a.refresh();
  expect(f.a.store.getState().selected).toBeNull();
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
it("删除别的任务时正在看的任务不变，删除正在看的才回到全宽列表", async () => {
  const f = await fixture();
  f.setTasks([scheduledTask(), scheduledTask("other", { sessionId: "b" })]);
  await f.a.refresh();
  f.a.select(f.a.task("task-a")!);
  f.a.requestDelete(f.a.task("other")!);
  expect(await f.a.remove()).toBe(true);
  expect(f.a.store.getState().selected?.taskId).toBe("task-a");
  f.a.requestDelete(f.a.task("task-a")!);
  expect(await f.a.remove()).toBe(true);
  expect(f.a.store.getState().selected).toBeNull();
  // 看着任务时开始新建，再删掉那个任务：新建的聊天不关。
  f.setTasks([scheduledTask()]);
  await f.a.refresh();
  f.a.select(f.a.task("task-a")!);
  f.a.store.setState({ creationSessionId: "b" });
  f.a.requestDelete(f.a.task("task-a")!);
  expect(await f.a.remove()).toBe(true);
  expect(f.a.store.getState().creationSessionId).toBe("b");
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
it("立即运行只锁被点的任务：同一任务不接第二次，其他任务照常可操作", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const f = await automationFixture([scheduledTask("task-a"), scheduledTask("task-b")]);
  cleanup.push(() => f.app.dispose());
  await f.a.refresh();
  const gate = deferred<void>();
  vi.mocked(f.service.schedules.trigger).mockImplementationOnce(() => gate.promise);
  const first = f.a.runNow(f.a.task("task-a")!);
  expect(f.a.store.getState()).toMatchObject({ busy: null, busyTasks: ["task-a"] });
  expect(await f.a.runNow(f.a.task("task-a")!)).toBe(false);
  f.a.open({ mode: "edit", automationId: "task-a" });
  expect(await f.a.save()).toBe(false);
  expect(f.service.schedules.update).not.toHaveBeenCalled();
  f.a.close(true);
  expect(await f.a.toggle(f.a.task("task-b")!)).toBe(true);
  expect(f.a.store.getState().busyTasks).toEqual(["task-a"]);
  gate.resolve();
  expect(await first).toBe(true);
  expect(f.a.store.getState().busyTasks).toEqual([]);
  expect(f.service.schedules.trigger).toHaveBeenCalledOnce();
});
it("普通对话可以选择订阅，但已安排会话与任务编辑器不能使用同一条订阅路由", async () => {
  const f = await fixture();
  cleanup.push(subscriptionFixture().unregister);
  const paid = { name: "personal", displayName: "Personal", subscription: true, models: [{ id: "flash", name: "Flash", reasoningEfforts: [] }] };
  f.events.models.emit({ providers: [paid], defaultSelection: null });
  const choice = { providerName: paid.name, model: "flash" };
  expect(await f.app.workspace.selectModel("a", choice)).toBe(false);
  expect(await f.app.workspace.selectModel("b", choice)).toBe(true);
  f.a.open({ mode: "edit", automationId: "task-a" });
  f.a.patch({ session: { ...f.a.store.getState().editor!.draft.session, ...choice } });
  expect(await f.a.save()).toBe(false);
  expect(f.a.store.getState().error).toBe("automations.validation.modelUnavailable");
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
it("点任务完成的系统通知回到已安排页，选中那次投递的会话，首页的会话不动", async () => {
  const f = await fixture(), registry = createFeatureRegistry(), features = createFeatureHost(registry, f.app), shell = createShell(f.app, features);
  cleanup.push(() => { shell.dispose(); features.dispose(); registry.dispose(); });
  f.app.chatNavigation.openSession("a");
  shell.openSettings("general");
  await f.a.refresh();
  const notify = vi.mocked(f.services.foundation.notifications.notifyAutomationCompleted).mockResolvedValue(true);
  f.setTasks([scheduledTask("task-a", { lastDelivery: { ...delivery("run"), sessionId: "b" } })]);
  await f.a.refresh();
  await settle();
  f.events.notificationClick.emit({ tag: notify.mock.calls[0]![0].tag! });
  expect(shell.store.getState()).toEqual({ mode: "work", page: { kind: "automations" }, settings: null });
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "b", messageId: "run" });
  expect(f.app.workspace.store.getState().currentSessionId).toBe("a");
});
it("立即运行后等目录里出现新的一次才切过去，期间换了任务就不切", async () => {
  const f = await fixture();
  const task = scheduledTask("task-a", { newChatPerRun: true, lastDelivery: { ...delivery("run-1"), sessionId: "a" } });
  const other = scheduledTask("other", { sessionId: "b" });
  const second = { ...task, lastDelivery: { ...delivery("run-2"), sessionId: "b" } };
  f.setTasks([task, other]);
  await f.a.refresh();
  f.a.select(task);
  await f.a.runNow(task);
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "a" });
  f.setTasks([second, other]);
  await f.a.refresh();
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "b", messageId: "run-2" });
  // 不是点出来的运行不打断正在看的内容。
  f.setTasks([{ ...task, lastDelivery: { ...delivery("run-3"), sessionId: "a" } }, other]);
  await f.a.refresh();
  expect(f.a.store.getState().selected?.messageId).toBe("run-2");
  await f.a.runNow(task);
  f.a.select(other);
  f.setTasks([second, other]);
  await f.a.refresh();
  expect(f.a.store.getState().selected?.taskId).toBe("other");
});
it("正在看的运行聊天被删除时改看最近一次运行，那条也不在时看创建任务的聊天", async () => {
  const f = await fixture();
  f.events.sessions.emit({ ready: true, sessions: ["a", "b", "c"].map(id => hostSession(id)), sideChats: [] });
  const task = scheduledTask("task-a", { newChatPerRun: true, lastDelivery: { ...delivery("run-2"), sessionId: "c" } });
  f.setTasks([task]);
  await f.a.refresh();
  f.a.select(task, "b");
  f.app.workspace.removeSession("b");
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "c" });
  f.app.workspace.removeSession("c");
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "a" });
});
it("在某次运行的聊天里编辑重发，选中跟到接替它的新聊天", async () => {
  const f = await fixture();
  f.events.sessions.emit({ ready: true, sessions: ["a", "b", "c"].map(id => hostSession(id)), sideChats: [] });
  const task = scheduledTask("task-a", { newChatPerRun: true, lastDelivery: { ...delivery("run"), sessionId: "b" } });
  f.setTasks([task]);
  await f.a.refresh();
  f.a.select(task);
  expect(await f.app.replacements.replace("b", "c")).toBe(true);
  expect(f.a.store.getState().selected).toEqual({ taskId: "task-a", sessionId: "c" });
});
it("模型不可用时点继续或立即运行都弹出提示，任务不变", async () => {
  const f = await fixture();
  f.events.sessions.emit({ ready: true, sessions: [hostSession("a", { model: { providerName: "test", model: "gone" } }), hostSession("b")], sideChats: [] });
  const paused = scheduledTask("task-a", { status: "paused" });
  const { notices, messages } = f.app.foundation;
  for (const act of [f.a.toggle, f.a.runNow]) {
    notices.store.setState({ notice: null });
    expect(await act(paused)).toBe(false);
    expect(notices.store.getState().notice?.message).toBe(messages.t("automations.errors.modelUnavailable"));
  }
  expect(f.service.schedules.resume).not.toHaveBeenCalled();
  expect(f.service.schedules.trigger).not.toHaveBeenCalled();
});
it("账号切换导致开启中任务的模型不可用时亮红点且拒绝立即运行，换回可用模型后红点消失", async () => {
  const f = await fixture();
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession("a", { model: { providerName: "test", model: "flash" } }),
      hostSession("b"),
    ],
    sideChats: [],
  });
  const state = f.app.workspace.store.getState();
  // 初始会话 a 的模型在可用目录里 -> 不亮红点
  expect(hasUnavailableActiveTask(f.a.store.getState().tasks, state.sessions, state.models.providers, state.ready)).toBe(false);

  // 切换账号后原模型不在目录里 -> active 任务触发红点，paused 任务不触发
  const otherProviders = [{ name: "other", displayName: "Other", models: [{ id: "m2", name: "M2", reasoningEfforts: [] }] }];
  expect(hasUnavailableActiveTask(f.a.store.getState().tasks, state.sessions, otherProviders, true)).toBe(true);
  expect(hasUnavailableActiveTask([scheduledTask("task-a", { status: "paused" })], state.sessions, otherProviders, true)).toBe(false);

  // 手动立即运行收到宿主 model_unavailable -> 展示明确的更换模型报错
  vi.mocked(f.service.schedules.trigger).mockRejectedValueOnce({ code: "model_unavailable" });
  expect(await f.a.runNow(f.a.task("task-a")!)).toBe(false);
  expect(f.a.store.getState().error).toBe("automations.errors.modelUnavailable");

  // 切回原账号或更换模型后红点消失
  expect(hasUnavailableActiveTask(f.a.store.getState().tasks, state.sessions, state.models.providers, true)).toBe(false);
});
