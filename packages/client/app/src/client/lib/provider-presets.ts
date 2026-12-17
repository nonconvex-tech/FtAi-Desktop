import type {
  CustomProviderModel,
  ProviderEndpoint,
  ProviderProtocol,
} from "@/types/provider";

/** 目录卡片分组：云端服务商与本机推理服务（末尾固定附带「其他兼容服务」）。 */
export type ProviderCatalogGroup = "cloud" | "local";

export const PROVIDER_CATALOG_GROUPS: readonly ProviderCatalogGroup[] = [
  "cloud",
  "local",
];

/** 同一品牌下可选的接入方式（按量 API / Token Plan / Coding Plan）。 */
export type ProviderPlanKind = "api" | "tokenPlan" | "codingPlan";

/** 服务区域（中国大陆 / 国际）；单地域服务不设置此字段。 */
export type ProviderRegion = "cn" | "global";

/** 顶级目录中展示的品牌 ID；一个品牌可收口多个「接入方式 × 区域」变体。 */
export type ProviderBrandId =
  | "openrouter"
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "bailian"
  | "tencent"
  | "glm"
  | "kimi"
  | "minimax"
  | "magpie"
  | "ollama"
  | "lmStudio";

/**
 * 设置页「模型」里内置的第三方服务商（BYOK：用户填自己的 API Key），以及本机的推理服务（Ollama、LM Studio）。
 *
 * 常规预设按首地址与协议认回。Magpie 的端口由宿主探测，保存预设身份以区分手工配置的本机服务。
 * 名称与说明在 `settings.providers.presets.<id>`。
 */
export interface ProviderPreset {
  id:
    | "openrouter"
    | "openai"
    | "anthropic"
    | "gemini"
    | "deepseek"
    | "glm"
    | "glmGlobal"
    | "kimiCn"
    | "kimiGlobal"
    | "minimaxCn"
    | "minimaxGlobal"
    | "bailianCn"
    | "bailianGlobal"
    | "tencentTokenHubCn"
    | "tencentTokenHubGlobal"
    | "bailianTokenPlanCn"
    | "bailianTokenPlanGlobal"
    | "bailianCodingPlanCn"
    | "bailianCodingPlanGlobal"
    | "tencentTokenPlanCn"
    | "tencentTokenPlanGlobal"
    | "tencentCodingPlan"
    | "glmCodingPlanCn"
    | "glmCodingPlanGlobal"
    | "kimiCodeCn"
    | "kimiCodeGlobal"
    | "magpie"
    | "ollama"
    | "lmStudio";
  /** 所属顶级目录品牌；多个套餐或区域变体共用同一个品牌入口。 */
  brand: ProviderBrandId;
  /** 接入方式（仅支持多种接入方式的品牌填写）。 */
  plan?: ProviderPlanKind;
  /** 服务区域（仅区分国内与国际的方案填写）。 */
  region?: ProviderRegion;
  /**
   * 服务商的地址，每种协议一个，第一个用来获取模型。新模型按 id 取默认协议（`defaultModelProtocol`），没有对应地址的
   * 走第一个。编辑认回预设的服务时表单换上这里的地址，保存后路由的地址就跟预设一致（预设加了地址，已接入的服务再保存
   * 一次就有）。
   */
  endpoints: readonly ProviderEndpoint[];
  /** 服务商创建 API Key 的页面；本机服务没有。 */
  keyUrl?: string;
  /**
   * 本机的推理服务：表单露出地址（预填默认端口，服务在别的机器或端口上时可改），Key 选填，不填时保存成不用 key 的
   * 路由。改了地址就认不回预设，之后按自定义服务编辑，宿主记着它不用 key，所以仍不要求填 Key。
   */
  local?: boolean;
  /** 品牌图标在 model-icon.service 里的名字；没有时用通用图标。 */
  icon?: string;
  /** 新建时预填的模型：服务商只认固定的模型 id 时，填好 Key 就能直接保存，不必先获取模型。 */
  models?: readonly CustomProviderModel[];
  /**
   * 聚合平台（如 OpenRouter，目录有数百个模型）的置顶推荐别名：获取目录后不替用户自动勾选，
   * 而是直接打开「添加模型」弹窗由用户自行挑选，仅在空搜索词时将这些常用别名排在顶部方便浏览。
   */
  featuredModels?: readonly string[];
  /** 聚合网关即使只返回少数模型，也先由用户挑选。 */
  pickModels?: boolean;
}

