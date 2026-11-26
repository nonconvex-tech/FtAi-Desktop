import { afterEach, expect, it, vi } from "vitest";
import { createApplication } from "@/stores/react/application";
import { createCapabilityMarket } from "@/stores/react/capability-market";
import { createPluginManagement } from "@/stores/react/plugin-management";
import {
  capabilitiesFixture,
  testSkill,
  testPack,
} from "./helpers/react-capabilities";
import { deferred, hostSession } from "./helpers/react-application";
import { PluginManagerError } from "@/services/plugin-manager.service";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const clean: (() => void)[] = [];
afterEach(() => {
  for (const stop of clean.splice(0).reverse()) stop();
  vi.useRealTimers();
});
const tick = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};
async function fixture() {
  const f = capabilitiesFixture(),
    app = createApplication(f.services);
  clean.push(() => app.dispose());
  await app.ready;
  await tick();
  return { ...f, app, cap: app.capabilities! };
}
it("能力管理刷新同一 composer，包内条目保留归属，Skill 更改刷新已打开输入框", async () => {
  const f = await fixture();
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession("a", { cwd: "/repo" })],
    sideChats: [],
  });
  f.app.workspace.selectSession("a");
  await f.app.composer.loadSkills("a", "/repo");
  vi.mocked(f.capabilities.packs.list).mockResolvedValue([testPack()]);
  vi.mocked(f.capabilities.skills.list).mockResolvedValue({
    skills: [testSkill(), testSkill("pack:proof/skill", "proof@manual")],
    issues: [],
  });
  await f.cap.refresh();
  expect(f.app.composer.store.getState().packs[0].id).toBe("proof@manual");
  expect(f.cap.store.getState().skills[1].pack).toBe("proof@manual");
  const before = vi.mocked(f.services.composer.chat.listSkills).mock.calls
    .length;
  await f.cap.setSkillEnabled("/proof/SKILL.md", false);
  expect(f.services.composer.chat.listSkills).toHaveBeenCalledTimes(before + 1);
  expect(f.capabilities.tracking.trackSkillToggle).toHaveBeenCalledWith(
    "/proof/SKILL.md",
    false,
  );
});
it("旧 cwd 的 Skill 读取不能覆盖新对象，销毁后撤订阅且不发布迟到结果", async () => {
  const f = await fixture(),
    old = deferred<any>();
  vi.mocked(f.capabilities.skills.list)
    .mockImplementationOnce(() => old.promise)
    .mockResolvedValueOnce({ skills: [testSkill("new")], issues: [] });
  const first = f.cap.refresh(),
    second = f.cap.refresh();
  await second;
  old.resolve({ skills: [testSkill("old")], issues: [] });
  await first;
  expect(f.cap.store.getState().skills[0].id).toBe("new");
  f.app.dispose();
  expect(f.skills.handlers.size).toBe(0);
  expect(f.plugins.handlers.size).toBe(0);
});
it("同一安装只能提交一次，取消只取消对应安装，失败保留重试入口", async () => {
  const f = await fixture(),
    pack = deferred<any>(),
    skill = deferred<any>();
  let packSignal: AbortSignal | undefined, skillSignal: AbortSignal | undefined;
  vi.mocked(f.capabilities.packs.install).mockImplementation(
    async (_s, _o, control) => {
      packSignal = control?.signal;
      return pack.promise;
    },
  );
  vi.mocked(f.capabilities.skills.install).mockImplementation(
    async (_s, control) => {
      skillSignal = control?.signal;
      return skill.promise;
    },
  );
  const a = f.cap.installPack({ type: "local", path: "/pack" }),
    b = f.cap.installSkill({ type: "local", path: "/skill" });
  await f.cap.installPack({ type: "local", path: "/duplicate" });
  expect(f.capabilities.packs.install).toHaveBeenCalledTimes(1);
  f.cap.cancelInstall("pack");
  expect(packSignal?.aborted).toBe(true);
  expect(skillSignal?.aborted).toBe(false);
  pack.reject(new DOMException("Aborted", "AbortError"));
  skill.resolve("/skill/SKILL.md");
  await Promise.all([a, b]);
  expect(f.cap.store.getState().busy.size).toBe(0);
  vi.mocked(f.capabilities.skills.setEnabled).mockRejectedValueOnce(
    new Error("offline"),
  );
  await expect(f.cap.setSkillEnabled("skill", false)).rejects.toThrow(
    "offline",
  );
  expect(f.cap.store.getState().error).toBeInstanceOf(Error);
});
it("MCP 独立与包内同名开关分别寻址，OAuth 推送优先于登录返回", async () => {
  const f = await fixture(),
    login = deferred<string>();
  vi.mocked(f.capabilities.mcp.login).mockReturnValue(login.promise);
  const pending = f.cap.login("proof");
  f.services.composer.mcp.onEvent.mock.calls.at(-1)?.[0]({
    type: "oauth",
    name: "proof",
    success: true,
  });
  login.resolve("https://example.com");
  await pending;
  expect(f.cap.store.getState().oauth.proof).toEqual({
    pending: false,
    success: true,
    error: undefined,
  });
  await f.cap.setMcpEnabled("same", false, "proof@manual");
  expect(f.capabilities.mcp.setEnabled).toHaveBeenCalledWith(
    "same",
    false,
    "proof@manual",
  );
});
it("详情读取器作废旧结果并支持 StrictMode 重新建立，最终释放后不写回", async () => {
  const f = await fixture(),
    old = deferred<string>();
  vi.mocked(f.capabilities.skills.readDocument)
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce("new");
  const reader = f.cap.document("/proof"),
    first = reader.refresh();
  reader.dispose();
  reader.activate();
  await reader.refresh();
  old.resolve("old");
  await first;
  expect(reader.store.getState().data).toBe("new");
  reader.dispose();
});
it("市场复用新鲜缓存，撤观察器中止请求，切账号清空并拒绝旧请求", async () => {
  const pending = deferred<any>(),
    signals: AbortSignal[] = [],
    fetch = vi.fn(async ({ signal }: { signal?: AbortSignal } = {}) => {
      signals.push(signal!);
      return pending.promise;
    });
  const market = createCapabilityMarket(fetch);
  clean.push(() => market.dispose());
  market.setIdentity("A");
  market.setActive(true);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(1);
  market.setIdentity("B");
  await tick();
  expect(signals[0].aborted).toBe(true);
  pending.resolve({ plugins: [] });
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  market.setActive(false);
  market.setActive(true);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  market.dispose();
});
it("市场五分钟过期重新获取，错误只重试一次，关闭后无剩余观察者", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ({ plugins: [] })),
    market = createCapabilityMarket(fetch);
  clean.push(() => market.dispose());
  market.setIdentity("A");
  market.setActive(true);
  await tick();
  market.setActive(false);
  vi.advanceTimersByTime(300_001);
  market.setActive(true);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  market.setActive(false);
  const failure = vi.fn(async () => {
      throw new Error("offline");
    }),
    second = createCapabilityMarket(failure);
  clean.push(() => second.dispose());
  second.setIdentity("A");
  second.setActive(true);
  await tick();
  await vi.advanceTimersByTimeAsync(1100);
  expect(failure).toHaveBeenCalledTimes(2);
  expect(second.store.getState().error).toBeInstanceOf(Error);
});
it("升级直接交给宿主，不在界面停用或重启；操作后读取最新列表", async () => {
  const f = capabilitiesFixture(), manager = createPluginManagement(f.management);
  clean.push(() => manager.dispose());
  vi.mocked(f.management.listPlugins).mockResolvedValue([{ name: "@test/proof", version: "2", description: null, enabled: false, problem: null, contractIssue: null, capabilities: null }]);
  expect(await manager.install("@test/proof@2")).toBe(true);
  expect(f.management.installPlugin).toHaveBeenCalledExactlyOnceWith("@test/proof@2");
  expect(f.management.setPluginEnabled).not.toHaveBeenCalled();
  expect(manager.store.getState().plugins[0]?.enabled).toBe(false);
});
it("写入断连不补发，刷新失败可重试；操作互斥与销毁后的迟到结果不落状态", async () => {
  const f = capabilitiesFixture(), manager = createPluginManagement(f.management);
  clean.push(() => manager.dispose());
  vi.mocked(f.management.installPlugin).mockRejectedValue(new PluginManagerError("operationFailed", "disconnected"));
  expect(await manager.install("proof")).toBe(false);
  expect(f.management.installPlugin).toHaveBeenCalledTimes(1);
  expect(f.management.listPlugins).toHaveBeenCalledTimes(1);
  expect(manager.store.getState().error).toBeInstanceOf(PluginManagerError);
  const wait = deferred<void>();
  vi.mocked(f.management.installPlugin).mockReturnValue(wait.promise);
  const next = manager.install("proof");
  expect(await manager.setEnabled("proof", true)).toBe(false);
  manager.dispose();
  const before = manager.store.getState();
  wait.resolve(); await next;
  expect(manager.store.getState()).toBe(before);
  expect(f.management.listPlugins).toHaveBeenCalledTimes(1);
});
it("新列表覆盖先发后到的旧读取，功能开关按包名提交", async () => {
  const f = capabilitiesFixture(), manager = createPluginManagement(f.management);
  clean.push(() => manager.dispose());
  const old = deferred<any[]>();
  vi.mocked(f.management.listPlugins).mockReturnValueOnce(old.promise);
  const pending = manager.refresh();
  await manager.toggleFeature({ name: "@test/feature", enabled: true, title: { en: "Feature" }, description: null }, false);
  expect(f.management.setFeaturePluginEnabled).toHaveBeenCalledExactlyOnceWith("@test/feature", false);
  old.resolve([{ name: "stale" }]); await pending;
  expect(manager.store.getState().plugins).toEqual([]);
});


