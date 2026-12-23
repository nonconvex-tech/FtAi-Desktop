/**
 * 模型（0.12 的 `ctx.llm`，0.12 的 `llm` 包）：注册模型路由与自带流式实现的适配器、查模型目录、准备与发起模型调用、改写流式输出。
 * 类型名与形状照 0.12，跨进程做不到同形的地方：
 * - 同步读取（`listProviders`、`providerRetryPolicy` 等）变成 Promise；同步的重试策略与图片定价注册时以数据给出，不收函数；
 * - 适配器只有流式实现，路由清单在注册时给出；
 * - `GenerateOptions` 没有 `toolHistory`：路由都按完整声明发工具，同 0.12 省略它的情形；
 * - 内容块只有文本、推理、图片、文件与工具调用。
 *
 * 与 0.12 一样不重试：失败作为最后一个 `finish` 块给出（`reason.kind` 为 `error` 或 `aborted`，带 `failure.code`），
 * 要重试由调用方决定。请求消息与模型信息的形状由扩展点表生成（`RequestMessage`、`LlmModelInfo`）。路由的 key 与请求头不经过这里的
 * 任何接口。
 * @module
 */
import type { ImageAttachmentRef } from './attachments.ts'
import type {
  GenerateRequest, InputModality, LlmCallAdapterDefaults, LlmCallConfig, LlmConfigurableProvider, LlmDiscoveredModel,
  LlmImageRequestPricing, LlmModelContext, LlmModelDiscoveryRequest, LlmModelInfo, LlmProviderInfo, LlmStreamRequest, RequestMessage,
  ProviderErrorDetails, ResolvedRetryPolicy, RouteCredentials, RouteDeclaration, UserFile,
} from './generated.ts'

/** 一次失败的事实：稳定的错误码（如 `AUTH`、`RATE_LIMIT`）与说明。 */
export interface LlmFailure {
  readonly message: string
  readonly code: string
  readonly status?: number
  readonly providerError?: ProviderErrorDetails
  readonly providerRetryAfterMs?: number
  readonly requestId?: string
  readonly offloadImages?: number
}

export type FinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'aborted'; readonly failure: LlmFailure }
  | { readonly kind: 'error'; readonly failure: LlmFailure }

/** 用量：`inputTokens` 不含缓存命中，缓存另计。 */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ReasoningBlock {
  readonly type: 'reasoning'
  readonly text: string
}

export interface ImageBlock {
  readonly type: 'image'
  readonly attachment: ImageAttachmentRef
}

/** 文件：附件存储里的副本带 `attachmentId`，用户从本机附上的原文件带 `path`。 */
export interface FileBlock {
  readonly type: 'file'
  readonly attachment: UserFile
}

export interface ToolCallBlock {
  readonly type: 'tool-call'
  readonly id: string
  readonly name: string
  /** 模型给的参数原文。 */
  readonly arguments: string
}

export type ContentBlock = TextBlock | ReasoningBlock | ImageBlock | FileBlock | ToolCallBlock
export type ContentBlockType = ContentBlock['type']

/** 流式输出的一块（会话格式 v4 的 `StreamChunk`）。 */
export type StreamChunk =
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: ContentBlockType }
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'tool-call-delta'; readonly index: number; readonly id: string; readonly name?: string; readonly argumentsDelta: string }
  | { readonly type: 'block-end'; readonly index: number; readonly block: ContentBlock }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  /** `replayState` 是成功的回复续聊时要原样写回的状态；放回 assistant 消息的 `source.replayState`（`BlockAssembler.message()` 替你放好）。 */
  | { readonly type: 'finish'; readonly reason: FinishReason; readonly replayState?: ReplayEnvelope }

/** 适配器私有的重放状态（0.12 的 `ReplayEnvelope`），内容不透明：`blocks` 给出时一项对应一个发出的块，项数对不上时整个不要。 */
export interface ReplayEnvelope {
  readonly response: unknown
  readonly blocks?: readonly unknown[]
}

