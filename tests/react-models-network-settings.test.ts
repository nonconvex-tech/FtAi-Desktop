import { expect, it, vi } from "vitest";
import {
  createModelsSettings,
  defaultModelProtocol,
  filterCatalogModels,
  parseProviderTokens,
  renameModel,
  type ProviderDraftModel,
} from "@/stores/react/models-settings";
import { createNetworkSettings } from "@/stores/react/network-settings";
import type { ProviderService } from "@/services/provider.service";
import type { CustomProvider, ProviderEndpoint } from "@/types/provider";
import {
  PROVIDER_BRANDS,
  PROVIDER_PRESETS,
  brandRegionOptions,
  defaultBrandPreset,
  findProviderPreset,
  magpieEndpoints,
  magpiePort,
  validMagpiePort,
  previewEndpointUrl,
  resolveBrandPreset,
  type ProviderPreset,
} from "@/lib/provider-presets";
import type { ProxyConfigView } from "@/services/network-proxy.service";
import { createNotices } from "@/stores/react/notices";
import { deferred } from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
/** 只有一个 Chat Completions 地址。 */
const at = (baseUrl: string): ProviderEndpoint[] => [
  { api: "openai-completions", baseUrl },
];
const provider: CustomProvider = {
  id: "one",
  displayName: "One",
  endpoints: at("https://example.test"),
  apiKeyConfigured: true,
  keyless: false,
  models: [{ id: "m1", maxTokens: 1000 }],
  headers: {},
};
function modelsFixture() {
  let list = [provider];
  const notices = createNotices(),
    service: ProviderService = {
      onCatalogChanged: vi.fn(),
      onDeviceCatalogs: vi.fn(),
      refreshManagedModels: vi.fn(),
      listCustomProviders: vi.fn(async () => list),
      detectMagpie: vi.fn(async () => ({ port: 51001, version: "test" })),
      saveCustomProvider: vi.fn(async () => "one"),
      deleteCustomProvider: vi.fn(async () => {}),
      discoverModels: vi.fn(async () => [{ id: "m1" }, { id: "m2" }]),
    };
  const services = {
    provider: service,
    openExternal: vi.fn(async () => {}),
  };
  const model = createModelsSettings(
    services,
    () => list,
    (value) => {
      list = value;
    },
    notices,
    (key) => key,
  );
  return {
    model,
    services,
    notices,
    dispose() {
      model.dispose();
      notices.dispose();
    },
  };
}
it("供应商发现晚到不覆盖换走的编辑器，改连接字段后旧发现不再生效", async () => {
  const f = modelsFixture(),
    result = deferred<{ id: string }[]>();
  f.services.provider.discoverModels = vi.fn(() => result.promise);
  f.model.edit("one");
  const wait = f.model.discover();
  f.model.update({ endpoints: at("https://other.test") });
  result.resolve([{ id: "late" }]);
  await wait;
  expect(f.model.store.getState().editor?.models[0].id).toBe("m1");
  expect(f.model.store.getState().connection).toBe("unknown");
  const second = deferred<{ id: string }[]>();
  vi.mocked(f.services.provider.discoverModels).mockReturnValueOnce(
    second.promise,
  );
  const discovery = f.model.discover();
  f.model.create(null);
  second.resolve([{ id: "late" }]);
  await discovery;
  expect(f.model.store.getState().editor?.models).toEqual([]);
  f.dispose();
});
it("模型发现保留已编辑容量与选中态，目录独立缓存且不强行取消未返回项", async () => {
  const f = modelsFixture();
  f.model.edit("one");
  f.model.update({
    models: [
      {
        ...f.model.store.getState().editor!.models[0],
        maxTokens: "2k",
        selected: true,
      },
    ],
  });
  await f.model.discover();
  // 已有模型刷新时只同步已有项，不把目录里的 m2 灌入已选列表
  expect(f.model.store.getState().editor?.models).toHaveLength(1);
  expect(f.model.store.getState().editor?.models[0]).toMatchObject({
    id: "m1",
    maxTokens: "2k",
    selected: true,
    change: null,
  });
  expect(f.model.store.getState().catalog.map((item) => item.id)).toEqual([
    "m1",
    "m2",
  ]);
  // 从目录勾选 m2 后加入列表，再次点击移出
  f.model.toggleCatalogModel({ id: "m2", name: "Model 2" });
  expect(f.model.store.getState().editor?.models.map((item) => item.id)).toEqual([
    "m1",
    "m2",
  ]);
  // 再次刷新时 m1 未出现在目录里：打上 removed 提示但保留其选中态，避免误删别名/手填模型
  vi.mocked(f.services.provider.discoverModels).mockResolvedValueOnce([
    { id: "m2" },
  ]);
  await f.model.discover();
  expect(
    f.model.store.getState().editor?.models.find((model) => model.id === "m1"),
  ).toMatchObject({ selected: true, change: "removed" });
  f.model.toggleCatalogModel({ id: "m2" });
  expect(f.model.store.getState().editor?.models.map((item) => item.id)).toEqual([
    "m1",
  ]);
  f.dispose();
});
it("OpenRouter 与大目录首次发现不擅自预选，改为引导弹窗挑选并缓存全量目录；目录搜索支持多关键词与优先级排序", async () => {
  const f = modelsFixture();
  f.model.create(preset("openrouter"));
  f.model.update({ apiKey: "not-a-real-key" });
  vi.mocked(f.services.provider.discoverModels).mockResolvedValueOnce([
    { id: "openai/gpt-5", name: "OpenAI: GPT-5" },
    { id: "~anthropic/claude-sonnet-latest", name: "Anthropic: Claude Sonnet Latest" },
    { id: "google/gemini-2.5-pro", name: "Google: Gemini 2.5 Pro", contextWindow: 1000000 },
  ]);
  expect(await f.model.discover()).toBe("pick");
  expect(f.model.store.getState().editor?.models).toEqual([]);
  expect(f.model.store.getState().catalog).toHaveLength(3);
  // 重复打开弹窗拉目录命中缓存，不重复发请求
  await f.model.fetchCatalog({ silent: true });
  expect(f.services.provider.discoverModels).toHaveBeenCalledTimes(1);
  // 目录过滤：空查询推荐置顶；多关键词按精确/前缀/段首排序
  expect(
    filterCatalogModels(
      f.model.store.getState().catalog,
      "",
      preset("openrouter").featuredModels,
    ).map((item) => item.id),
  ).toEqual([
    "~anthropic/claude-sonnet-latest",
    "openai/gpt-5",
    "google/gemini-2.5-pro",
  ]);
  expect(
    filterCatalogModels(f.model.store.getState().catalog, "gemini pro").map(
      (item) => item.id,
    ),
  ).toEqual(["google/gemini-2.5-pro"]);
  // 非聚合但返回超过 12 个模型的大目录（如 OpenAI/百炼）同样不自动全选
  f.model.create(preset("openai"));
  f.model.update({ apiKey: "not-a-real-key" });
  vi.mocked(f.services.provider.discoverModels).mockResolvedValueOnce(
    Array.from({ length: 15 }, (_, index) => ({ id: `gpt-${index + 1}` })),
  );
  expect(await f.model.discover()).toBe("pick");
  expect(f.model.store.getState().editor?.models).toEqual([]);
  expect(f.model.store.getState().catalog).toHaveLength(15);
  // 修改连接字段后目录缓存失效
  f.model.update({ apiKey: "changed-key" });
  expect(f.model.store.getState().catalogLoaded).toBe(false);
  expect(f.model.store.getState().catalog).toEqual([]);
  f.dispose();
});
it("能力开关：已保存的照保存的，新加的默认开，获取到的清单写明了的照清单", async () => {
  const f = modelsFixture();
  // 已保存的模型没写能力，按不支持
  f.model.edit("one");
  expect(f.model.store.getState().editor?.models[0]).toMatchObject({
    id: "m1",
    images: false,
    reasoning: false,
  });
  // 从目录勾选的新模型：清单写明不收图的保持关，没写的默认开；已有的模型不变
  f.model.toggleCatalogModel({ id: "m2", images: false });
  expect(f.model.store.getState().editor?.models).toMatchObject([
    { id: "m1", images: false, reasoning: false },
    { id: "m2", images: false, reasoning: true },
  ]);
  // 手工添加的新行插到顶部且默认开，关掉的项保存时不写
  f.model.addModel();
  const added = f.model.store.getState().editor!.models[0];
  expect(added).toMatchObject({ images: true, reasoning: true, expanded: true });
  f.model.update({
    models: [
      { ...added, id: "m3", images: false },
      ...f.model.store.getState().editor!.models.slice(1),
    ],
  });
  await f.model.save();
  const saved = vi.mocked(f.services.provider.saveCustomProvider).mock.calls[0][0]
    .models;
  expect(saved.find((item) => item.id === "m3")).toEqual({
    id: "m3",
    name: "m3",
    reasoning: true,
    api: "openai-completions",
  });
  f.dispose();
  // 新服务里预设带的模型默认开
  const g = modelsFixture();
  g.model.create(preset("kimiCodeCn"));
  expect(g.model.store.getState().editor?.models[0]).toMatchObject({
    id: "kimi-for-coding",
    images: true,
    reasoning: true,
  });
  g.dispose();
});
it("回复长度：默认不写，选了的照写，不是 GPT 或协议没有这个参数时不写", async () => {
  const f = modelsFixture();
  f.model.edit("one");
  const base = f.model.store.getState().editor!.models[0];
  expect(base.verbosity).toBe("auto");
  f.model.update({
    endpoints: [
      { api: "openai-completions", baseUrl: "https://a.example/v1" },
      { api: "anthropic-messages", baseUrl: "https://a.example/anthropic" },
    ],
    models: [
      { ...base, uid: "a", id: "gpt-5" },
      { ...base, uid: "b", id: "openai/gpt-6", verbosity: "low" },
      { ...base, uid: "c", id: "gpt-6", verbosity: "low", api: "anthropic-messages" },
      { ...base, uid: "d", id: "gpt-4.1", verbosity: "low" },
      { ...base, uid: "e", id: "qwen", verbosity: "low" },
    ],
  });
  await f.model.save();
  const saved = vi.mocked(f.services.provider.saveCustomProvider).mock.calls[0][0]
    .models;
  expect(saved.map((item) => item.verbosity)).toEqual([
    undefined,
    "low",
    undefined,
    undefined,
    undefined,
  ]);
  f.dispose();
});
it("保存重复点击合并、失败保留密钥草稿，成功清空并复用稳定路由", async () => {
  const f = modelsFixture(),
    save = deferred<string>();
  f.model.edit("one");
  f.model.update({ name: "Changed", apiKey: "not-a-real-key" });
  vi.mocked(f.services.provider.saveCustomProvider).mockReturnValueOnce(
    save.promise,
  );
  const waiting = f.model.save();
  expect(await f.model.save()).toBeNull();
  expect(f.services.provider.saveCustomProvider).toHaveBeenCalledOnce();
  save.reject(new Error("denied"));
  expect(await waiting).toBeNull();
  expect(f.model.store.getState().editor?.apiKey).toBe("not-a-real-key");
  await f.model.save();
  expect(f.model.store.getState().editor?.apiKey).toBe("");
  expect(
    vi.mocked(f.services.provider.saveCustomProvider).mock.calls[1][0].id,
  ).toBe("one");
  f.dispose();
});
it("保存提交调用时的快照，保存中仍可编辑与发现；校验中仍可保存", async () => {
  const f = modelsFixture(),
    save = deferred<string>(),
    found = deferred<{ id: string }[]>();
  f.model.edit("one");
  vi.mocked(f.services.provider.saveCustomProvider).mockReturnValueOnce(
    save.promise,
  );
  const saving = f.model.save();
  f.model.update({ name: "Later" });
  expect(f.model.store.getState().editor?.name).toBe("Later");
  expect(
    vi.mocked(f.services.provider.saveCustomProvider).mock.calls[0][0]
      .displayName,
  ).toBe("One");
  vi.mocked(f.services.provider.discoverModels).mockReturnValueOnce(
    found.promise,
  );
  const discovering = f.model.discover();
  expect(f.model.store.getState().connection).toBe("checking");
  save.resolve("one");
  await saving;
  found.resolve([{ id: "m1" }]);
  await discovering;
  vi.mocked(f.services.provider.discoverModels).mockReturnValueOnce(
    new Promise(() => {}),
  );
  void f.model.discover();
  expect(f.model.store.getState().connection).toBe("checking");
  expect(await f.model.save()).toBe("one");
  expect(f.services.provider.saveCustomProvider).toHaveBeenCalledTimes(2);
  f.dispose();
});
it("供应商校验不提交空模型、无协议地址或重复名；token容量不接受无穷大", async () => {
  const f = modelsFixture();
  f.model.create(null);
  f.model.update({ name: "One", apiKey: "test", endpoints: at("https://new.test") });
  expect(await f.model.save()).toBeNull();
  f.model.update({ name: "New", endpoints: at("file:///tmp") });
  expect(await f.model.save()).toBeNull();
  f.model.update({ endpoints: at("https://new.test") });
  expect(await f.model.save()).toBeNull();
  expect(f.services.provider.saveCustomProvider).not.toHaveBeenCalled();
  expect(parseProviderTokens("1.5m")).toBe(1500000);
  expect(parseProviderTokens("9".repeat(400))).toBeUndefined();
  f.dispose();
});
const preset = (id: ProviderPreset["id"]) =>
  PROVIDER_PRESETS.find((item) => item.id === id)!;
