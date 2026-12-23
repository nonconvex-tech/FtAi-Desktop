import { createStore } from "zustand/vanilla";
import {
  ProviderError,
  localizeProviderError,
  type ProviderService,
} from "@/services/provider.service";
import type { openInSystemBrowser } from "@/services/external-link.service";
import type {
  CustomProvider,
  CustomProviderModel,
  ProviderEndpoint,
  ProviderProtocol,
  ProviderVerbosity,
} from "@/types/provider";
import type { NoticeOptions } from "@/types/notice";
import type { NoticeController } from "./notices";
import { logger } from "@/lib/logger";
import {
  LOCAL_CONTEXT_WINDOW,
  findProviderPreset,
  magpieEndpoints,
  magpiePort,
  validMagpiePort,
  type ProviderPreset,
} from "@/lib/provider-presets";

export interface ModelsSettingsServices {
  provider: ProviderService;
  /** 打开服务商创建 API Key 的页面。 */
  openExternal: typeof openInSystemBrowser;
}
export interface ProviderDraftModel {
  uid: string;
  id: string;
  name: string;
  maxTokens: string;
  contextWindow: string;
  images: boolean;
  reasoning: boolean;
  /** 回复长度；`auto` 保存时不写。表单不露出时（见 supportsVerbosity）保存也不写。 */
  verbosity: ProviderVerbosity | "auto";
  /** 走哪个地址的协议，总是表单里某个地址的协议。 */
  api: ProviderProtocol;
  selected: boolean;
  change: "added" | "removed" | null;
  expanded: boolean;
}
/** 表单里的一行自定义请求头。 */
export interface ProviderHeaderRow {
  key: string;
  value: string;
}
/** 表单里的请求头换成保存的形状：名字去掉首尾空白，名字为空的行不算，同名的后一行为准。 */
export function providerHeaders(rows: readonly ProviderHeaderRow[]) {
  const headers: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key) headers[key] = row.value.trim();
  }
  return headers;
}
/** GPT-5 及以后的模型：看 id 的最后一段，去掉 `openai/` 这类前缀与 OpenRouter 别名的 `~`。 */
function isModernGpt(id: string) {
  const name = id.trim().toLowerCase();
  const generation = /^gpt-(\d+)/.exec(
    name.slice(name.lastIndexOf("/") + 1).replace(/^~/, ""),
  );
  return !!generation && Number(generation[1]) >= 5;
}
/**
 * 模型在表单里的默认协议：按模型 id 认它原生的协议，服务有这个协议的地址就走它，否则走第一个地址。
 * - id 里有 `claude` 的走 Anthropic Messages；
 * - id 里有 `gemini` 的走 Google Gemini API；
 * - GPT-5 及以后的走 Responses。
 *
 * 只是表单里的默认值：保存的是表单里的协议，宿主不按 id 判断。
 */
export function defaultModelProtocol(
  id: string,
  endpoints: readonly ProviderEndpoint[],
): ProviderProtocol {
  const has = (api: ProviderProtocol) =>
    endpoints.some((endpoint) => endpoint.api === api);
  const name = id.trim().toLowerCase();
  if (name.includes("claude") && has("anthropic-messages"))
    return "anthropic-messages";
  if (name.includes("gemini") && has("google-generative-ai"))
    return "google-generative-ai";
  if (isModernGpt(id) && has("openai-responses")) return "openai-responses";
  return endpoints[0]?.api ?? "openai-completions";
}
/**
 * 地址变了之后模型的协议：还有这个协议地址的不动，否则改回默认协议（删掉一个地址时，原来走它的模型改走别的）。
 * 加地址不动已有模型：分不出它现在的协议是用户选的还是默认的。
 */