export interface GenerateOptions extends Omit<GenerateRequest, 'messages'> {
  /**
   * 会话格式 v4 的消息，多给的字段不看。图片发的是请求版本（按像素预算缩小），模型不收图时换成「只收文本」的占位文本、请求照发；文件转成
   * 带路径的文本。
   */
  readonly messages: readonly RequestMessage[]
  /** 中止时断开模型请求，流以 `signal.reason` 结束。 */
  readonly signal?: AbortSignal
}

/**
 * `llm/stream` 的监听者与适配器看到的请求（已冻结，改不了）。监听者看到的文件与图片还是引用；适配器看到的已经按路由投影：文件与不发字节的图片
 * 换成文本，其余图片的字节用 `ctx.attachments` 读。`agentLoop` 标明是 Agent 回路组装的（`isAgentLoopRequest`）。
 */
export type LlmStreamOptions = Readonly<LlmStreamRequest> & { readonly signal: AbortSignal }

/** 同 0.12：这个请求是不是 Agent 回路组装的。 */
export function isAgentLoopRequest(options: { readonly agentLoop?: boolean }): boolean {
  return options.agentLoop === true
}

/** 同 0.12：两份调用配置逐项相同（`stop` 按元素比）。 */
export function callConfigEquals(a: LlmCallConfig, b: LlmCallConfig): boolean {
  const stop = (config: LlmCallConfig) => config.stop ?? undefined
  const [left, right] = [stop(a), stop(b)]
  return a.provider === b.provider
    && a.model === b.model
    && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
    && (a.maxTokens ?? undefined) === (b.maxTokens ?? undefined)
    && (a.temperature ?? undefined) === (b.temperature ?? undefined)
    && left?.length === right?.length
    && (left ?? []).every((value, index) => value === right?.[index])
}

/** 模型信息（0.12 的名字），`defaultMaxTokens` 只在路由给模型配了输出上限时有。FtAi 的路由都按完整声明发系统提示与工具，`systemPromptUpdate`、`toolUpdate` 总是没有。 */
export type LlmResolvedModelInfo = LlmModelInfo & {
  readonly systemPromptUpdate?: 'in-history'
  readonly toolUpdate?: 'in-history' | 'addition-only'
}

/** 模型路由（0.12 没有这个类型）：`registerRoute` 收的 {@link RouteDeclaration} 去掉另外声明的部分。 */
export type ModelRoute = Omit<RouteDeclaration, 'retryPolicy' | 'modelOptions'>

/** 具体的请求控制（0.12 的 `LlmCallControls`）；不给的用路由的默认值。 */
export type LlmCallControls = Omit<LlmCallConfig, 'provider' | 'model'>

/** 准备调用时选控制（0.12 的 `ConfigureCall`）：在插件进程里同步调用，收到冻结的副本，路由改不了；结果再经宿主校验、补默认值。 */
export type ConfigureCall = (controls: Readonly<LlmCallControls>, model: Readonly<LlmResolvedModelInfo>) => LlmCallControls