/** 顶级目录中的一个品牌卡片：收口同一服务商下的全部套餐与区域变体。 */
export interface ProviderBrand {
  id: ProviderBrandId;
  group: ProviderCatalogGroup;
  icon?: string;
  local?: boolean;
  /** 该品牌包含的预设变体 ID，按默认展示顺序排列。 */
  presets: readonly ProviderPreset["id"][];
}

export const MAGPIE_DEFAULT_PORT = "3425";

/** 目录固定走 /v1/models，同一网关的各协议共享用户确认的端口。 */
export function magpieEndpoints(port: string): ProviderEndpoint[] {
  const origin = `http://127.0.0.1:${port}`;
  return [
    { api: "openai-completions", baseUrl: `${origin}/v1` },
    { api: "openai-responses", baseUrl: `${origin}/v1` },
    { api: "anthropic-messages", baseUrl: origin },
  ];
}

export function magpiePort(endpoints: readonly ProviderEndpoint[]): string {
  return /^http:\/\/127\.0\.0\.1:(\d+)\/v1$/.exec(endpoints[0]?.baseUrl ?? "")?.[1] ?? "";
}

export function validMagpiePort(port: string): boolean {
  return /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // ── 通用按量 API 与聚合平台 ───────────────────────────────────────────────────
  {
    id: "openrouter",
    brand: "openrouter",
    pickModels: true,
    // 同一个 Key 三种接口：Claude 走 Anthropic Messages、GPT-5 起走 Responses，各自拿到原生的思考与缓存，其余模型走
    // Chat Completions。Responses 是 OpenRouter 的无状态版本（不收 store: true 与 previous_response_id，宿主本就不发）；
    // Anthropic 的地址照 OpenRouter 给 Anthropic SDK 的写法（宿主请求 {地址}/v1/messages）
    endpoints: [
      { api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" },
      { api: "openai-responses", baseUrl: "https://openrouter.ai/api/v1" },
      { api: "anthropic-messages", baseUrl: "https://openrouter.ai/api" },
    ],
    keyUrl: "https://openrouter.ai/settings/keys",
    featuredModels: [
      "~anthropic/claude-sonnet-latest",
      "~google/gemini-pro-latest",
      "~deepseek/deepseek-flash-latest",
      "~z-ai/glm-latest",
      "~moonshotai/kimi-latest",
    ],
  },
  // OpenAI 官方接口：GPT-5 起走 Responses，其余走 Chat Completions；获取模型走第一个地址（/v1/models）
  {
    id: "openai",
    brand: "openai",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://api.openai.com/v1" },
      { api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
    ],
    keyUrl: "https://platform.openai.com/api-keys",
    icon: "gpt",
  },
  // Anthropic 官方的 Messages 接口：地址照 Anthropic SDK 的写法不带 /v1（宿主请求 {地址}/v1/messages）
  {
    id: "anthropic",
    brand: "anthropic",
    endpoints: [{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }],
    keyUrl: "https://platform.claude.com/settings/keys",
    icon: "anthropic",
  },
  // Google AI Studio 官方的 Gemini API：地址照 pi-ai 的写法带 /v1beta（宿主请求 {地址}/models/{model}:streamGenerateContent?alt=sse）
  {
    id: "gemini",
    brand: "gemini",
    endpoints: [
      {
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      },
    ],
    keyUrl: "https://aistudio.google.com/apikey",
    icon: "gemini",
  },
  {
    id: "deepseek",
    brand: "deepseek",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.deepseek.com" }],
    keyUrl: "https://platform.deepseek.com/api_keys",
    icon: "deepseek",
  },
  // 阿里云百炼（DashScope / Model Studio）：按量 API、Token Plan、Coding Plan，各分国内与国际
  {
    id: "bailianCn",
    brand: "bailian",
    plan: "api",
    region: "cn",
    endpoints: [
      {
        api: "openai-completions",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      },
      {
        api: "anthropic-messages",
        baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic",
      },
    ],
    keyUrl: "https://bailian.console.aliyun.com/",
    icon: "qwen",
  },
  {
    id: "bailianGlobal",
    brand: "bailian",
    plan: "api",
    region: "global",
    endpoints: [
      {
        api: "openai-completions",
        baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      },
      {
        api: "anthropic-messages",
        baseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
      },
    ],
    keyUrl: "https://modelstudio.console.alibabacloud.com/",
    icon: "qwen",
  },
  {
    id: "bailianTokenPlanCn",
    brand: "bailian",
    plan: "tokenPlan",
    region: "cn",
    endpoints: [
      {
        api: "openai-completions",
        baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      },
      {
        api: "anthropic-messages",
        baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic",
      },
    ],
    keyUrl: "https://bailian.console.aliyun.com/",
    icon: "qwen",
  },
  {
    id: "bailianTokenPlanGlobal",
    brand: "bailian",
    plan: "tokenPlan",
    region: "global",
    endpoints: [
      {
        api: "openai-completions",
        baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
      },
      {
        api: "anthropic-messages",
        baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
      },
    ],
    keyUrl: "https://modelstudio.console.alibabacloud.com/",
    icon: "qwen",
  },
  {
    id: "bailianCodingPlanCn",
    brand: "bailian",
    plan: "codingPlan",
    region: "cn",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://coding.dashscope.aliyuncs.com/v1" },
      {
        api: "anthropic-messages",
        baseUrl: "https://coding.dashscope.aliyuncs.com/apps/anthropic",
      },
    ],
    keyUrl: "https://bailian.console.aliyun.com/",
    icon: "qwen",
  },
  {
    id: "bailianCodingPlanGlobal",
    brand: "bailian",
    plan: "codingPlan",
    region: "global",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1" },
      {
        api: "anthropic-messages",
        baseUrl: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
      },
    ],
    keyUrl: "https://modelstudio.console.alibabacloud.com/",
    icon: "qwen",
  },
  // 腾讯云：Token Plan、Coding Plan 与 TokenHub 按量 API
  {
    id: "tencentTokenPlanCn",
    brand: "tencent",
    plan: "tokenPlan",
    region: "cn",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://api.lkeap.cloud.tencent.com/plan/v3" },
    ],
    keyUrl: "https://console.cloud.tencent.com/lkeap/api",
  },
  {
    id: "tencentTokenPlanGlobal",
    brand: "tencent",
    plan: "tokenPlan",
    region: "global",
    endpoints: [
      {
        api: "openai-completions",
        baseUrl: "https://tokenhub-intl.tencentcloudmaas.com/plan/v3",
      },
    ],
    keyUrl: "https://console.tencentcloud.com/",
  },
  {
    id: "tencentCodingPlan",
    brand: "tencent",
    plan: "codingPlan",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://api.lkeap.cloud.tencent.com/coding/v3" },
      {
        api: "anthropic-messages",
        baseUrl: "https://api.lkeap.cloud.tencent.com/coding/anthropic",
      },
    ],
    keyUrl: "https://console.cloud.tencent.com/lkeap/api",
  },
  {
    id: "tencentTokenHubCn",
    brand: "tencent",
    plan: "api",
    region: "cn",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.lkeap.cloud.tencent.com/v1" }],
    keyUrl: "https://console.cloud.tencent.com/lkeap/api",
  },
  {
    id: "tencentTokenHubGlobal",
    brand: "tencent",
    plan: "api",
    region: "global",
    endpoints: [
      {
        api: "openai-completions",
        baseUrl: "https://tokenhub-intl.tencentcloudmaas.com/v1",
      },
    ],
    keyUrl: "https://console.tencentcloud.com/",
  },
  // 智谱 GLM / Z.AI：开放平台 API 与 Coding Plan，各分国内与国际
  {
    id: "glm",
    brand: "glm",
    plan: "api",
    region: "cn",
    endpoints: [{ api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }],
    keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    icon: "glm",
  },
  {
    id: "glmGlobal",
    brand: "glm",
    plan: "api",
    region: "global",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.z.ai/api/paas/v4" }],
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    icon: "glm",
  },
  {
    id: "glmCodingPlanCn",
    brand: "glm",
    plan: "codingPlan",
    region: "cn",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
      { api: "anthropic-messages", baseUrl: "https://open.bigmodel.cn/api/anthropic" },
    ],
    keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    icon: "glm",
  },
  {
    id: "glmCodingPlanGlobal",
    brand: "glm",
    plan: "codingPlan",
    region: "global",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://api.z.ai/api/coding/paas/v4" },
      { api: "anthropic-messages", baseUrl: "https://api.z.ai/api/anthropic" },
    ],
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    icon: "glm",
  },
  // Moonshot / Kimi：通用开放平台与 Kimi Code 会员编程 API，各分国内与国际
  {
    id: "kimiCn",
    brand: "kimi",
    plan: "api",
    region: "cn",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1" }],
    keyUrl: "https://platform.moonshot.cn/console/api-keys",
    icon: "kimi",
  },
  {
    id: "kimiGlobal",
    brand: "kimi",
    plan: "api",
    region: "global",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1" }],
    keyUrl: "https://platform.moonshot.ai/console/api-keys",
    icon: "kimi",
  },
  {
    id: "kimiCodeCn",
    brand: "kimi",
    plan: "codingPlan",
    region: "cn",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.kimi.com/coding/v1" }],
    keyUrl: "https://www.kimi.com/code/console",
    icon: "kimi",
    models: [{ id: "kimi-for-coding", name: "Kimi for Coding" }],
  },
  {
    id: "kimiCodeGlobal",
    brand: "kimi",
    plan: "codingPlan",
    region: "global",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.kimi.ai/coding/v1" }],
    keyUrl: "https://www.kimi.com/code/console",
    icon: "kimi",
    models: [{ id: "kimi-for-coding", name: "Kimi for Coding" }],
  },
  // MiniMax 开放平台：国内与国际站点域名与 Key 独立，同时提供 Anthropic 兼容端点供按需切换
  {
    id: "minimaxCn",
    brand: "minimax",
    region: "cn",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://api.minimaxi.com/v1" },
      { api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic" },
    ],
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    icon: "minimax",
  },
  {
    id: "minimaxGlobal",
    brand: "minimax",
    region: "global",
    endpoints: [
      { api: "openai-completions", baseUrl: "https://api.minimax.io/v1" },
      { api: "anthropic-messages", baseUrl: "https://api.minimax.io/anthropic" },
    ],
    keyUrl: "https://platform.minimax.io/user-center/basic-information/interface-key",
    icon: "minimax",
  },
  // ── 本机网关与推理服务 ───────────────────────────────────────────────────────────────
  {
    id: "magpie",
    brand: "magpie",
    endpoints: magpieEndpoints(MAGPIE_DEFAULT_PORT),
    pickModels: true,
  },
  {
    id: "ollama",
    brand: "ollama",
    endpoints: [{ api: "openai-completions", baseUrl: "http://localhost:11434/v1" }],
    local: true,
  },
  {
    id: "lmStudio",
    brand: "lmStudio",
    endpoints: [{ api: "openai-completions", baseUrl: "http://localhost:1234/v1" }],
    local: true,
  },
];

