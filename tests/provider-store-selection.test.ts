import { afterEach, expect, test } from 'vitest';
import { createApplication } from '@/stores/react/application';
import type { ModelCatalogView } from '@/services/provider.service';
import { applicationFixture } from './helpers/react-application';
import { subscriptionFixture } from './helpers/subscription-provider';
import { modelsOn } from '@/stores/react/workspace';
import { isTaskModelUnavailable } from '@/stores/react/automations';
const fixture: {push?: (view: ModelCatalogView) => void} = {};
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(dispose => dispose()));
const provider = (name: string, ...models: string[]) => ({ name, models: models.map((id) => ({ id, name: id, reasoningEfforts: [] })) });
const cpa = provider("cpa", "deepseek-v4.1-flash");
const ftai = provider("ftai", "qwen3.7-plus", "deepseek-v4-flash");
const proxy = provider("managed-ext", "gpt-5.6", "deepseek-v4.1-flash");
const view = (defaultSelection: { providerName: string; model: string } | null, ...providers: ReturnType<typeof provider>[]): ModelCatalogView =>
  ({ providers, defaultSelection });
const proxyDefault = { providerName: "managed-ext", model: "deepseek-v4.1-flash" };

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
