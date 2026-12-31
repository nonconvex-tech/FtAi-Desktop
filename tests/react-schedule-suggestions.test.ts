import { afterEach, expect, it, vi } from "vitest";
import type { ScheduleSuggestion } from "@/types/host/schedule";
import type { AutomationServices } from "@/stores/react/automations";
import { automationFixture } from "./helpers/react-automations";
import { hostSession } from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const DAY = 24 * 60 * 60 * 1000;
const item = (title: string, patch: Partial<ScheduleSuggestion> = {}): ScheduleSuggestion => ({
  title, description: "说明", content: `内容 ${title}`, schedule: { repeat: "weekdays", time: "09:30" }, ...patch,
});
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function fixture(saved: unknown = null) {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const disk = { value: saved };
  const services = {
    persistence: { get: vi.fn(async () => disk.value), set: vi.fn(async (_key: string, value: unknown) => { disk.value = value; }) },
    suggest: vi.fn(async (): Promise<ScheduleSuggestion[] | null> => [item("一"), item("二")]),
    memories: vi.fn(async () => [{ title: "行业", description: "关注半导体" }]),
  };
  const f = await automationFixture([], services as unknown as AutomationServices["suggestions"]);
  cleanup.push(() => f.app.dispose());
  const s = f.a.suggestions!;
  return { ...f, ...services, disk, s, shown: () => { s.show(); return s.store.getState().shown.map(({ title }) => title); } };
}
const emit = (f: Awaited<ReturnType<typeof fixture>>, sessions: ReturnType<typeof hostSession>[]) =>
  f.events.sessions.emit({ ready: true, sessions, sideChats: [] });

it("只把用户自己在本机发起、有标题的对话交给宿主，新的在前，带上记忆目录", async () => {
  const f = await fixture();
  emit(f, [
    hostSession("old", { title: "旧对话", updatedAt: 1 }),
    hostSession("new", { title: "新对话标题", updatedAt: 2, archived: true }),
    hostSession("plugin", { title: "插件的", app: { profile: "x", listed: false, editable: true } }),
    hostSession("remote", { title: "远程的", device: "d" }),
    hostSession("untitled", { title: null }),
  ]);
  await f.s.start();
  const request = (f.suggest.mock.lastCall as unknown[])[0] as { chats: { title: string }[] };
  expect(request.chats.map((chat) => chat.title).filter((title) => title !== "a" && title !== "b")).toEqual(["新对话标题", "旧对话"]);
  expect(request).toMatchObject({ provider: "test", model: "flash", locale: "zh-CN", memories: ["行业: 关注半导体"] });
});

it("七天内不再生成，过期、换语言或换账号后重新生成", async () => {
  const saved = { generatedAt: Date.now() - 6 * DAY, locale: "zh-CN", account: null, items: [item("存着的")] };
  const f = await fixture(saved);
  f.suggest.mockClear();
  await f.s.start();
  expect(f.suggest).not.toHaveBeenCalled();
  expect(f.shown()).toEqual(["存着的"]);
  for (const change of [{ generatedAt: Date.now() - 8 * DAY }, { locale: "en-US" }, { account: "someone" }]) {
    f.disk.value = { ...saved, ...change };
    f.suggest.mockClear();
    await f.s.start();
    expect(f.suggest).toHaveBeenCalledOnce();
  }
  f.app.foundation.messages.apply("en-US");
  expect(f.shown()).toEqual([]);
});

it("失败或没有调用模型时不记，读不到记忆时照常生成", async () => {
  const f = await fixture();
  f.persistence.set.mockClear();
  f.suggest.mockRejectedValueOnce(new Error("offline"));
  await f.s.start();
  f.suggest.mockResolvedValueOnce(null);
  await f.s.start();
  expect(f.persistence.set).not.toHaveBeenCalled();
  f.memories.mockRejectedValueOnce(new Error("unreadable"));
  await f.s.start();
  expect(f.persistence.set).toHaveBeenCalledOnce();
});

it("模型一条都没给时也记下，七天内不再调用", async () => {
  const f = await fixture();
  f.disk.value = null;
  f.suggest.mockClear();
  f.suggest.mockResolvedValueOnce([]);
  await f.s.start();
  await f.s.start();
  expect(f.suggest).toHaveBeenCalledOnce();
  expect(f.shown()).toEqual([]);
});

it("看着页面时新结果不替换已显示的", async () => {
  const f = await fixture();
  expect(f.shown()).toEqual([]);
  await f.s.start();
  expect(f.s.store.getState().shown).toEqual([]);
  expect(f.shown()).toEqual(["一", "二"]);
});

it("点开时预填；取消保留推荐，改名后创建也去掉，埋点不带内容", async () => {
  const f = await fixture();
  await f.s.start();
  f.shown();
  const [first] = f.s.store.getState().shown;
  f.a.open({ mode: "create", suggestion: first });
  expect(f.a.store.getState().editor!.draft).toMatchObject({ name: "一", prompt: "内容 一", schedule: { repeat: "weekdays", time: "09:30" } });
  f.a.close(true);
  expect(f.shown()).toEqual(["一", "二"]);
  f.a.open({ mode: "create", suggestion: f.s.store.getState().shown[0] });
  f.a.patch({ name: "改过的名字" });
  vi.mocked(f.service.schedules.create).mockImplementationOnce(async (sessionId, input) => {
    const entry = { id: "made", sessionId, kind: "daily", title: input.title, prompt: input.prompt, status: "active", scheduledAt: "2030-01-01T08:00:00.000Z", time: "09:30:00.000", timeZone: "UTC" } as never;
    f.setTasks([entry]);
    return entry;
  });
  await f.a.save();
  expect(f.s.store.getState().shown.map(({ title }) => title)).toEqual(["二"]);
  expect((f.disk.value as { items: ScheduleSuggestion[] }).items.map(({ title }) => title)).toEqual(["二"]);
  expect(vi.mocked(f.service.tracking!.trackScheduleCreate).mock.lastCall![0]).toMatchObject({ suggestionId: "personalized" });
});

it("推荐带的项目名对上本机项目时预填，对不上时留空", async () => {
  const f = await fixture();
  f.events.projects.emit({ ready: true, projects: [{ id: "p1", name: "demo", folderPath: "/demo", createdAt: 0, updatedAt: 0 }] } as never);
  f.a.open({ mode: "create", suggestion: item("读项目", { project: "demo" }) });
  expect(f.a.store.getState().editor!.draft.session.projectId).toBe("p1");
  f.a.open({ mode: "create", suggestion: item("别的", { project: "gone" }) });
  expect(f.a.store.getState().editor!.draft.session.projectId).toBeNull();
});