/** 钉住路由注册快照的一次调用（0.12 的 `PreparedLlmCall`）。句柄在宿主里，凭据在派发时才向注册方取。 */
export interface PreparedLlmCall {
  readonly config: Readonly<LlmCallConfig>
  readonly retryPolicy: ResolvedRetryPolicy
  readonly context: LlmModelContext
  readonly inputModalities: readonly InputModality[]
  /** 配置里由路由补上、不是调用方给的项。 */
  readonly adapterDefaults: LlmCallAdapterDefaults
  /** 经钉住的快照派发一次（含 `llm/stream`）。第二次调用或配置对不上报 `INVALID_PREPARED_CALL`。 */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** 自带流式实现的适配器（0.12 的 `LlmAdapter`，路由清单与同步查询的答案在注册时以数据给出）。插件自己发 HTTP。 */
export interface LlmAdapter {
  /** 逐块给出 v4 的 StreamChunk，以 `finish` 结束；形状不对或抛错时这次请求以 `error` 的 `finish` 结束，抛 `LlmError` 时带着它的错误码与事实，别的错误记 `LLM_ADAPTER_FAILED`。`options.signal` 中止时要尽快停下。 */
  stream(options: LlmStreamOptions): AsyncIterable<StreamChunk>
}

/** `registerAdapter` 的结果（0.12 的 `AdapterRegistrationHandle`）：调用它撤销。 */
export interface AdapterRegistrationHandle {
  (): void
  /** 宿主收下了这项注册；形状有变：校验错误（`DUPLICATE_ADAPTER`、`INVALID_ADAPTER`）从这里报，0.12 是同步抛出。 */
  readonly ready: Promise<void>
  /** 整体替换路由，适配器不变。形状有变：返回 Promise。校验不过时原样不动并拒绝，已撤销时报 `REGISTRATION_DISPOSED`。 */
  replace(routes: readonly RouteDeclaration[]): Promise<void>
}

/** `registerConfigurableProviders` 的结果（0.12 的 `DirectoryRegistrationHandle`）：调用它撤销。 */
export interface DirectoryRegistrationHandle {
  (): void
  /** 宿主收下了这项声明；形状有变：`DUPLICATE_DIRECTORY` 从这里报，0.12 是同步抛出。 */
  readonly ready: Promise<void>
  /** 整体替换，可以换成空的。形状有变：返回 Promise。校验不过时原样不动并拒绝，已撤销时报 `REGISTRATION_DISPOSED`。 */
  replace(entries: readonly LlmConfigurableProvider[]): Promise<void>
}

/** 模型层的失败（同 0.12）：没有这条路由是 `NO_ADAPTER`，路由里没有这个模型是 `UNKNOWN_MODEL`。 */
export class LlmError extends Error {
  readonly failure: LlmFailure
  /** @param options 除了 `cause`，还可以带失败的事实：`status`、`providerRetryAfterMs`（服务端要求的重试延迟）、`requestId`、`offloadImages`。 */
  constructor(message: string, readonly code: string, options?: ErrorOptions & Omit<LlmFailure, 'message' | 'code'>) {
    super(message, options)
    this.name = 'LlmError'
    const { cause: _cause, ...facts } = options ?? {}
    this.failure = { ...facts, message, code }
  }
}

export interface LlmService {
  /**
   * 注册一条模型路由（0.12 的 `registerAdapter`）：一个 provider 与它的模型清单，每次请求经回调向插件取地址与凭据，协议层由宿主负责。
   * 清单变了就撤销旧的注册、再注册一次。
   */
  registerRoute(route: RouteDeclaration, credentials: (provider: string) => RouteCredentials | Promise<RouteCredentials>): () => void
  /**
   * 注册自带流式实现的路由（0.12 的 `registerAdapter`）：插件自己发 HTTP、逐块给出 v4 的 StreamChunk，宿主核对形状。模型清单里的 `api` 不影响它。
   * @throws LlmError `INVALID_ADAPTER`：一条路由都没有。
   */
  registerAdapter(routes: readonly RouteDeclaration[], adapter: LlmAdapter): AdapterRegistrationHandle
  /** 注册了的路由。后台服务刚启动、账号的模型清单还在第一次加载时先等它，最多 10 秒。形状有变：0.12 是同步的。 */
  listProviders(): Promise<LlmProviderInfo[]>
  /** 一条路由的模型，藏起来的不列；路由还没有、第一次加载还没完时先等，同 `listProviders`。@throws LlmError `NO_ADAPTER` */
  listModels(provider: string): Promise<LlmModelInfo[]>
  /** 声明可以经配置启用的 provider，随调用方撤销。@throws LlmError `INVALID_DIRECTORY`：空的或字段不对。 */
  registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle
  /** 声明了的 provider，按声明的顺序。形状有变：0.12 是同步的。 */
  listConfigurableProviders(): Promise<LlmConfigurableProvider[]>
  /** 按设置命名空间注册模型发现，随调用方撤销。 */
  registerModelDiscovery(settingsNs: string, discover: (request: LlmModelDiscoveryRequest, signal: AbortSignal) => readonly LlmDiscoveredModel[] | Promise<readonly LlmDiscoveredModel[]>): () => void
  /** 问一个草稿端点有哪些模型，按 id 去重，`request.apiKey` 只交给这个命名空间的发现实现。@throws LlmError `NO_DISCOVERY`、`INVALID_DISCOVERY`、`DISCOVERY_FAILED`、`TIMEOUT` */
  discoverModels(settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal): Promise<LlmDiscoveredModel[]>
  /** 同 `discoverModels`，失败时报 `RemoteError`（`llm/model-discovery-rejected`）：写给插件自己的 `@Remote` 方法转给界面用。 */
  remoteDiscoverModels(settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal): Promise<LlmDiscoveredModel[]>
  /** 路由的重试策略，只有 `normal` 一种。形状有变：0.12 是同步的。@throws LlmError `NO_ADAPTER` */
  providerRetryPolicy(provider: string): Promise<ResolvedRetryPolicy>
  /** 路由给这个模型声明的图片定价（数据）；没有这条路由或没有声明时为 undefined。形状有变：0.12 同步给出带 `priceImages` 函数的对象。 */
  imageRequestPricing(provider: string, model: string): Promise<LlmImageRequestPricing | undefined>
  /** 文件附件进请求时的文本，与派发时用的相同。形状有变：0.12 是同步的。 */
  fileRequestText(ref: UserFile): Promise<string>
  /** 按模型校验配置、补上路由的默认值，与 `stream` 共用同一份规则。@throws LlmError `NO_ADAPTER`、`UNKNOWN_MODEL`、`UNSUPPORTED_REASONING_EFFORT` */
  resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig>
  /** 钉住路由的注册快照，校验与派发都按它。@throws LlmError 同 `resolveCallConfig` */
  prepareCall(config: LlmCallConfig, signal?: AbortSignal, configure?: ConfigureCall): Promise<PreparedLlmCall>
  /** @throws LlmError */
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
  /**
   * 直接调用模型，逐块给出流式输出。路由、推理档位（模型不支持这个档位时失败，`off` 也不例外）或凭据在请求之前就失败时，
   * 只有一个 `finish` 块。
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

interface OpenBlock {
  readonly blockType: ContentBlockType
  text: string
  toolCallId?: string
  toolCallName?: string
  toolCallArguments: string
  /** `block-end` 给出的完整块；之后到的增量不再理会。 */
  block?: ContentBlock
}

/**
 * 把流式输出拼成完整的内容块（同 0.12 的 `BlockAssembler`）。也接受只有增量、没有 `block-start` / `block-end` 的流；
 * 一块已经由 `block-end` 结束后，同一个序号再来的增量忽略。
 */
export class BlockAssembler {
  private readonly partials = new Map<number, OpenBlock>()
  private readonly order: number[] = []
  private finishReason: FinishReason | undefined
  private reportedUsage: TokenUsage | undefined
  private reportedReplay: ReplayEnvelope | undefined

