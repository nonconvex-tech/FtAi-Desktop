import { afterEach, expect, test } from 'vitest';
import { createApplication } from '@/stores/react/application';
import type { ModelCatalogView } from '@/services/provider.service';
import { applicationFixture } from './helpers/react-application';
import { subscriptionFixture } from './helpers/subscription-provider';
import { managedExtensionFixture } from './helpers/managed-extension';
import { hostSession } from './helpers/react-application';
import { modelsOn, sessionSelectionOf } from '@/stores/react/workspace';
import { isTaskModelUnavailable } from '@/stores/react/automations';
const fixture: {push?: (view: ModelCatalogView) => void} = {};
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(dispose => dispose()));
const provider = (name: string, ...models: string[]) => ({ name, models: models.map((id) => ({ id, name: id, reasoningEfforts: [] })) });
const cpa = provider("cpa", "deepseek-v4.1-flash");
const ftai = provider("ftai", "qwen3.7-plus", "deepseek-v4-flash");
const proxy = provider("managed-ext", "gpt-5.6", "deepseek-v4.1-flash");
const paidRoute = { ...proxy, name: "personal", subscription: true };
const view = (defaultSelection: { providerName: string; model: string } | null, ...providers: ReturnType<typeof provider>[]): ModelCatalogView =>
  ({ providers, defaultSelection });
const proxyDefault = { providerName: "managed-ext", model: "deepseek-v4.1-flash" };
const ftaiDefault = { providerName: "ftai", model: "deepseek-v4-flash" };
/** 企业席位与个人账号各自的目录：托管路由互斥，默认模型由服务端按主体给；`saved` 是宿主存着的上一次选择。 */
const company = (saved: { providerName: string; model: string } | null = proxyDefault) => ({ ...view(saved, proxy, cpa), routeDefaultSelection: proxyDefault });
const personal = (saved: { providerName: string; model: string } | null = proxyDefault) => ({ ...view(saved, ftai, cpa), routeDefaultSelection: ftaiDefault });

/** 新的 store（相当于重启后），依次收到这些目录。 */
async function storeAfter(...views: ModelCatalogView[]) {
  const f = applicationFixture(), app = createApplication(f.services);
  cleanup.push(app.dispose); await app.ready;
  fixture.push = f.events.models.emit;
  for (const next of views) f.events.models.emit(next);
  return app.workspace;
}
const selection = (store: Awaited<ReturnType<typeof storeAfter>>) => {
  const choice = store.store.getState().selection;
  return `${choice.providerName}/${choice.model}`;
};

test("已存默认服务商不在目录时留空，不借用其他服务商同名模型；目录恢复后再选回", async () => {
  const store = await storeAfter(view(proxyDefault, ftai, cpa));
  expect(selection(store)).toBe("/");
  fixture.push!(view(proxyDefault, proxy, cpa));
  expect(selection(store)).toBe("managed-ext/deepseek-v4.1-flash");
});

test("登录的路由晚于第一份目录到达时，选择是默认模型，不是先到的第一项", async () => {
  expect(selection(await storeAfter(view(proxyDefault), view(proxyDefault, proxy, cpa)))).toBe("managed-ext/deepseek-v4.1-flash");
  expect(selection(await storeAfter(view(proxyDefault, cpa), view(proxyDefault, proxy, cpa)))).toBe("managed-ext/deepseek-v4.1-flash");
});

test("订阅目录与插件独立到达：可用时只供本机选择，旧代撤销或失效后保留选择但禁止发送", async () => {
  const paid = { ...proxy, name: 'personal', subscription: true };
  const choice = { providerName: paid.name, model: 'deepseek-v4.1-flash' };
  const catalog = view(choice, paid, cpa);
  const store = await storeAfter(catalog);
  const id = store.store.getState().currentSessionId!;
  expect(selection(store)).toBe('/');
  expect(await store.selectModel(id, choice)).toBe(false);
  const sub = subscriptionFixture(false);
  cleanup.push(sub.unregister);
  expect(await store.selectModel(id, choice)).toBe(false);
  sub.publish(true);
  expect(selection(store)).toBe('/');
  expect(await store.selectModel(id, choice)).toBe(true);
  expect(selection(store)).toBe('/');
  expect(isTaskModelUnavailable(store.getSession(id)!, store.store.getState().models.providers, true)).toBe(true);
  store.applyDeviceModels('device', catalog);
  expect(modelsOn(store.store.getState(), 'device').models.providers).toEqual([cpa]);
  sub.publish(false);
  expect(store.store.getState().models.providers).toEqual([cpa]);
  expect(store.getSession(id)).toMatchObject({ selectedProviderName: paid.name, selectedModel: choice.model });
  sub.publish(true);
  expect(store.store.getState().models.providers).toEqual([paid, cpa]);
  sub.unregister();
  expect(store.store.getState().models.providers).toEqual([cpa]);
  expect(selection(store)).toBe('/');
});