it("编辑已有服务时按地址认回预设，认不出的按自定义服务", async () => {
  const f = modelsFixture();
  vi.mocked(f.services.provider.listCustomProviders).mockResolvedValueOnce([
    provider,
    { ...provider, id: "ds", displayName: "DS", endpoints: at("https://API.deepseek.com/") },
  ]);
  await f.model.refresh();
  f.model.edit("ds");
  expect(f.model.store.getState().editor?.preset?.id).toBe("deepseek");
  f.model.edit("one");
  expect(f.model.store.getState().editor?.preset).toBeNull();
  f.dispose();
});
it("Magpie 的端口只接受有效的十进制值，普通本机服务不会被当作 Magpie", () => {
  for (const port of ["1", "3425", "65535"]) {
    expect(validMagpiePort(port)).toBe(true);
    const endpoints = magpieEndpoints(port);
    expect(magpiePort(endpoints)).toBe(port);
    expect(findProviderPreset(endpoints)).toBeNull();
    expect(findProviderPreset(endpoints, "magpie")?.id).toBe("magpie");
  }
  for (const invalid of ["", "0", "-1", "01", "1.2", "65536", "80@remote"]) {
    expect(validMagpiePort(invalid)).toBe(false);
  }
});
it("Magpie 只导入用户勾选的模型，保留路由组 ID 和动态端口", async () => {
  const f = modelsFixture();
  f.model.create(preset("magpie"));
  await Promise.resolve();
  const endpoints = magpieEndpoints("51001");
  expect(f.model.store.getState().editor?.endpoints).toEqual(endpoints);
  const group = { id: "group/claude", api: "openai-completions" as const };
  vi.mocked(f.services.provider.discoverModels).mockResolvedValueOnce([group, { id: "p/b" }]);
  expect(await f.model.discover()).toBe("pick");
  expect(f.model.store.getState().editor?.models).toEqual([]);
  f.model.toggleCatalogModel(group);
  await f.model.save();
  expect(f.model.store.getState().editor).toMatchObject({
    preset: { id: "magpie" }, keyless: true, apiKey: "", endpoints,
    models: [{ id: group.id, api: group.api, contextWindow: "" }],
  });
  f.dispose();
});
it("手工改端口使在途的探测失效，换端口后不复用旧目录", async () => {
  const f = modelsFixture();
  const late = deferred<{ port: number; version: string }>();
  vi.mocked(f.services.provider.detectMagpie).mockReturnValueOnce(late.promise);
  f.model.create(preset("magpie"));
  f.model.setMagpiePort("4403");
  late.resolve({ port: 3425, version: "stale" });
  await late.promise;
  expect(f.model.store.getState().editor?.endpoints).toEqual(magpieEndpoints("4403"));
  expect(await f.model.discover()).toBe("pick");
  f.model.setMagpiePort("0");
  expect(f.model.store.getState().catalog).toEqual([]);
  expect(await f.model.discover()).toBeNull();
  f.dispose();
});
it("内置预设均可从已保存的配置唯一认回", () => {
  const covered = new Set<ProviderPreset["id"]>();
  for (const brand of PROVIDER_BRANDS) {
    for (const id of brand.presets) covered.add(id);
  }
  for (const item of PROVIDER_PRESETS) {
    const saved = item.id === "magpie" ? item.id : undefined;
    expect(findProviderPreset(item.endpoints, saved)?.id).toBe(item.id);
    expect(covered.has(item.id)).toBe(true);
  }
});
it("按品牌聚合选默认变体与切换方案/区域：按语言优先区域，切换保留已填 API Key 并刷新端点与预填模型", () => {
  const bailian = PROVIDER_BRANDS.find((item) => item.id === "bailian")!;
  expect(defaultBrandPreset(bailian, "cn", new Set()).id).toBe("bailianCn");
  expect(defaultBrandPreset(bailian, "global", new Set()).id).toBe("bailianGlobal");
  expect(defaultBrandPreset(bailian, "cn", new Set(["bailianCn"])).id).toBe("bailianTokenPlanCn");
  // 腾讯云 Coding Plan 仅单地域，切换后区域选项为空且能准确落到该变体
  expect(brandRegionOptions("tencent", "codingPlan", "cn")).toEqual([]);
  expect(brandRegionOptions("tencent", "tokenPlan", "global")).toEqual(["global", "cn"]);
  expect(resolveBrandPreset("tencent", "codingPlan", "global", "global")?.id).toBe(
    "tencentCodingPlan",
  );
  // 在新建页切换同品牌变体时保留已输入的 API Key，不重挂载表单，更新端点与预填模型
  const f = modelsFixture();
  f.model.create(preset("kimiCn"));
  const serial = f.model.store.getState().editor!.serial;
  f.model.update({ apiKey: "not-a-real-key" });
  f.model.switchPreset(preset("kimiCodeCn"));
  expect(f.model.store.getState().editor).toMatchObject({
    serial,
    preset: { id: "kimiCodeCn" },
    apiKey: "not-a-real-key",
    endpoints: preset("kimiCodeCn").endpoints,
    models: [{ id: "kimi-for-coding" }],
  });
  expect(f.model.store.getState().connection).toBe("unknown");
  f.dispose();
});
it("按宿主协议规则预览拼接后的请求地址，非法或空地址返回 null", () => {
  expect(
    previewEndpointUrl("openai-completions", "https://api.z.ai/api/coding/paas/v4/"),
  ).toBe("https://api.z.ai/api/coding/paas/v4/chat/completions");
  expect(previewEndpointUrl("openai-responses", "https://api.openai.com/v1")).toBe(
    "https://api.openai.com/v1/responses",
  );
  expect(previewEndpointUrl("anthropic-messages", "https://api.anthropic.com/")).toBe(
    "https://api.anthropic.com/v1/messages",
  );
  expect(previewEndpointUrl("anthropic-messages", "https://gw.test/v1/")).toBe(
    "https://gw.test/v1/messages",
  );
  expect(
    previewEndpointUrl(
      "google-generative-ai",
      "https://generativelanguage.googleapis.com/v1beta/",
    ),
  ).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse",
  );
  expect(previewEndpointUrl("openai-completions", "")).toBeNull();
  expect(previewEndpointUrl("openai-completions", "file:///tmp")).toBeNull();
});
it("认回预设要第一个地址的协议与地址都对上：第一个是 OpenRouter 的 Anthropic 接口的按自定义服务", async () => {
  const f = modelsFixture();
  vi.mocked(f.services.provider.listCustomProviders).mockResolvedValueOnce([
    provider,
    { ...provider, id: "or", endpoints: [{ api: "anthropic-messages", baseUrl: "https://openrouter.ai/api/v1" }] },
    { ...provider, id: "an", endpoints: [{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }] },
    { ...provider, id: "gm", endpoints: [{ api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }] },
  ]);
  await f.model.refresh();
  f.model.edit("or");
  expect(f.model.store.getState().editor?.preset).toBeNull();
  f.model.edit("an");
  expect(f.model.store.getState().editor?.preset?.id).toBe("anthropic");
  f.model.edit("gm");
  expect(f.model.store.getState().editor?.preset?.id).toBe("gemini");
  f.model.create(preset("anthropic"));
  expect(f.model.store.getState().editor).toMatchObject({
    endpoints: [{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }],
  });
  f.model.create(preset("gemini"));
  expect(f.model.store.getState().editor).toMatchObject({
    endpoints: [{ api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }],
  });
  f.dispose();
});
it("模型的默认协议按 id 认：Claude 走 Anthropic Messages、Gemini 走 Gemini API、GPT-5 起走 Responses，没有那个地址时走第一个", () => {
  const all: ProviderEndpoint[] = [
    { api: "openai-completions", baseUrl: "https://gw.test/v1" },
    { api: "openai-responses", baseUrl: "https://gw.test/v1" },
    { api: "anthropic-messages", baseUrl: "https://gw.test" },
    { api: "google-generative-ai", baseUrl: "https://gw.test/v1beta" },
  ];
  const cases: [string, string][] = [
    ["anthropic/claude-haiku-4.5", "anthropic-messages"],
    ["~anthropic/claude-sonnet-latest", "anthropic-messages"],
    ["Claude-Opus-5", "anthropic-messages"],
    ["gemini-3.1-pro-preview", "google-generative-ai"],
    ["google/gemini-2.5-flash", "google-generative-ai"],
    ["openai/gpt-5", "openai-responses"],
    ["openai/gpt-5.1-codex", "openai-responses"],
    ["gpt-6-mini", "openai-responses"],
    ["gpt-10", "openai-responses"],
    ["openai/gpt-4o", "openai-completions"],
    ["openai/gpt-oss-120b", "openai-completions"],
    ["deepseek/deepseek-v4-flash", "openai-completions"],
    ["", "openai-completions"],
  ];
  for (const [id, api] of cases) expect([id, defaultModelProtocol(id, all)]).toEqual([id, api]);
  // 服务没有那个协议的地址：走第一个
  expect(defaultModelProtocol("claude-sonnet-4.6", at("https://gw.test/v1"))).toBe("openai-completions");
  expect(defaultModelProtocol("gpt-5", [all[2], all[0]])).toBe("anthropic-messages");
  // 改 id：协议还是默认值时跟着走，用户选过的不动
  const row = { id: "", api: "openai-completions" } as ProviderDraftModel;
  expect(renameModel(row, "anthropic/claude-haiku-4.5", all).api).toBe("anthropic-messages");
  expect(
    renameModel({ ...row, id: "claude", api: "openai-completions" }, "claude-2", all).api,
  ).toBe("openai-completions");
});
it("已接入的预设服务打开时换上预设现在的地址；删掉一个地址时走它的模型改回第一个", async () => {
  const f = modelsFixture();
  // 之前只有 Chat Completions 地址的 OpenRouter：认得出，表单换上预设的地址，已存的模型协议不变
  vi.mocked(f.services.provider.listCustomProviders).mockResolvedValueOnce([
    {
      ...provider,
      id: "or",
      endpoints: at("https://openrouter.ai/api/v1"),
      models: [{ id: "anthropic/claude-sonnet-4.6", api: "openai-completions" }],
    },
    {
      ...provider,
      endpoints: [
        { api: "openai-completions", baseUrl: "https://gw.test/v1" },
        { api: "anthropic-messages", baseUrl: "https://gw.test" },
      ],
      models: [
        { id: "m1", api: "openai-completions" },
        { id: "claude", api: "anthropic-messages" },
      ],
    },
  ]);
  await f.model.refresh();
  f.model.edit("or");
  expect(f.model.store.getState().editor).toMatchObject({
    preset: { id: "openrouter" },
    endpoints: preset("openrouter").endpoints,
    models: [{ id: "anthropic/claude-sonnet-4.6", api: "openai-completions" }],
  });
  f.model.edit("one");
  const editor = f.model.store.getState().editor!;
  expect(editor.models.map((model) => model.api)).toEqual([
    "openai-completions",
    "anthropic-messages",
  ]);
  f.model.update({ endpoints: editor.endpoints.slice(0, 1) });
  expect(
    f.model.store.getState().editor!.models.map((model) => model.api),
  ).toEqual(["openai-completions", "openai-completions"]);
  // 改了地址，上次的连接结论作废
  expect(f.model.store.getState().connection).toBe("unknown");
  f.dispose();
});
it("按宿主协议规则预览拼接后的请求地址，非法或空地址返回 null", () => {
  expect(
    previewEndpointUrl("openai-completions", "https://api.z.ai/api/coding/paas/v4/"),
  ).toBe("https://api.z.ai/api/coding/paas/v4/chat/completions");
  expect(previewEndpointUrl("openai-responses", "https://api.openai.com/v1")).toBe(
    "https://api.openai.com/v1/responses",
  );
  expect(previewEndpointUrl("anthropic-messages", "https://api.anthropic.com/")).toBe(
    "https://api.anthropic.com/v1/messages",
  );
  expect(previewEndpointUrl("anthropic-messages", "https://gw.test/v1/")).toBe(
    "https://gw.test/v1/messages",
  );
  expect(
    previewEndpointUrl(
      "google-generative-ai",
      "https://generativelanguage.googleapis.com/v1beta/",
    ),
  ).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse",
  );
  expect(previewEndpointUrl("openai-completions", "")).toBeNull();
  expect(previewEndpointUrl("openai-completions", "file:///tmp")).toBeNull();
});
it("自定义请求头：照保存的列出，获取模型与保存都带上，空名字的行不算", async () => {
  const f = modelsFixture();
  vi.mocked(f.services.provider.listCustomProviders).mockResolvedValueOnce([
    { ...provider, headers: { "anthropic-beta": "context-1m-2025-08-07" } },
  ]);
  await f.model.refresh();
  f.model.edit("one");
  expect(f.model.store.getState().editor?.headers).toEqual([
    { key: "anthropic-beta", value: "context-1m-2025-08-07" },
  ]);
  f.model.update({
    headers: [
      { key: " X-Title ", value: " FtAi " },
      { key: "", value: "ignored" },
      { key: "anthropic-beta", value: "a" },
    ],
  });
  // 改了请求头，上次的连接结论作废
  expect(f.model.store.getState().connection).toBe("unknown");
  const expected = { "X-Title": "FtAi", "anthropic-beta": "a" };
  await f.model.discover();
  expect(
    vi.mocked(f.services.provider.discoverModels).mock.calls[0][0].headers,
  ).toEqual(expected);
  await f.model.save();
  expect(
    vi.mocked(f.services.provider.saveCustomProvider).mock.calls[0][0].headers,
  ).toEqual(expected);
  f.dispose();
});
it("本机服务的预设 Key 选填：不填也能获取模型与保存，获取到的模型按约定的上下文窗口记", async () => {
  const f = modelsFixture();
  f.model.create(preset("lmStudio"));
  expect(f.model.store.getState().editor).toMatchObject({
    endpoints: at("http://localhost:1234/v1"),
    hasKey: false,
    keyless: true,
  });
  vi.mocked(f.services.provider.discoverModels).mockResolvedValueOnce([
    { id: "qwen3-8b" },
    { id: "big", contextWindow: 131072 },
  ]);
  await f.model.discover();
  expect(f.model.store.getState().editor?.models).toMatchObject([
    { id: "qwen3-8b", contextWindow: "64k" },
    { id: "big", contextWindow: "131072" },
  ]);
  vi.mocked(f.services.provider.saveCustomProvider).mockResolvedValueOnce("local");
  expect(await f.model.save()).toBe("local");
  expect(
    vi.mocked(f.services.provider.saveCustomProvider).mock.calls[0][0],
  ).toMatchObject({ apiKey: "", endpoints: at("http://localhost:1234/v1") });
  f.dispose();
  // 不用 key 的已有服务（改过地址、认不回预设）按自定义服务编辑，仍不要求填 Key
  const g = modelsFixture();
  vi.mocked(g.services.provider.listCustomProviders).mockResolvedValueOnce([
    { ...provider, apiKeyConfigured: false, keyless: true, endpoints: at("http://10.0.0.2:11434/v1") },
  ]);
  await g.model.refresh();
  g.model.edit("one");
  expect(g.model.store.getState().editor).toMatchObject({ preset: null, keyless: true });
  expect(await g.model.save()).toBe("one");
  g.dispose();
  // 云端服务商的预设仍要求填 Key
  const h = modelsFixture();
  h.model.create(preset("deepseek"));
  h.model.addModel();
  const draft = h.model.store.getState().editor!.models[0];
  h.model.update({ models: [{ ...draft, id: "m" }] });
  expect(await h.model.save()).toBeNull();
  expect(h.services.provider.saveCustomProvider).not.toHaveBeenCalled();
  h.dispose();
});
it("自定义服务名称留空时用地址的域名", async () => {
  const f = modelsFixture();
  f.model.create(null);
  f.model.update({ endpoints: at("https://gateway.test:8443/v1"), apiKey: "not-a-real-key" });
  f.model.addModel();
  const draft = f.model.store.getState().editor!.models[0];
  f.model.update({ models: [{ ...draft, id: "m" }] });
  await f.model.save();
  expect(
    vi.mocked(f.services.provider.saveCustomProvider).mock.calls[0][0].displayName,
  ).toBe("gateway.test:8443");
  f.dispose();
});
it("身份变化与销毁会清理编辑器并使迟到的读取失效", async () => {
  const f = modelsFixture(),
    pending = deferred<CustomProvider[]>();
  f.model.create(null);
  f.services.provider.listCustomProviders = vi.fn(() => pending.promise);
  const wait = f.model.refresh();
  f.model.accountChanged();
  pending.resolve([]);
  await wait;
  expect(f.model.store.getState().editor).toBeNull();
  expect(f.model.store.getState().loaded).toBe(false);
  f.dispose();
});
const config = (patch: Partial<ProxyConfigView> = {}): ProxyConfigView => ({
  mode: "system",
  url: "http://proxy.test",
  username: "u",
  hasPassword: true,
  noProxy: "localhost",
  systemUsesPac: false,
  socksUnsupported: false,
  resolved: [],
  ...patch,
});
function networkFixture() {
  const notices = createNotices(),
    services = {
      network: {
        config: vi.fn(async () => config()),
        setConfig: vi.fn(async (input: any) => config(input)),
        probe: vi.fn(async () => ({ verdict: "reachable" }) as never),
      },
      preferences: {
        networkTestUrl: vi.fn((fallback: string) => fallback),
        setNetworkTestUrl: vi.fn(),
      },
    };
  const model = createNetworkSettings(services, notices, (key) => key);
  return {
    model,
    services,
    notices,
    dispose() {
      model.dispose();
      notices.dispose();
    },
  };
}
it("网络首次读取失败时禁止保存，重试后可保存；清密码只提交已确认配置", async () => {
  const f = networkFixture();
  f.services.network.config.mockRejectedValueOnce(new Error("offline"));
  await f.model.load();
  await f.model.save();
  expect(f.services.network.setConfig).not.toHaveBeenCalled();
  await f.model.load();
  f.model.update({
    url: "invalid unsaved",
    username: "changed",
    password: "draft",
  });
  await f.model.clearPassword();
  expect(f.services.network.setConfig).toHaveBeenCalledWith({
    mode: "system",
    url: "http://proxy.test",
    username: "u",
    noProxy: "localhost",
    password: "",
  });
  f.dispose();
});
it("网络模式切换保留非生效手动字段，保存互斥，失败重读真实模式", async () => {
  const f = networkFixture();
  await f.model.load();
  await f.model.mode("manual");
  expect(f.services.network.setConfig).not.toHaveBeenCalled();
  f.model.update({
    url: "http://draft.test",
    username: "draft-user",
    password: "new",
  });
  f.services.network.setConfig.mockRejectedValueOnce(new Error("disk"));
  await f.model.mode("off");
  expect(f.services.network.setConfig).toHaveBeenCalledWith({
    mode: "off",
    url: "http://draft.test",
    username: "draft-user",
    password: "new",
    noProxy: "localhost",
  });
  expect(f.model.store.getState().form.mode).toBe("system");
  const save = deferred<ProxyConfigView>();
  f.services.network.setConfig.mockReturnValueOnce(save.promise);
  const request = f.model.save();
  await f.model.mode("off");
  expect(f.services.network.setConfig).toHaveBeenCalledTimes(2);
  save.resolve(config());
  await request;
  f.dispose();
});
it("修改测试目标或销毁后旧探测不发布结论，测试地址保留原localStorage适配", async () => {
  const f = networkFixture(),
    result = deferred<never>();
  f.services.network.probe.mockReturnValueOnce(result.promise);
  f.model.setTestUrl("localhost:9378");
  const request = f.model.test();
  f.model.setTestUrl("localhost:9379");
  result.resolve({ verdict: "reachable" } as never);
  await request;
  expect(f.model.store.getState().result).toBeNull();
  expect(f.services.network.probe).toHaveBeenCalledWith(
    "http://localhost:9378",
  );
  expect(f.services.preferences.setNetworkTestUrl).toHaveBeenLastCalledWith(
    "localhost:9379",
  );
  f.dispose();
});
it("编辑页与网络页的提示是 page 模式，列表页的保存与删除结果不是", async () => {
  const models = modelsFixture(),
    notice = () => models.notices.store.getState().notice;
  models.model.edit("__new_custom__");
  models.model.update({ name: "One", apiKey: "test", endpoints: at("https://new.test") });
  await models.model.save();
  expect(notice()).toMatchObject({ type: "error", page: true });
  models.model.edit("one");
  await models.model.save();
  expect(notice()?.message).toBe("settings.notices.providerSaved");
  expect(notice()?.page).toBeUndefined();
  await models.model.remove("one");
  expect(notice()?.message).toBe("settings.notices.providerDeleted");
  expect(notice()?.page).toBeUndefined();
  models.dispose();

  const network = networkFixture();
  network.services.network.config.mockRejectedValueOnce(new Error("offline"));
  await network.model.load();
  expect(network.notices.store.getState().notice).toMatchObject({ type: "error", page: true });
  await network.model.load();
  await network.model.save();
  expect(network.notices.store.getState().notice).toMatchObject({
    type: "success",
    message: "settings.network.saved",
    page: true,
  });
  network.dispose();
});