it("功能开关按插件各自记进行中：不同插件可同时切换，失败抛出且结束后重读列表", async () => {
  const f = capabilitiesFixture(), manager = createPluginManagement(f.management);
  clean.push(() => manager.dispose());
  const first = deferred<void>(),
    plugin = (name: string) => ({ name, enabled: true, title: { en: name }, description: null });
  vi.mocked(f.management.setFeaturePluginEnabled)
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error("denied"));
  const one = manager.toggleFeature(plugin("@test/one"), false);
  await manager.toggleFeature(plugin("@test/one"), false);
  expect(f.management.setFeaturePluginEnabled).toHaveBeenCalledOnce();
  await expect(manager.toggleFeature(plugin("@test/two"), false)).rejects.toThrow("denied");
  expect([...manager.store.getState().togglingFeatures]).toEqual(["@test/one"]);
  first.resolve(); await one;
  expect(manager.store.getState().togglingFeatures.size).toBe(0);
  expect(manager.store.getState().operation).toBeNull();
  expect(f.management.listFeaturePlugins).toHaveBeenCalledTimes(2);
});

it("插件登记的 MCP 保留在工具目录，但不能误当作可编辑的用户服务器", async () => {
  const f = await fixture();
  f.app.composer.store.setState({ servers: [{ name: "journal", provider: "sample-plugin", config: {}, state: "ready", authStatus: "unsupported", tools: [] }] });
  expect(f.cap.valid({ tab: "mcp", id: "journal", editor: "edit" })).toBe(false);
  f.app.composer.store.setState({ servers: [...f.app.composer.store.getState().servers, { name: "journal", config: { command: "user" }, state: "ready", authStatus: "unsupported", tools: [] }] });
  expect(f.cap.valid({ tab: "mcp", id: "journal", editor: "edit" })).toBe(true);
});
it("安装技能后按安装路径报技能 id，只报来源类型；安装失败不报", async () => {
  const f = await fixture();
  vi.mocked(f.capabilities.skills.install)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce("/new/SKILL.md");
  vi.mocked(f.capabilities.skills.list).mockResolvedValue({ skills: [testSkill(), testSkill("/new/SKILL.md")], issues: [] });
  await expect(f.cap.installSkill({ type: "local", path: "/Users/me/skill" })).rejects.toThrow("offline");
  expect(f.capabilities.tracking.trackSkillInstall).not.toHaveBeenCalled();
  expect(await f.cap.installSkill({ type: "local", path: "/Users/me/skill" })).toBe("/new/SKILL.md");
  expect(f.capabilities.tracking.trackSkillInstall).toHaveBeenCalledExactlyOnceWith("/new/SKILL.md", "local");
});