/** 设置页「模型」顶级目录展示的品牌清单，目录按实际数量排布。 */
export const PROVIDER_BRANDS: readonly ProviderBrand[] = [
  { id: "openrouter", group: "cloud", presets: ["openrouter"] },
  { id: "openai", group: "cloud", icon: "gpt", presets: ["openai"] },
  { id: "anthropic", group: "cloud", icon: "anthropic", presets: ["anthropic"] },
  { id: "gemini", group: "cloud", icon: "gemini", presets: ["gemini"] },
  { id: "deepseek", group: "cloud", icon: "deepseek", presets: ["deepseek"] },
  {
    id: "bailian",
    group: "cloud",
    icon: "qwen",
    presets: [
      "bailianCn",
      "bailianGlobal",
      "bailianTokenPlanCn",
      "bailianTokenPlanGlobal",
      "bailianCodingPlanCn",
      "bailianCodingPlanGlobal",
    ],
  },
  {
    id: "tencent",
    group: "cloud",
    presets: [
      "tencentTokenPlanCn",
      "tencentTokenPlanGlobal",
      "tencentCodingPlan",
      "tencentTokenHubCn",
      "tencentTokenHubGlobal",
    ],
  },
  {
    id: "glm",
    group: "cloud",
    icon: "glm",
    presets: ["glm", "glmGlobal", "glmCodingPlanCn", "glmCodingPlanGlobal"],
  },
  {
    id: "kimi",
    group: "cloud",
    icon: "kimi",
    presets: ["kimiCn", "kimiGlobal", "kimiCodeCn", "kimiCodeGlobal"],
  },
  {
    id: "minimax",
    group: "cloud",
    icon: "minimax",
    presets: ["minimaxCn", "minimaxGlobal"],
  },
  { id: "magpie", group: "local", presets: ["magpie"] },
  { id: "ollama", group: "local", local: true, presets: ["ollama"] },
  { id: "lmStudio", group: "local", local: true, presets: ["lmStudio"] },
];

