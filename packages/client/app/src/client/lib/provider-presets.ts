import type { CustomProviderModel, ProviderEndpoint } from "@/types/provider";

/**
 * 设置页「模型」里内置的第三方服务商（BYOK：用户填自己的 API Key），以及本机的推理服务（Ollama、LM Studio）。
 *
 * 预设只在界面一侧：选了预设，表单替用户填好地址与协议，保存下来仍是一条普通的第三方路由（宿主的 `providers.*`
 * 不知道预设）。之后按第一个地址（协议与地址）认回预设（{@link findProviderPreset}），所以它就是预设的身份，改它要
 * 连同已保存的路由一起考虑。名称与说明在 `settings.providers.presets.<id>`。
 */
export interface ProviderPreset {
  id:
    | "openrouter"
    | "anthropic"
    | "gemini"
    | "deepseek"
    | "glm"
    | "kimiCodeCn"
    | "kimiCodeGlobal"
    | "ollama"
    | "lmStudio";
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
   * 模型目录很大（OpenRouter 有数百个）时，获取模型后只预选这些，其余列出但不勾选、也不标「新增」，
   * 否则全选会把模型选择器塞满。用服务商的「最新版」别名，模型换代时不用改这里。
   */
  featuredModels?: readonly string[];
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openrouter",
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
  // Anthropic 官方的 Messages 接口：地址照 Anthropic SDK 的写法不带 /v1（宿主请求 {地址}/v1/messages）
  {
    id: "anthropic",
    endpoints: [{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }],
    keyUrl: "https://platform.claude.com/settings/keys",
    icon: "anthropic",
  },
  // Google AI Studio 官方的 Gemini API：地址照 pi-ai 的写法带 /v1beta（宿主请求 {地址}/models/{model}:streamGenerateContent?alt=sse）
  {
    id: "gemini",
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
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.deepseek.com" }],
    keyUrl: "https://platform.deepseek.com/api_keys",
    icon: "deepseek",
  },
  {
    id: "glm",
    endpoints: [{ api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }],
    keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    icon: "glm",
  },
  // Kimi Code 是会员制的编程 API：国内与海外是两个地址，Key 不通用；第三方工具统一用 kimi-for-coding。
  {
    id: "kimiCodeCn",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.kimi.com/coding/v1" }],
    keyUrl: "https://www.kimi.com/code/console",
    icon: "kimi",
    models: [{ id: "kimi-for-coding", name: "Kimi for Coding" }],
  },
  {
    id: "kimiCodeGlobal",
    endpoints: [{ api: "openai-completions", baseUrl: "https://api.kimi.ai/coding/v1" }],
    keyUrl: "https://www.kimi.com/code/console",
    icon: "kimi",
    models: [{ id: "kimi-for-coding", name: "Kimi for Coding" }],
  },
  {
    id: "ollama",
    endpoints: [{ api: "openai-completions", baseUrl: "http://localhost:11434/v1" }],
    local: true,
  },
  {
    id: "lmStudio",
    endpoints: [{ api: "openai-completions", baseUrl: "http://localhost:1234/v1" }],
    local: true,
  },
];

/**
 * 本机服务获取到的模型记的上下文窗口（它们的 `/models` 不给）：与预设说明里要求用户设的上下文长度一致。不记时宿主按
 * 256K 算，压缩来不及触发，对话就超出了本机服务实际的上下文。
 */
export const LOCAL_CONTEXT_WINDOW = 64_000;

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * 按第一个地址认出预设：协议相同、地址相同（忽略首尾空白、末尾斜杠与大小写）；认不出时为 null，按自定义服务处理。
 * 只看第一个地址：预设后来加了地址，之前接入的服务照样认得出。
 */
export function findProviderPreset(
  endpoints: readonly ProviderEndpoint[],
): ProviderPreset | null {
  const [first] = endpoints;
  if (!first) return null;
  const key = normalizeBaseUrl(first.baseUrl);
  return (
    PROVIDER_PRESETS.find(
      (preset) =>
        preset.endpoints[0].api === first.api &&
        normalizeBaseUrl(preset.endpoints[0].baseUrl) === key,
    ) ?? null
  );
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