export function fitModelProtocols(
  models: readonly ProviderDraftModel[],
  endpoints: readonly ProviderEndpoint[],
): ProviderDraftModel[] {
  return models.map((model) =>
    endpoints.some((endpoint) => endpoint.api === model.api)
      ? model
      : { ...model, api: defaultModelProtocol(model.id, endpoints) },
  );
}
/** 改模型 id：协议还是旧 id 的默认值（用户没改过）时跟着新 id 走，用户选过的不动。 */
export function renameModel(
  model: ProviderDraftModel,
  id: string,
  endpoints: readonly ProviderEndpoint[],
): ProviderDraftModel {
  const follows = model.api === defaultModelProtocol(model.id, endpoints);
  return {
    ...model,
    id,
    api: follows ? defaultModelProtocol(id, endpoints) : model.api,
  };
}
/**
 * 表单要不要露出回复长度：只给走 OpenAI 协议的 GPT-5 及以后。别的模型认不认这个参数，用户无从判断，露出来只会选错报错。
 */
export function supportsVerbosity({ id, api }: { id: string; api: ProviderProtocol }) {
  return (
    isModernGpt(id) &&
    (api === "openai-responses" || api === "openai-completions")
  );
}
/** 地址的域名（含端口）；不是 http(s) 地址时为空。 */
function urlHost(url: string) {
  try {
    const parsed = new URL(url.trim());
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.host : "";
  } catch {
    return "";
  }
}
export function parseProviderTokens(raw: string) {
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(raw.trim().toLowerCase());
  if (!match) return undefined;
  const tokens = Math.floor(
    Number(match[1]) *
      (match[2] === "m" ? 1000000 : match[2] === "k" ? 1000 : 1),
  );
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}
export function formatProviderTokens(value?: number) {
  return !value || value <= 0
    ? ""
    : value >= 1000000 && value % 1000000 === 0
      ? `${value / 1000000}m`
      : value < 1000000 && value % 1000 === 0
        ? `${value / 1000}k`
        : String(value);
}
/**
 * 按关键词过滤并排序远端目录里的候选模型：
 * - 空关键词时，若有推荐模型清单则优先置顶推荐项，其余保持服务商返回顺序；
 * - 有关键词时，按空白分词全部命中（名称或 ID），并按「ID 精确匹配 > 前缀匹配 > 段首匹配 > 包含」排序。
 */