/** 按 id 取预设定义。 */
export function providerPresetById(id: ProviderPreset["id"]): ProviderPreset {
  return PROVIDER_PRESETS.find((preset) => preset.id === id)!;
}

/** 取一个品牌包含的全部预设变体（保持品牌声明顺序）。 */
export function brandPresets(brandId: ProviderBrandId): ProviderPreset[] {
  const brand = PROVIDER_BRANDS.find((item) => item.id === brandId);
  return brand ? brand.presets.map(providerPresetById) : [];
}

/**
 * 点击品牌卡片新建服务时选中的默认变体：
 * 1. 优先选当前语言对应首选区域（中文优先 `cn`，英文优先 `global`）里尚未接入的第一个变体；
 * 2. 首选区域都已接入时，选该品牌任意尚未接入的第一个变体；
 * 3. 兜底返回首选区域的第一个变体（或品牌首项）。
 */
export function defaultBrandPreset(
  brand: ProviderBrand,
  preferredRegion: ProviderRegion,
  connected: ReadonlySet<ProviderPreset["id"]>,
): ProviderPreset {
  const all = brand.presets.map(providerPresetById);
  const available = all.filter((preset) => !connected.has(preset.id));
  const pool = available.length > 0 ? available : all;
  return (
    pool.find((preset) => !preset.region || preset.region === preferredRegion) ??
    pool[0]
  );
}

