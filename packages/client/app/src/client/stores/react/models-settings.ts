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
} from "@/types/provider";
import type { NoticeOptions } from "@/types/notice";
import type { NoticeController } from "./notices";
import { logger } from "@/lib/logger";
import {
  LOCAL_CONTEXT_WINDOW,
  findProviderPreset,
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
/**
 * 模型在表单里的默认协议：按模型 id 认它原生的协议，服务有这个协议的地址就走它，否则走第一个地址。
 * - id 里有 `claude` 的走 Anthropic Messages；
 * - id 里有 `gemini` 的走 Google Gemini API；
 * - 最后一段（去掉 `openai/` 这类前缀与 OpenRouter 别名的 `~`）以 `gpt-<5 及以上>` 开头的走 Responses。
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
  const generation = /^gpt-(\d+)/.exec(
    name.slice(name.lastIndexOf("/") + 1).replace(/^~/, ""),
  );
  if (generation && Number(generation[1]) >= 5 && has("openai-responses"))
    return "openai-responses";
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
    connection: "unknown" as "unknown" | "checking" | "connected" | "error",
    added: 0,
    removed: 0,
  }));
  let disposed = false,
    generation = 0,
    serial = 0,
    loadRevision = 0,
    discovery = 0;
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
      preset && !preset.local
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
        keyless: source ? source.keyless : !!preset?.local,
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
      connection: "unknown",
      added: 0,
      removed: 0,
    });
  }
  /** 编辑已有的服务；`null` 关掉编辑器。认不出的 id 按新建自定义服务处理。 */
  function edit(id: string | null) {
    if (disposed) return;
    if (id === null) {
      discovery++;
      store.setState({ editor: null, connection: "unknown", added: 0, removed: 0 });
      return;
    }
    const source = listed().find((provider) => provider.id === id);
    open(source, source ? findProviderPreset(source.endpoints) : null);
  }
  /** 新建一个服务：按预设，或自定义（null）。 */
  function create(preset: ProviderPreset | null) {
    if (!disposed) open(undefined, preset);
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
      connection: "unknown",
      added: 0,
      removed: 0,
    });
  }
  function update(
    patch: Partial<NonNullable<ReturnType<typeof store.getState>["editor"]>>,
  ) {
    const editor = store.getState().editor;
    // 保存取调用时的快照，保存中继续编辑不影响这次提交（表单不锁）。
    if (disposed || !editor) return;
    if ("endpoints" in patch || "apiKey" in patch || "headers" in patch) {
      discovery++;
      store.setState({ connection: "unknown" });
    }
    const endpoints = patch.endpoints ?? editor.endpoints;
    store.setState({
      editor: {
        ...editor,
        ...patch,
        models: fitModelProtocols(patch.models ?? editor.models, endpoints),
        serial: editor.serial,
        id: editor.id,
        hasKey: editor.hasKey,
        keyless: editor.keyless,
      },
    });
  }
  async function discover() {
    const editor = store.getState().editor;
    if (disposed || !editor || store.getState().connection === "checking")
      return;
    const [listing] = editor.endpoints;
    if (!listing?.baseUrl.trim()) {
      error(new ProviderError("baseUrlInvalid"), PAGE);
      return;
    }
    if (!editor.apiKey.trim() && !editor.hasKey && !editor.keyless) {
      error(new ProviderError("apiKeyMissing"), PAGE);
      return;
    }
    const token = generation,
      request = ++discovery;
    store.setState({ connection: "checking" });
    try {
      const found = await services.provider.discoverModels({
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
        return;
      if (!found.length)
        throw new ProviderError(
          "discoveryFailed",
          t("settings.providers.errors.modelsEmpty"),
        );
      // 只合并当前编辑器的模型状态，发现期间的名称/容量修改不被旧快照覆盖。
      const current = store.getState().editor!,
        known = new Map(current.models.map((item) => [item.id, item])),
        ids = new Set(found.map((item) => item.id)),
        // 大目录（预设给了推荐模型）里没保存过的模型都不算「新增」，只勾上推荐的那几个
        featured = current.preset?.featuredModels,
        // 本机服务的 /models 不给上下文窗口，新出现的模型按预设说明里要求的上下文长度记
        contextWindow = current.preset?.local ? LOCAL_CONTEXT_WINDOW : undefined;
      const added =
          known.size && !featured
            ? found.filter((item) => !known.has(item.id)).length
            : 0,
        removed = current.models.filter((item) => item.id && !ids.has(item.id));
      const models = found.map((item) => {
        const old = known.get(item.id);
        return old
          ? { ...old, name: item.name || old.name || item.id, change: null }
          : {
              ...model(
                {
                  ...item,
                  contextWindow: item.contextWindow ?? contextWindow,
                },
                current.endpoints,
                { fresh: true },
              ),
              selected: featured ? featured.includes(item.id) : true,
              change: known.size && !featured ? ("added" as const) : null,
            };
      });
      // 已选的排在前面，免得在几百个模型里找不到勾上的；只在获取时排一次，勾选不挪位置。sort 是稳定的
      if (featured)
        models.sort((a, b) => Number(b.selected) - Number(a.selected));
      store.setState({
        editor: {
          ...current,
          models: fitModelProtocols([
            ...models,
            ...removed.map((item) => ({
              ...item,
              selected: false,
              change: "removed" as const,
            })),
          ], current.endpoints),
        },
        added,
        removed: removed.length,
        connection: "connected",
      });
    } catch (cause) {
      if (valid(token) && request === discovery) {
        store.setState({ connection: "error" });
        error(cause, PAGE);
      }
    }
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
    if (!endpoints.length || badUrl)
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
        api: item.api,
      }));
      const id = await services.provider.saveCustomProvider({
        id: editor.id,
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
    update,
    discover,
    save,
    remove,
    addModel() {
      const current = store.getState().editor;
      if (current)
        update({
          models: [
            ...current.models,
            model({ id: "" }, current.endpoints, {
              expanded: true,
              fresh: true,
            }),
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
        connection: "unknown",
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
