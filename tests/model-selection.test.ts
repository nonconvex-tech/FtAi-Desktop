import { expect, test } from "vitest";
import type { ProviderEntry } from "@/types/provider.ts";
import { isModelAvailable, orchestratorModelName, resolveModelSelection, supportedEffort } from "@/lib/model-selection.ts";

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
  expect(resolveModelSelection([ftai], { providerName: "FtAi", model: "gpt-b" }, fallback)).toEqual({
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
  expect(resolveModelSelection([ftai], snapshot, fallback)).toEqual({ providerName: "", model: "" });
});

test("订阅与普通路由同名模型按完整快照恢复，不能在没有快照时继承订阅", () => {
  const paid = { ...ftai, name: "personal", subscription: true };
  const selected = { providerName: paid.name, model: "gpt-a" };
  expect(resolveModelSelection([ftai, paid], selected, fallback)).toEqual(selected);
  expect(resolveModelSelection([paid, ftai], fallback, selected)).toEqual(fallback);
  expect(resolveModelSelection([paid, ftai], {}, selected)).toEqual({ providerName: "", model: "" });
});

test("老会话没有快照时回退到全局选择", () => {
  expect(resolveModelSelection([ftai], {}, fallback)).toEqual(fallback);
  expect(isModelAvailable([ftai], undefined, undefined)).toBe(false);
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
  const providers = [{
    name: "p", displayName: "P",
    models: [
      { id: "strong", name: "Strong", reasoningEfforts: [] },
      { id: "orchestrator:default", name: "Orchestrator", reasoningEfforts: [], orchestrator: { planner: "strong", executor: "fast-hidden" } },
    ],
  }] as unknown as ProviderEntry[];
  const selected = { providerName: "p", model: "orchestrator:default" };
  expect(orchestratorModelName(providers, selected, "planning")).toBe("Strong");
  expect(orchestratorModelName(providers, selected, "executing")).toBe("fast-hidden");
  expect(orchestratorModelName(providers, { providerName: "p", model: "strong" }, "planning")).toBeUndefined();
  expect(orchestratorModelName([], selected, "planning")).toBeUndefined();
});