/** 列出某品牌可选的接入方式（去重保序）；仅单方案时返回空数组。 */
export function brandPlanOptions(brandId: ProviderBrandId): ProviderPlanKind[] {
  const plans: ProviderPlanKind[] = [];
  for (const preset of brandPresets(brandId)) {
    if (preset.plan && !plans.includes(preset.plan)) plans.push(preset.plan);
  }
  return plans.length > 1 ? plans : [];
}

/** 列出某品牌在指定接入方式下可选的服务区域（按首选区域排前）；仅单区域时返回空数组。 */
export function brandRegionOptions(
  brandId: ProviderBrandId,
  plan: ProviderPlanKind | undefined,
  preferredRegion: ProviderRegion,
): ProviderRegion[] {
  const regions = new Set<ProviderRegion>();
  for (const preset of brandPresets(brandId)) {
    if (preset.plan === plan && preset.region) regions.add(preset.region);
  }
  if (regions.size <= 1) return [];
  const ordered: ProviderRegion[] =
    preferredRegion === "cn" ? ["cn", "global"] : ["global", "cn"];
  return ordered.filter((region) => regions.has(region));
}

/**
 * 在同一品牌内切换接入方式或服务区域时找到目标预设：
 * 优先精确匹配 `(plan, region)`；目标方案不支持当前区域（如腾讯云 Coding Plan 仅单地域）时回落到该方案首个变体。
 */