export function filterCatalogModels(
  catalog: readonly CustomProviderModel[],
  query: string,
  featured?: readonly string[],
): CustomProviderModel[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    if (!featured?.length) return [...catalog];
    const order = new Map(featured.map((id, index) => [id, index]));
    return [...catalog].sort((a, b) => {
      const rankA = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return rankA - rankB;
    });
  }
  const tokens = trimmed.split(/\s+/);
  const rank = (item: CustomProviderModel) => {
    const id = item.id.toLowerCase();
    const name = (item.name ?? "").toLowerCase();
    if (id === trimmed) return 0;
    if (id.startsWith(trimmed) || name.startsWith(trimmed)) return 1;
    const segment = id.slice(id.lastIndexOf("/") + 1).replace(/^~/, "");
    if (segment.startsWith(trimmed)) return 2;
    return 3;
  };
  return catalog
    .filter((item) => {
      const haystack = `${item.id} ${item.name ?? ""}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    })
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * 首次「验证并获取模型」直接带入已选列表的上限：小目录（如 DeepSeek、Ollama、LM Studio）直接全部带出，
 * 大目录或聚合平台（如 OpenRouter、OpenAI、百炼）不替用户擅自预选，改为弹出「添加模型」目录框由用户搜索挑选。
 */
const AUTO_POPULATE_MODEL_LIMIT = 12;

export function createModelsSettings(
  services: ModelsSettingsServices,
  listed: () => readonly CustomProvider[],
  publish: (providers: CustomProvider[]) => void,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    loaded: false,
    loading: false,
    error: "",
    deleting: "",
    editor: null as {
      serial: number;
      id?: string;
      /**
       * 按预设打开的表单：云端服务商只露出 API Key，地址都随预设；本机服务另露出地址（只有一个）。编辑已有服务时按它的
       * 第一个地址认出。
       */
      preset: ProviderPreset | null;
      hasKey: boolean;
      /** Key 选填：按本机服务的预设新建，或编辑不用 key 的已有服务；没填时保存成（或保持）不用 key。 */
      keyless: boolean;
      name: string;
      /** 各协议的地址（表单里的原始输入），至少一个；第一个用来获取模型。 */
      endpoints: ProviderEndpoint[];
      apiKey: string;
      models: ProviderDraftModel[];
      headers: ProviderHeaderRow[];
    } | null,
    saving: false,
    detectingMagpie: false,
    magpieVersion: "",
    connection: "unknown" as "unknown" | "checking" | "connected" | "error",
    removed: 0,
    /** 当前连接配置下最近一次从服务商 /models 拉取到的远端目录，供「添加模型」弹窗搜索与勾选。 */
    catalog: [] as CustomProviderModel[],
    catalogLoaded: false,
    catalogError: "",
  }));
  let disposed = false,
    generation = 0,
    serial = 0,
    loadRevision = 0,
    discovery = 0;
  // 连接配置变了：之前的检测结果与远端目录都不再对应当前表单。
  const connectionReset = () => ({
    detectingMagpie: false,
    magpieVersion: "",
    connection: "unknown" as const,
    removed: 0,
    catalog: [] as CustomProviderModel[],
    catalogLoaded: false,
    catalogError: "",
  });
  // 本机服务的 /models 不给上下文窗口，新出现的模型按预设说明里要求的上下文长度记。
  const withLocalContext = (
    item: CustomProviderModel,
    preset: ProviderPreset | null,
  ): CustomProviderModel => ({
    ...item,
    contextWindow:
      item.contextWindow ?? (preset?.local ? LOCAL_CONTEXT_WINDOW : undefined),
  });
  const valid = (token: number) => !disposed && token === generation;
  // 「支持图片」「支持思考强度」两个开关在不同来源下的初始值：
  // - 已保存的模型没写就是不支持（保存时关着的项不写）；
  // - 新加的模型（新服务里预设带的、获取到的新模型、手工添加的）先按支持打开，用户可以手动关；
  // - 获取到的清单写明了支不支持的，照清单。
  const model = (
    source: CustomProviderModel,
    endpoints: readonly ProviderEndpoint[],
    { expanded = false, fresh = false } = {},
  ): ProviderDraftModel => ({
    uid: crypto.randomUUID(),
    id: source.id,
    name: source.name ?? "",
    maxTokens: formatProviderTokens(source.maxTokens),
    contextWindow: formatProviderTokens(source.contextWindow),
    images: source.images ?? fresh,
    reasoning: source.reasoning ?? fresh,
    verbosity: source.verbosity ?? "auto",
    // 没写协议的（新获取的、预设带的、手工添加的）按模型 id 取默认协议
    api: source.api ?? defaultModelProtocol(source.id, endpoints),
    selected: true,
    change: null,
    expanded,
  });
  // 编辑页（发现、保存）与内部状态页（授权）的提示是 page 模式；
  // 保存成功与删除结果不用 page 模式。
  const PAGE: NoticeOptions = { page: true };
  function error(cause: unknown, options?: NoticeOptions) {
    logger.warn("[react:models-settings] operation failed", cause);
    notices.showNotice("error", localizeProviderError(cause, t), options);
  }
  async function refresh() {
    const token = generation,
      read = ++loadRevision;
    if (disposed) return;
    store.setState({ loading: true, error: "" });
    try {
      const providers = await services.provider.listCustomProviders();
      if (valid(token) && read === loadRevision) {
        publish(providers);
        store.setState({ loaded: true });
      }
    } catch (cause) {
      if (valid(token) && read === loadRevision)
        store.setState({ error: localizeProviderError(cause, t) });
    } finally {
      if (valid(token) && read === loadRevision)
        store.setState({ loading: false });
    }
  }
  /** 预设的默认名称；已被别的服务占用时依次加序号，免得用户在看不到名称框的表单里撞上「名称重复」。 */
  function presetName(preset: ProviderPreset) {
    const base = t(`settings.providers.presets.${preset.id}.name`),
      taken = new Set(listed().map((provider) => provider.displayName));
    let name = base;
    for (let index = 2; taken.has(name); index++) name = `${base} ${index}`;
    return name;
  }
  /** 换上新的编辑器：已有服务带 `source`，新建时只给预设（自定义服务为 null）。 */
  function open(source: CustomProvider | undefined, preset: ProviderPreset | null) {
    discovery++;
    // 云端预设的地址由预设定（表单不露出），已接入的服务打开时换上预设现在的地址；其余用服务存着的
    const endpoints = (
      preset && !preset.local && preset.id !== "magpie"
        ? preset.endpoints
        : (source?.endpoints ??
          preset?.endpoints ?? [{ api: "openai-completions", baseUrl: "" }])
    ).map((endpoint) => ({ ...endpoint }));
    store.setState({
      editor: {
        serial: ++serial,
        ...(source ? { id: source.id } : {}),
        preset,
        hasKey: source?.apiKeyConfigured ?? false,
        keyless: source ? source.keyless : !!preset?.local || preset?.id === "magpie",
        name: source?.displayName ?? (preset ? presetName(preset) : ""),
        endpoints,
        apiKey: "",
        models: fitModelProtocols(
          (source?.models ?? preset?.models ?? []).map((item) =>
            model(item, endpoints, { fresh: !source }),
          ),
          endpoints,
        ),
        headers: Object.entries(source?.headers ?? {}).map(([key, value]) => ({
          key,
          value,
        })),
      },
      ...connectionReset(),
    });
  }
  /** 编辑已有的服务；`null` 关掉编辑器。认不出的 id 按新建自定义服务处理。 */
  function edit(id: string | null) {
    if (disposed) return;
    if (id === null) {
      discovery++;
      store.setState({
        editor: null,
        ...connectionReset(),
      });
      return;
    }
    const source = listed().find((provider) => provider.id === id);
    open(source, source ? findProviderPreset(source.endpoints, source.preset) : null);
  }
  /** 新建一个服务：按预设，或自定义（null）。 */
  function create(preset: ProviderPreset | null) {
    if (disposed) return;
    open(undefined, preset);
    if (preset?.id === "magpie") void detectMagpie();
  }
  /** 自动检测只改表单，手动改端口或关闭页面都会使在途结果作废。 */
  async function detectMagpie() {
    const { editor, saving, detectingMagpie } = store.getState();
    if (disposed || saving || detectingMagpie || editor?.preset?.id !== "magpie")
      return;
    const request = ++discovery;
    store.setState({ ...connectionReset(), detectingMagpie: true });
    try {
      const gateway = await services.provider.detectMagpie();
      if (request !== discovery) return;
      update({ endpoints: magpieEndpoints(String(gateway.port)) });
      store.setState({ magpieVersion: gateway.version });
    } catch (cause) {
      if (request === discovery) {
        store.setState({
          detectingMagpie: false,
          catalogError: localizeProviderError(cause, t),
        });
      }
    }
  }
  function setMagpiePort(value: string) {
    if (store.getState().editor?.preset?.id === "magpie" && /^\d*$/.test(value)) {
      update({ endpoints: magpieEndpoints(value) });
    }
  }
  /**
   * 在新建页内切换同一品牌的接入方式或服务区域：保留已输入的 API Key 草稿与当前编辑器代次（不重挂载表单），
   * 仅把预设身份、默认名称、地址与预填模型切到新变体，并使旧的连接检测结果失效。
   */
  function switchPreset(next: ProviderPreset) {
    const editor = store.getState().editor;
    if (disposed || !editor || editor.id || editor.preset?.id === next.id)
      return;
    discovery++;
    const endpoints = next.endpoints.map((endpoint) => ({ ...endpoint }));
    store.setState({
      editor: {
        ...editor,
        preset: next,
        keyless: !!next.local,
        name: presetName(next),
        endpoints,
        models: fitModelProtocols(
          (next.models ?? []).map((item) =>
            model(item, endpoints, { fresh: true }),
          ),
          endpoints,
        ),
      },
      ...connectionReset(),
    });
  }
  // 编辑器身份（serial、id）与 key 状态只由 open/save 决定，不接受 patch。
  function update(
    patch: Partial<
      Omit<
        NonNullable<ReturnType<typeof store.getState>["editor"]>,
        "serial" | "id" | "hasKey" | "keyless"
      >
    >,
  ) {
    const editor = store.getState().editor;
    // 保存取调用时的快照，保存中继续编辑不影响这次提交（表单不锁）。
    if (disposed || !editor) return;
    if ("endpoints" in patch || "apiKey" in patch || "headers" in patch) {
      discovery++;
      store.setState(connectionReset());
    }
    const endpoints = patch.endpoints ?? editor.endpoints;
    store.setState({
      editor: {
        ...editor,
        ...patch,
        models: fitModelProtocols(patch.models ?? editor.models, endpoints),
      },
    });
  }
  /**
   * 拉取服务商远端模型清单并缓存到 `catalog`（不改动已配置列表），供「添加模型」弹窗搜索勾选。
   * 仅校验连接字段；`silent: true` 时错误写入 `catalogError` 由弹窗内联提示，不弹页面通知。
   */
  async function fetchCatalog(options?: { force?: boolean; silent?: boolean }) {
    const editor = store.getState().editor;
    if (disposed || !editor) return null;
    if (
      !options?.force &&
      store.getState().catalogLoaded &&
      store.getState().connection !== "checking"
    )
      return store.getState().catalog;
    if (store.getState().connection === "checking") return null;
    if (store.getState().detectingMagpie) return null;
    const magpie = editor.preset?.id === "magpie";
    if (magpie && !validMagpiePort(magpiePort(editor.endpoints))) {
      const cause = new ProviderError("magpiePortInvalid");
      store.setState({ catalogError: localizeProviderError(cause, t) });
      return null;
    }
    const [listing] = editor.endpoints;
    if (!listing?.baseUrl.trim()) {
      const cause = new ProviderError("baseUrlInvalid");
      store.setState({ catalogError: localizeProviderError(cause, t) });
      if (!options?.silent) error(cause, PAGE);
      return null;
    }
    if (!editor.apiKey.trim() && !editor.hasKey && !editor.keyless) {
      const cause = new ProviderError("apiKeyMissing");
      store.setState({ catalogError: localizeProviderError(cause, t) });
      if (!options?.silent) error(cause, PAGE);
      return null;
    }
    const token = generation,
      request = ++discovery;
    store.setState({ connection: "checking", catalogError: "" });
    try {
      const found = await services.provider.discoverModels({
        ...(magpie ? { preset: "magpie" as const } : {}),
        providerId: editor.id,
        api: listing.api,
        baseUrl: listing.baseUrl.trim(),
        apiKey: editor.apiKey,
        headers: providerHeaders(editor.headers),
      });
      if (
        !valid(token) ||
        request !== discovery ||
        store.getState().editor?.serial !== editor.serial
      )
        return null;
      if (magpie && !found.length) throw new ProviderError("magpieEmpty");
      if (!found.length)
        throw new ProviderError(
          "discoveryFailed",
          t("settings.providers.errors.modelsEmpty"),
        );
      store.setState({
        catalog: found,
        catalogLoaded: true,
        catalogError: "",
        connection: "connected",
      });
      return found;
    } catch (cause) {
      if (valid(token) && request === discovery) {
        store.setState({
          connection: "error",
          catalogError: localizeProviderError(cause, t),
        });
        // 网关错误跟着端口一起清除，快速重试成功后不能让旧的浮层盖住选模窗口。
        if (!options?.silent && !magpie) error(cause, PAGE);
      }
      return null;
    }
  }
  async function discover(): Promise<"populated" | "pick" | null> {
    const editor = store.getState().editor;
    if (disposed || !editor || store.getState().connection === "checking")
      return null;
    const found = await fetchCatalog({ force: true, silent: false });
    if (!found || disposed || store.getState().editor?.serial !== editor.serial)
      return null;
    // 只合并当前编辑器的模型状态，发现期间的名称/容量修改不被旧快照覆盖。
    const current = store.getState().editor!;
    // 首次拉取（当前还没有任何模型）：
    // - 聚合平台（如 OpenRouter 和 Magpie）或返回数量超过上限时，不擅自替用户勾选默认模型，
    //   返回 "pick" 让界面直接打开「添加模型」弹窗，由用户按需搜索挑选；
    // - 小目录服务商直接带出全部返回模型，保持开箱即用。
    if (!current.models.length) {
      if (current.preset?.pickModels || found.length > AUTO_POPULATE_MODEL_LIMIT) {
        store.setState({ removed: 0 });
        return "pick";
      }
      store.setState({
        editor: {
          ...current,
          models: fitModelProtocols(
            found.map((item) =>
              model(withLocalContext(item, current.preset), current.endpoints, {
                fresh: true,
              }),
            ),
            current.endpoints,
          ),
        },
        removed: 0,
      });
      return "populated";
    }
    // 已有模型时（如编辑已接入的 OpenRouter）：刷新只校验连通性、更新远端目录缓存与已有模型的名称，
    // 不把几百个未选模型灌进当前列表，不重选曾删掉的推荐项，也不自动取消勾选用户的手填/别名模型。
    const foundById = new Map(found.map((item) => [item.id, item]));
    let removed = 0;
    const models = current.models.map((item) => {
      const id = item.id.trim();
      if (!id) return item;
      const remote = foundById.get(id);
      if (remote) {
        return {
          ...item,
          name: remote.name || item.name || remote.id,
          change: null,
        };
      }
      removed++;
      return {
        ...item,
        change: "removed" as const,
      };
    });
    store.setState({
      editor: {
        ...current,
        models: fitModelProtocols(models, current.endpoints),
      },
      removed,
    });
    return "populated";
  }
  /** 按 uid 改一个模型；基于最新状态合并，调用方不必持有 editor 快照拼数组。 */
  function patchModel(
    uid: string,
    change: (item: ProviderDraftModel) => ProviderDraftModel,
  ) {
    const editor = store.getState().editor;
    if (!editor) return;
    update({
      models: editor.models.map((item) =>
        item.uid === uid ? change(item) : item,
      ),
    });
  }
  function removeModel(uid: string) {
    const editor = store.getState().editor;
    if (!editor) return;
    update({ models: editor.models.filter((item) => item.uid !== uid) });
  }
  /** 在「添加模型」弹窗里切换远端目录中的某一条：未添加则加入已选列表，已添加则移出。 */
  function toggleCatalogModel(item: CustomProviderModel) {
    const current = store.getState().editor;
    if (disposed || !current) return;
    const index = current.models.findIndex(
      (entry) => entry.id.trim() === item.id,
    );
    if (index >= 0) {
      const existing = current.models[index];
      if (existing.selected) {
        update({
          models: current.models.filter((_, i) => i !== index),
        });
      } else {
        update({
          models: current.models.map((entry, i) =>
            i === index
              ? {
                  ...entry,
                  name: entry.name || item.name || item.id,
                  selected: true,
                  change: null,
                }
              : entry,
          ),
        });
      }
      return;
    }
    update({
      models: [
        ...current.models,
        model(withLocalContext(item, current.preset), current.endpoints, {
          fresh: true,
        }),
      ],
    });
  }
  async function save() {
    const editor = store.getState().editor;
    // 校验中也允许保存：保存只看当前表单，发现结果晚到时按编辑器代次合并或丢弃。
    if (disposed || !editor || store.getState().saving) return null;
    const endpoints = editor.endpoints.map((endpoint) => ({
        api: endpoint.api,
        baseUrl: endpoint.baseUrl.trim(),
      })),
      selected = editor.models.filter(
        (item) => item.selected && item.id.trim(),
      );
    // 名称留空时用第一个地址的域名：自定义服务的名称不是必填项
    const name = editor.name.trim() || urlHost(endpoints[0]?.baseUrl ?? "");
    const badUrl = endpoints.find((endpoint) => !urlHost(endpoint.baseUrl));
    let invalid: ProviderError | null = null;
    const preset = editor.preset?.id === "magpie" ? editor.preset.id : undefined;
    if (preset && store.getState().detectingMagpie) return null;
    if (preset && !validMagpiePort(magpiePort(endpoints)))
      invalid = new ProviderError("magpiePortInvalid");
    else if (!endpoints.length || badUrl)
      invalid = new ProviderError("baseUrlInvalid", badUrl?.baseUrl ?? "");
    else if (
      listed().some(
        (item) => item.id !== editor.id && item.displayName === name,
      )
    )
      invalid = new ProviderError("nameDuplicate", name);
    if (!invalid && !editor.hasKey && !editor.keyless && !editor.apiKey.trim())
      invalid = new ProviderError("apiKeyMissing", name);
    if (!invalid && !selected.length)
      invalid = new ProviderError("modelRequired");
    if (invalid) {
      error(invalid, PAGE);
      return null;
    }
    // 保存后的 key 状态（同宿主的规则）：填了 key 就是有 key 的路由；没填时不用 key 的仍不用，其余沿用已存的 key
    // （上面的校验保证它存着）
    const keyless = editor.keyless && !editor.apiKey.trim();
    const headers = providerHeaders(editor.headers);
    const token = generation;
    store.setState({ saving: true });
    try {
      const models = selected.map((item) => ({
        id: item.id.trim(),
        name: item.name.trim() || item.id.trim(),
        maxTokens: parseProviderTokens(item.maxTokens),
        contextWindow: parseProviderTokens(item.contextWindow),
        // 关着的不写进配置，与旧配置（没有这一项）同义
        images: item.images || undefined,
        reasoning: item.reasoning || undefined,
        verbosity:
          item.verbosity === "auto" || !supportsVerbosity(item)
            ? undefined
            : item.verbosity,
        api: item.api,
      }));
      const id = await services.provider.saveCustomProvider({
        id: editor.id,
        ...(preset && { preset }),
        displayName: name,
        endpoints,
        apiKey: editor.apiKey,
        models,
        headers,
      });
      if (!valid(token)) return null;
      // 宿主已确认保存，先发布该条事实；后续目录读取失败也不能让旧配置重新覆盖表单。
      publish([
        ...listed().filter((provider) => provider.id !== id),
        {
          id,
          ...(preset && { preset }),
          displayName: name,
          endpoints,
          apiKeyConfigured: !keyless,
          keyless,
          models,
          headers,
        },
      ]);
      await refresh();
      if (!valid(token)) return null;
      if (store.getState().editor?.serial === editor.serial) {
        store.setState({ saving: false });
        const source = listed().find((provider) => provider.id === id);
        if (source) edit(id);
        else
          store.setState({
            editor: { ...editor, id, apiKey: "", hasKey: !keyless, keyless },
          });
      }
      notices.showNotice("success", t("settings.notices.providerSaved"));
      return id;
    } catch (cause) {
      if (valid(token)) error(cause, PAGE);
      return null;
    } finally {
      if (valid(token)) store.setState({ saving: false });
    }
  }
  async function remove(id: string) {
    if (disposed || store.getState().deleting) return false;
    const token = generation;
    store.setState({ deleting: id });
    try {
      await services.provider.deleteCustomProvider(id);
      if (!valid(token)) return false;
      publish(listed().filter((provider) => provider.id !== id));
      await refresh();
      if (!valid(token)) return false;
      if (store.getState().editor?.id === id) edit(null);
      notices.showNotice("success", t("settings.notices.providerDeleted"));
      return true;
    } catch (cause) {
      if (valid(token)) error(cause);
      return false;
    } finally {
      if (valid(token)) store.setState({ deleting: "" });
    }
  }
  return {
    store,
    services,
    refresh,
    edit,
    create,
    switchPreset,
    detectMagpie,
    setMagpiePort,
    update,
    patchModel,
    removeModel,
    fetchCatalog,
    discover,
    toggleCatalogModel,
    save,
    remove,
    /** 手工新增一条模型并插到列表顶部展开，避免长列表里落到视口外；若同 ID 已存在则直接选中并展开。 */
    addModel(initialId = "") {
      const current = store.getState().editor;
      if (!current) return;
      const trimmed = initialId.trim();
      if (trimmed) {
        const existing = current.models.find(
          (item) => item.id.trim() === trimmed,
        );
        if (existing) {
          update({
            models: current.models.map((item) =>
              item.uid === existing.uid
                ? { ...item, selected: true, expanded: true }
                : item,
            ),
          });
          return;
        }
      }
      update({
        models: [
          model({ id: trimmed }, current.endpoints, {
            expanded: true,
            fresh: true,
          }),
          ...current.models,
        ],
      });
    },
    accountChanged() {
      generation++;
      discovery++;
      store.setState({
        editor: null,
        saving: false,
        deleting: "",
        ...connectionReset(),
        loading: false,
        error: "",
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      discovery++;
    },
  };
}
export type ReactModelsSettings = ReturnType<typeof createModelsSettings>;