test("从未选过模型时跳过首行订阅；只有订阅时不自动选择", async () => {
  const paid = { ...proxy, name: 'personal', subscription: true };
  cleanup.push(subscriptionFixture().unregister);
  expect(selection(await storeAfter(view(null, paid, cpa)))).toBe('cpa/deepseek-v4.1-flash');
  expect(selection(await storeAfter(view(null, paid)))).toBe('/');
});

test("宿主没有默认模型时显示第一个可用的，目录为空时清空", async () => {
  expect(selection(await storeAfter(view(null, proxy, cpa)))).toBe("managed-ext/gpt-5.6");
  expect(selection(await storeAfter(view(null)))).toBe("/");
});

test("经过内部账号、退出、外部账号三份目录，与重启后直接收到外部账号的目录结果相同", async () => {
  const longLived = await storeAfter(view(proxyDefault, proxy, cpa), view(proxyDefault, cpa), view(proxyDefault, ftai, cpa));
  const restarted = await storeAfter(view(proxyDefault, ftai, cpa));
  expect(selection(longLived)).toBe(selection(restarted));
});

test("切换组织后新对话改用新主体的默认模型：一直开着与切换后重启结果相同，切回来恢复原来选的", async () => {
  cleanup.push(managedExtensionFixture());
  const picked = { providerName: "managed-ext", model: "gpt-5.6" };
  const store = await storeAfter(company());
  const draft = store.store.getState().currentSessionId!;
  await store.selectModel(draft, picked);
  // 路由先撤下、新的还没到时留空，不落到先到的第三方提供方
  fixture.push!(view(picked, cpa));
  expect(selection(store)).toBe("/");
  fixture.push!(personal(picked));
  expect(selection(store)).toBe("ftai/deepseek-v4-flash");
  expect(sessionSelectionOf(store.store.getState(), draft)).toEqual(ftaiDefault);
  fixture.push!(company(picked));
  expect(selection(store)).toBe("managed-ext/gpt-5.6");
  expect(sessionSelectionOf(store.store.getState(), draft)).toEqual(picked);
  expect(selection(await storeAfter(view(picked, cpa), personal(picked)))).toBe("ftai/deepseek-v4-flash");
});

test("扩展晚于模型目录注册时，按新的托管判定重算新对话与会话的选择", async () => {
  const store = await storeAfter(personal());
  const id = store.store.getState().currentSessionId!;
  store.applyCatalog({ ready: true, sessions: [hostSession("s", { model: proxyDefault })], sideChats: [] });
  store.applyDeviceModels("device", personal());
  expect(selection(store)).toBe("/");
  let notified = 0;
  cleanup.push(store.store.subscribe(() => { notified++; }));
  cleanup.push(managedExtensionFixture());
  expect(selection(store)).toBe("ftai/deepseek-v4-flash");
  expect(modelsOn(store.store.getState(), "device").selection).toEqual(ftaiDefault);
  for (const session of [id, "s"]) expect(sessionSelectionOf(store.store.getState(), session)).toEqual(ftaiDefault);
  expect(notified).toBeGreaterThan(0);
});

test("存着的是失效的订阅或第三方提供方时，有账号默认模型也留空", async () => {
  cleanup.push(managedExtensionFixture());
  for (const saved of [{ providerName: "cpa", model: "gone" }, { providerName: "removed", model: "m" }, { providerName: "personal", model: "gpt-5.6" }])
    expect(selection(await storeAfter(personal(saved)))).toBe("/");
  cleanup.push(subscriptionFixture().unregister);
  expect(selection(await storeAfter({ ...personal({ providerName: "personal", model: "gpt-5.6" }), providers: [paidRoute, ftai] }))).toBe("/");
});