  /** 按流的顺序送进一块。 */
  push(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'block-start':
        this.ensure(chunk.index, chunk.blockType)
        return
      case 'text-delta':
      case 'reasoning-delta': {
        const partial = this.ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning')
        if (partial.block === undefined) partial.text += chunk.text
        return
      }
      case 'tool-call-delta': {
        const partial = this.ensure(chunk.index, 'tool-call')
        if (partial.block !== undefined) return
        partial.toolCallId = chunk.id
        if (chunk.name) partial.toolCallName = chunk.name
        partial.toolCallArguments += chunk.argumentsDelta
        return
      }
      case 'block-end': {
        const partial = this.ensure(chunk.index, chunk.block.type)
        partial.block ??= chunk.block
        return
      }
      case 'usage':
        this.reportedUsage = chunk.usage
        return
      case 'finish':
        this.finishReason = chunk.reason
        this.reportedReplay = chunk.replayState
        return
    }
  }

  /** 到目前为止的全部块，按流的顺序；因输出上限截断时去掉工具调用（执行不了）。还没结束的块按已到的增量拼出。 */
  blocks(): ContentBlock[] {
    return this.order.map(index => this.assemble(index)).filter(block => this.kept(block))
  }

  private kept(block: ContentBlock): boolean {
    return this.finish.kind !== 'max-tokens' || block.type !== 'tool-call'
  }

