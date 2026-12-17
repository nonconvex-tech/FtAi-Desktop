import type { ModelCatalog, ModelSelection } from "@/types/host/models"
import type {
  CustomProvider,
  CustomProviderModel,
  ProviderEndpoint,
  ProviderProtocol,
} from "@/types/provider"

/**
 * 第三方提供方与模型目录操作的失败：
 * - `nameDuplicate` / `baseUrlInvalid` / `apiKeyMissing` / `modelRequired`：保存前的本地校验；
 * - `settingsRejected`：宿主拒绝写入（配置不合法、与已有路由冲突等），`detail` 是宿主给出的诊断；
 * - `discoveryFailed`：向提供方取模型清单失败，`detail` 是宿主给出的诊断（技术文本，不翻译）；
 * - `unavailable`：与宿主的连接不可用。
 */
export type ProviderErrorCode =
  | "nameDuplicate"
  | "magpiePortInvalid"
  | "magpieOffline"
  | "notMagpie"
  | "magpieEmpty"
  | "baseUrlInvalid"
  | "apiKeyMissing"
  | "modelRequired"
  | "settingsRejected"
  | "discoveryFailed"
  | "unavailable"

export class ProviderError extends Error {
  constructor(readonly code: ProviderErrorCode, readonly detail = "") {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "ProviderError"
  }
}

const PROVIDER_ERROR_KEYS: Record<ProviderErrorCode, string> = {
  nameDuplicate: "settings.providers.errors.nameDuplicate",
  magpiePortInvalid: "settings.providers.errors.magpiePortInvalid",
  magpieOffline: "settings.providers.errors.magpieOffline",
  notMagpie: "settings.providers.errors.notMagpie",
  magpieEmpty: "settings.providers.errors.magpieEmpty",
  baseUrlInvalid: "settings.providers.errors.baseUrlInvalid",
  apiKeyMissing: "settings.providers.errors.apiKeyMissing",
  modelRequired: "settings.providers.errors.modelRequired",
  settingsRejected: "settings.providers.errors.settingsRejected",
  discoveryFailed: "settings.providers.errors.discoveryFailed",
  unavailable: "settings.providers.errors.unavailable",
}

/** 把提供方操作的失败翻成面向用户的文案；不是 {@link ProviderError} 时原样给出消息。 */
export function localizeProviderError(
  error: unknown,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (error instanceof ProviderError) return t(PROVIDER_ERROR_KEYS[error.code], { detail: error.detail })
  return error instanceof Error ? error.message : String(error)
}

/**
 * 保存一个第三方提供方：新建时不带 `id`。`apiKey` 为空时，新建的是不用 key 的路由（本机服务），编辑的沿用原来的
 * key 设置。
 */
export interface CustomProviderDraft {
  preset?: CustomProvider["preset"]
  id?: string
  displayName: string
  /** 至少一个，第一个写成配置里的主地址；模型的 `api` 要是其中之一。 */
  endpoints: ProviderEndpoint[]
  apiKey: string
  models: CustomProviderModel[]
  headers: Record<string, string>
}

/** 会话的模型选择：路由、模型与推理强度（没有时用模型的默认值）。 */
export type { ModelSelection }

/**
 * 宿主当前的模型目录，以及没有自己选择的会话所用的默认模型：用户最近一次的选择，没选过时是路由给的默认模型
 * （账号托管路由的由服务端配置下发），都没有时为 null。
 */
export type ModelCatalogView = ModelCatalog

export interface ModelDiscoveryRequest {
  preset?: CustomProvider["preset"]
  /** 正在编辑的已有提供方；用表单里没填 key 时沿用它已存的 key。 */
  providerId?: string
  /** 按这个地址的协议列模型（设置页给第一个地址）。 */
  api: ProviderProtocol
  baseUrl: string
  apiKey: string
  /** 表单里此刻的自定义请求头（还没保存的也带上）。 */
  headers: Record<string, string>
}

/**
 * 模型目录与第三方提供方。目录来自宿主（各模型路由当前可用的模型），第三方提供方是 llm-pi-ai 的用户配置。
 * 失败抛 {@link ProviderError}。
 */
export interface ProviderService {
  /** 订阅模型目录：先收到当前目录，模型路由、设置或凭据变化时收到新目录。返回取消订阅。 */
  onCatalogChanged(handler: (catalog: ModelCatalogView) => void): () => void
  /**
   * 订阅每台加过的远程设备上的模型目录：远程会话用的是那台机器的模型路由与默认模型，不是本机的。先收到各台的当前目录，
   * 变化时收到新目录；设备撤掉时以 `null` 告知。返回取消订阅。
   */
  onDeviceCatalogs(handler: (device: string, catalog: ModelCatalogView | null) => void): () => void
  /**
   * 请宿主重新拉取账号托管路由的模型清单。打开模型选择器时调用，宿主自己限频；
   * `manual` 为 true 表示用户点了「刷新」，不受限频。`device` 给出时刷新那台远程设备的：它的目录一直订阅着，只有用户点了
   * 「刷新」才请它重新拉。
   */
  refreshManagedModels(manual: boolean, device?: string): Promise<void>
  listCustomProviders(): Promise<CustomProvider[]>
  detectMagpie(): Promise<{ port: number; version: string }>
  /** 保存（新建或修改）一个第三方提供方，返回它的路由 id。 */
  saveCustomProvider(draft: CustomProviderDraft): Promise<string>
  deleteCustomProvider(id: string): Promise<void>
  /** 向提供方的 `/models` 取模型清单（也用作「测试连接」）。 */
  discoverModels(request: ModelDiscoveryRequest): Promise<CustomProviderModel[]>
}
