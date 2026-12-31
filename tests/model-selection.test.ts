import { afterEach, expect, test } from "vitest";
import type { ProviderEntry } from "@/types/provider.ts";
import { isModelAvailable, orchestratorModelName, resolveModelSelection, supportedEffort } from "@/lib/model-selection.ts";
import { managedExtensionFixture } from "./helpers/managed-extension.ts";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

const ftai: ProviderEntry = {
  name: "FtAi",
  baseUrl: "https://example.test/v1",
  keyType: "chat_completions",
  models: [
    { id: "gpt-a", name: "GPT A" },
    { id: "gpt-b", name: "GPT B" },
  ],
};

const fallback = { providerName: "FtAi", model: "gpt-a" };

test("快照仍可用时保留会话自己的选择", () => {
  expect(resolveModelSelection({ providers: [ftai] }, { providerName: "FtAi", model: "gpt-b" }, fallback)).toEqual({
    providerName: "FtAi",
    model: "gpt-b",
  });
});

test.each([
  { providerName: "Managed Ext", model: "gpt-a" },
  { providerName: "FtAi", model: "gpt-gone" },
  { model: "gpt-a" },
  { providerName: "FtAi" },
])("失效或不完整的会话选择不能由其他通道补齐：%o", (snapshot) => {
  expect(resolveModelSelection({ providers: [ftai] }, snapshot, fallback)).toEqual({ providerName: "", model: "" });
});

test("订阅与普通路由同名模型按完整快照恢复，不能在没有快照时继承订阅", () => {
  const paid = { ...ftai, name: "personal", subscription: true };
  const selected = { providerName: paid.name, model: "gpt-a" };
  expect(resolveModelSelection({ providers: [ftai, paid] }, selected, fallback)).toEqual(selected);
  expect(resolveModelSelection({ providers: [paid, ftai] }, fallback, selected)).toEqual(fallback);
  expect(resolveModelSelection({ providers: [paid, ftai] }, {}, selected)).toEqual({ providerName: "", model: "" });
});

test("老会话没有快照时回退到全局选择", () => {
  expect(resolveModelSelection({ providers: [ftai] }, {}, fallback)).toEqual(fallback);
  expect(isModelAvailable([ftai], undefined, undefined)).toBe(false);
});

// 账号托管路由（应用自己的 ftai 与扩展声明的 managed-ext）随登录主体整条替换。
const route = (name: string, ...models: string[]): ProviderEntry => ({ ...ftai, name, models: models.map((id) => ({ id, name: id })) }) as ProviderEntry;
const NONE = { providerName: "", model: "" };
const personalDefault = { providerName: "ftai", model: "flash" }, companyDefault = { providerName: "managed-ext", model: "flash" };
const personal = { providers: [route("ftai", "plus", "flash"), route("custom", "flash")], routeDefaultSelection: personalDefault };
const company = { providers: [route("managed-ext", "gpt", "flash"), route("custom", "flash")], routeDefaultSelection: companyDefault };

test("托管路由随组织互斥切换，或同一路由里原模型不在新清单时，改用新主体的默认模型", () => {
  cleanup.push(managedExtensionFixture());
  expect(resolveModelSelection(personal, { providerName: "managed-ext", model: "gpt" }, NONE)).toEqual(personalDefault);
  expect(resolveModelSelection(company, { providerName: "ftai", model: "plus" }, NONE)).toEqual(companyDefault);
  expect(resolveModelSelection(personal, { providerName: "ftai", model: "company-only" }, NONE)).toEqual(personalDefault);
  expect(resolveModelSelection(personal, { providerName: "ftai-finance-assistant", model: "gone" }, NONE)).toEqual(personalDefault);
  // 原来的选择还在时不动它
  expect(resolveModelSelection(personal, { providerName: "ftai", model: "plus" }, NONE)).toEqual({ providerName: "ftai", model: "plus" });
});

test("订阅、第三方提供方失效与记录不完整时不改用账号默认模型", () => {
  cleanup.push(managedExtensionFixture());
  for (const snapshot of [
    { providerName: "personal-subscription", model: "flash" },
    { providerName: "custom", model: "gone" },
    { providerName: "custom-gone", model: "flash" },
    { providerName: "ftai" },
    { model: "flash" },
  ]) expect(resolveModelSelection(personal, snapshot, personalDefault)).toEqual(NONE);
  // 没有注册扩展时，它的路由名只是个不认识的来源
  cleanup.splice(0).forEach((dispose) => dispose());
  expect(resolveModelSelection(personal, companyDefault, NONE)).toEqual(NONE);
});

test("账号默认模型没到、不在目录里，或指向订阅、第三方提供方时留空，不拿别的顶上", () => {
  const lost = { providerName: "ftai", model: "gone" }, { providers } = personal;
  expect(resolveModelSelection({ providers }, lost, NONE)).toEqual(NONE);
  expect(resolveModelSelection({ providers, routeDefaultSelection: { providerName: "ftai", model: "also-gone" } }, lost, NONE)).toEqual(NONE);
  expect(resolveModelSelection({ providers, routeDefaultSelection: { providerName: "custom", model: "flash" } }, lost, NONE)).toEqual(NONE);
  const paid = { ...route("ftai", "flash"), subscription: true };
  expect(resolveModelSelection({ providers: [paid], routeDefaultSelection: personalDefault }, lost, NONE)).toEqual(NONE);
});

test("推理强度只在模型支持这一档时带上", () => {
  const model = { reasoningEfforts: ["low", "high"] };
  expect(supportedEffort(model, "high")).toBe("high");
  expect(supportedEffort(model, "medium")).toBeUndefined();
  expect(supportedEffort({ reasoningEfforts: [] }, "high")).toBeUndefined();
  expect(supportedEffort(undefined, "high")).toBeUndefined();
  expect(supportedEffort(model, undefined)).toBeUndefined();
});

test("Orchestrator 会话按阶段给出实际在跑的模型名；执行模型不在目录里时用它的 id", () => {
  const provider = { name: "p", displayName: "P", models: [{ id: "strong", name: "Strong", reasoningEfforts: [] }] } as unknown as ProviderEntry;
  const pair = { planner: "strong", executor: "fast-hidden" };
  expect(orchestratorModelName(provider, pair, "planning")).toBe("Strong");
  expect(orchestratorModelName(provider, pair, "executing")).toBe("fast-hidden");
});