  /** `finish` 块给的重放状态，每块一项的部分随 `blocks()` 去掉对应的项；项数与块数对不上时为 undefined。 */
  get replayState(): ReplayEnvelope | undefined {
    const envelope = this.reportedReplay
    if (envelope?.blocks === undefined) return envelope
    if (envelope.blocks.length !== this.order.length) return undefined
    const all = this.order.map(index => this.assemble(index))
    return { response: envelope.response, blocks: envelope.blocks.filter((_, position) => this.kept(all[position]!)) }
  }

  /** 拼好的回复，可以放回下一次请求的 `messages`（同 0.12）：带着重放状态，续聊时原样写回推理与签名。 */
  message(source: { readonly provider: string; readonly model: string }): Readonly<RequestMessage> {
    const replayState = this.replayState
    const content = this.blocks().filter((block): block is TextBlock | ReasoningBlock | ToolCallBlock => block.type === 'text' || block.type === 'reasoning' || block.type === 'tool-call')
    return Object.freeze({
      role: 'assistant' as const,
      content,
      source: { kind: 'model' as const, provider: source.provider, model: source.model, ...replayState === undefined ? {} : { replayState } },
    })
  }

  /** 流被中断时能保留的部分：有非空白内容的文本与推理块，按流的顺序；工具调用不保留。 */
  interruptedBlocks(): ContentBlock[] {
    return this.order.flatMap((index) => {
      const partial = this.partials.get(index)!
      const type = partial.block?.type ?? partial.blockType
      if (type !== 'text' && type !== 'reasoning') return []
      const block = this.assemble(index)
      return (block.type === 'text' || block.type === 'reasoning') && block.text.trim() !== '' ? [block] : []
    })
  }

  /** `usage` 块给出的用量；还没到时为 undefined。 */
  get usage(): TokenUsage | undefined {
    return this.reportedUsage
  }

  /** `finish` 块给出的结束原因；流没有 `finish` 块就结束时是 `{ kind: 'stop' }`。 */
  get finish(): FinishReason {
    return this.finishReason ?? { kind: 'stop' }
  }

  private ensure(index: number, blockType: ContentBlockType): OpenBlock {
    let partial = this.partials.get(index)
    if (partial === undefined) {
      partial = { blockType, text: '', toolCallArguments: '' }
      this.partials.set(index, partial)
      this.order.push(index)
    }
    return partial
  }

  private assemble(index: number): ContentBlock {
    const partial = this.partials.get(index)!
    if (partial.block !== undefined) return partial.block
    switch (partial.blockType) {
      case 'text': return { type: 'text', text: partial.text }
      case 'reasoning': return { type: 'reasoning', text: partial.text }
      case 'tool-call': return { type: 'tool-call', id: partial.toolCallId ?? `call-${String(index)}`, name: partial.toolCallName ?? '', arguments: partial.toolCallArguments }
      default: throw new Error(`cannot assemble incomplete block of type "${partial.blockType}"`)
    }
  }
}