test("已有会话改用新主体的默认模型但不改记录，已安排任务的会话仍要用户重选", async () => {
  cleanup.push(managedExtensionFixture());
  const store = await storeAfter(company());
  store.applyCatalog({ ready: true, sessions: [
    hostSession("chat", { model: proxyDefault }), hostSession("task", { model: proxyDefault }), hostSession("own", { model: { providerName: "cpa", model: "gone" } }),
  ], sideChats: [] });
  store.store.setState({ scheduledSessionIds: new Set(["task"]) });
  fixture.push!(personal());
  const now = (id: string) => sessionSelectionOf(store.store.getState(), id);
  expect(now("chat")).toEqual(ftaiDefault);
  expect(now("own")).toEqual({ providerName: "", model: "" });
  expect(now("task")).toEqual({ providerName: "", model: "" });
  // 任务的可用性检查看会话的记录，不看改用的模型
  for (const id of ["chat", "task"]) {
    expect(store.getSession(id)).toMatchObject({ selectedProviderName: "managed-ext", selectedModel: "deepseek-v4.1-flash" });
    expect(isTaskModelUnavailable(store.getSession(id)!, store.store.getState().models.providers, true)).toBe(true);
  }
  fixture.push!(company());
  for (const id of ["chat", "task"]) expect(now(id)).toEqual(proxyDefault);
});

test("远程设备上的对话只按那台设备自己的目录改用默认模型", async () => {
  cleanup.push(managedExtensionFixture());
  const store = await storeAfter(personal());
  store.applyCatalog({ ready: true, sessions: [hostSession("r", { device: "device", model: { providerName: "managed-ext", model: "gone" } })], sideChats: [] });
  const now = () => sessionSelectionOf(store.store.getState(), "r");
  expect(now()).toEqual({ providerName: "", model: "" });
  store.applyDeviceModels("device", view(proxyDefault, proxy));
  expect(now()).toEqual({ providerName: "", model: "" });
  store.applyDeviceModels("device", company());
  expect(now()).toEqual(proxyDefault);
});

test("用户选过的模型优先于宿主的默认：路由消失时留空，再出现时回到用户选的", async () => {
  const store = await storeAfter(view(proxyDefault, proxy, ftai, cpa));
  await store.selectModel(store.store.getState().currentSessionId!, { providerName: "ftai", model: "deepseek-v4-flash" });
  fixture.push!(view(proxyDefault, proxy, cpa));
  expect(selection(store)).toBe("/");
  fixture.push!(view(proxyDefault, proxy, ftai, cpa));
  expect(selection(store)).toBe("ftai/deepseek-v4-flash");
});

test("没选过时跟随宿主默认的变化（如导入写下旧版的默认）", async () => {
  const store = await storeAfter(view(proxyDefault, proxy, cpa));
  fixture.push!(view({ providerName: "cpa", model: "deepseek-v4.1-flash" }, proxy, cpa));
  expect(selection(store)).toBe("cpa/deepseek-v4.1-flash");
});

test("新对话默认用 Orchestrator 时选目录里的那一项；那一项不在目录里时回到规划模型", async () => {
  const pair = { planner: "deepseek-v4.1-flash", executor: "gpt-5.6" };
  const withOrchestrators = { ...proxy, models: [...proxy.models,
    { id: "orchestrator:deep", name: "Orchestrator (Deep)", reasoningEfforts: [], orchestrator: pair },
    { id: "orchestrator:quick", name: "Orchestrator (Quick)", reasoningEfforts: [], orchestrator: pair },
  ] };
  const store = await storeAfter({ ...view(proxyDefault, withOrchestrators, cpa), defaultOrchestrator: "orchestrator:quick" });
  expect(selection(store)).toBe("managed-ext/orchestrator:quick");
  fixture.push!({ ...view(proxyDefault, proxy, cpa), defaultOrchestrator: "orchestrator:quick" });
  expect(selection(store)).toBe("managed-ext/deepseek-v4.1-flash");
  fixture.push!(view(proxyDefault, withOrchestrators, cpa));
  expect(selection(store)).toBe("managed-ext/deepseek-v4.1-flash");
});
