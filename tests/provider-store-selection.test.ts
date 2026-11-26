import { afterEach, expect, test } from 'vitest';
import { createApplication } from '@/stores/react/application';
import type { ModelCatalogView } from '@/services/provider.service';
import { applicationFixture } from './helpers/react-application';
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

test("默认模型不在目录里时显示第一个可用的；之后的目录里有了就回到它", async () => {
  // 当前主体下没有托管扩展路由：临时用 FTAI 的第一个；切回原主体后恢复
  const store = await storeAfter(view(proxyDefault, ftai, cpa));
  expect(selection(store)).toBe("ftai/qwen3.7-plus");
  fixture.push!(view(proxyDefault, proxy, cpa));
  expect(selection(store)).toBe("managed-ext/deepseek-v4.1-flash");
});

test("登录的路由晚于第一份目录到达时，选择是默认模型，不是先到的第一项", async () => {
  expect(selection(await storeAfter(view(proxyDefault), view(proxyDefault, proxy, cpa)))).toBe("managed-ext/deepseek-v4.1-flash");
  expect(selection(await storeAfter(view(proxyDefault, cpa), view(proxyDefault, proxy, cpa)))).toBe("managed-ext/deepseek-v4.1-flash");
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

test("用户选过的模型优先于宿主的默认：路由消失时临时回退，再出现时回到用户选的", async () => {
  const store = await storeAfter(view(proxyDefault, proxy, ftai, cpa));
  await store.selectModel(store.store.getState().currentSessionId!, { providerName: "ftai", model: "deepseek-v4-flash" });
  fixture.push!(view(proxyDefault, proxy, cpa));
  expect(selection(store)).toBe("managed-ext/gpt-5.6");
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