export function resolveBrandPreset(
  brandId: ProviderBrandId,
  plan: ProviderPlanKind | undefined,
  region: ProviderRegion | undefined,
  preferredRegion: ProviderRegion,
): ProviderPreset | null {
  const candidates = brandPresets(brandId).filter(
    (preset) => preset.plan === plan,
  );
  if (!candidates.length) return null;
  if (region) {
    const exact = candidates.find((preset) => preset.region === region);
    if (exact) return exact;
  }
  return (
    candidates.find(
      (preset) => !preset.region || preset.region === preferredRegion,
    ) ?? candidates[0]
  );
}

/**
 * 本机服务获取到的模型记的上下文窗口（它们的 `/models` 不给）：与预设说明里要求用户设的上下文长度一致。不记时宿主按
 * 256K 算，压缩来不及触发，对话就超出了本机服务实际的上下文。
 */
export const LOCAL_CONTEXT_WINDOW = 64_000;

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * 动态端口网关通过保存的标记识别。其余按第一个地址认出预设：协议相同、地址相同（忽略首尾空白、末尾斜杠与大小写）；认不出时为 null，按自定义服务处理。
 * 只看第一个地址：预设后来加了地址，之前接入的服务照样认得出。
 */
export function findProviderPreset(
  endpoints: readonly ProviderEndpoint[],
  savedPreset?: "magpie",
): ProviderPreset | null {
  if (savedPreset === "magpie") return providerPresetById(savedPreset);
  const [first] = endpoints;
  if (!first) return null;
  const key = normalizeBaseUrl(first.baseUrl);
  return (
    PROVIDER_PRESETS.find(
      (preset) =>
        preset.id !== "magpie" &&
        preset.endpoints[0].api === first.api &&
        normalizeBaseUrl(preset.endpoints[0].baseUrl) === key,
    ) ?? null
  );
}

/**
 * 预览按宿主真实规则拼接出的模型请求地址（与 Rust 宿主 `ftai_llm::endpoint` 保持一致）：
 * - 仅对合法 `http://` / `https://` 地址生成预览，忽略首尾空白与末尾斜杠；
 * - OpenAI Chat Completions：`{base}/chat/completions`；
 * - OpenAI Responses：`{base}/responses`；
 * - Anthropic Messages：末尾已有 `/v1` 时 `{base}/messages`，否则 `{base}/v1/messages`；
 * - Google Gemini API：`{base}/models/{model}:streamGenerateContent?alt=sse`。
 */
export function previewEndpointUrl(
  api: ProviderProtocol,
  baseUrl: string,
): string | null {
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
  } catch {
    return null;
  }
  const base = trimmed.replace(/\/+$/, "");
  switch (api) {
    case "openai-completions":
      return `${base}/chat/completions`;
    case "openai-responses":
      return `${base}/responses`;
    case "anthropic-messages":
      return base.endsWith("/v1")
        ? `${base}/messages`
        : `${base}/v1/messages`;
    case "google-generative-ai":
      return `${base}/models/{model}:streamGenerateContent?alt=sse`;
  }
}

const NEW_PROVIDER_DETAIL = "__new__:";

/** 「添加模型服务」页在设置详情里的 id：预设带它的 id，自定义服务是 `custom`。 */
export function newProviderDetail(preset: ProviderPreset | null): string {
  return NEW_PROVIDER_DETAIL + (preset?.id ?? "custom");
}

/** 认出「添加模型服务」页：返回要添加的预设，自定义服务为 null；不是这类详情（或预设已不存在）时为 undefined。 */
export function parseNewProviderDetail(
  detail: string | null,
): ProviderPreset | null | undefined {
  if (!detail?.startsWith(NEW_PROVIDER_DETAIL)) return undefined;
  const id = detail.slice(NEW_PROVIDER_DETAIL.length);
  if (id === "custom") return null;
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}
