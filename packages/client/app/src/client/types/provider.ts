import type { CatalogModel, CatalogProvider } from "./host/models"

/**
 * 模型选择器里的一个提供方，即宿主上的一条模型路由：FTAI（`ftai`）及可选托管模型扩展由宿主插件
 * ftai-account 按登录身份发布，第三方提供方是用户在设置里添加的 llm-pi-ai 路由。`name` 是路由 id，会话的模型选择按它记录。
 */
export type ProviderEntry = CatalogProvider

export type ProviderModel = CatalogModel

/** 第三方提供方说的协议（llm-pi-ai 的 `api`）。 */
export type ProviderProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai"

/** 服务的一个地址与它说的协议。一个服务每种协议最多一个地址。 */
export interface ProviderEndpoint {
  api: ProviderProtocol
  baseUrl: string
}

/** 回复长度（OpenAI 的 `verbosity`）。 */
export type ProviderVerbosity = "low" | "medium" | "high"

/** 第三方提供方的一个模型；未填的容量由宿主按默认值补齐。 */
export interface CustomProviderModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  /** 能否接收图片；不写按不能处理，发给它的图会换成文字占位。 */
  images?: boolean
  /** 能否选思考强度；不写按不能处理。 */
  reasoning?: boolean
  /** 回复长度，只对两种 OpenAI 协议有效；不写为默认，由宿主按地址与模型决定发不发。 */
  verbosity?: ProviderVerbosity
  /** 走哪个地址的协议；不写为第一个地址的协议。宿主列出的服务每个模型都写明。 */
  api?: ProviderProtocol
}

/** 用户添加的第三方提供方：llm-pi-ai 里一条手工声明的路由，key 存在凭据服务里。 */
export interface CustomProvider {
  /** 使用动态端口的本机网关必须显式标记，不能仅凭回环地址识别。 */
  preset?: "magpie"
  /** 路由 id，创建时生成，改名不变。 */
  id: string
  displayName: string
  /** 各协议的地址，至少一个；第一个用来获取模型，新获取的模型默认走它。 */
  endpoints: ProviderEndpoint[]
  /** 凭据服务里是否存有 key；值本身不下发到界面。 */
  apiKeyConfigured: boolean
  /** 路由不需要用户的 key。Magpie 使用宿主提供的公开应用标识。 */
  keyless: boolean
  models: CustomProviderModel[]
  /** 每次请求（含获取模型）都带的请求头，同名时覆盖默认的请求头。值原样存在配置文件里，不放密钥。 */
  headers: Record<string, string>
}
