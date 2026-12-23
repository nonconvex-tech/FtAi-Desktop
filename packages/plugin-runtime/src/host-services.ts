/**
 * SDK 以 0.12 写法另包一层的文件、附件与模型服务（`ctx.fs`、`ctx.attachments`、`ctx.llm`，接口在 `@ftai/plugin-host-api`）
 * 在插件进程里的实现，经 `HostPort` 调用扩展点表里的同名服务。线上的约定：
 *
 * - 字节按 base64 传，插件看到的是 `Uint8Array`；
 * - 读取的 `signal` 接到这次调用上：中止时宿主丢掉它，这边抛 `signal.reason`。写入的 `signal` 只在发出之前查一次，发出之后不再查，
 *   免得写成了却报中止；
 * - 大的文本与文件一块一次调用（`streamText`、`readFileStream`、`saveFileStream`）：读得慢的插件不会让内容积压在宿主与插件进程
 *   之间。流式方法只用在没有积压问题的地方（模型的输出、监听变化、上传的生命）；
 * - 服务给出的 0.12 错误码（`FS_*`、附件的、模型的）翻成 0.12 同名的错误类，宿主协议自己的失败（宿主断开、服务撤销）原样抛出。
 *
 * 方法写在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，调用与注册据此记在调用方插件名下（同 services.ts）。
 * @module
 */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Service, type Context } from 'cordis'
import {
  ATTACHMENT_ERROR_CODES, AttachmentError, FS_ERROR_CODES, FsError, LlmError, RemoteError, callConfigEquals,
  type AdapterRegistrationHandle, type AdmittedPromptContentPart, type AttachmentAdmissionPart, type AttachmentErrorCode,
  type AttachmentStoreService, type BoundCall, type ConfigureCall, type DirectoryRegistrationHandle, type EncodedFileAttachment,
  type FileAttachmentRef, type FileSystemService, type FileUploadFrame, type FsDirEntry, type FsEditOptions,
  type FsEditOutcome, type FsEditRequest, type FsErrorCode, type FsInfo, type FsPathInfo, type FsTarget, type FsTextChunk,
  type FsWatchFrame, type FsWriteBytesOptions, type FsWritten, type GenerateOptions, type ImageAttachmentLimits,
  type ImageAttachmentRef, type ImageRequestTarget, type LlmAdapter, type LlmCallConfig, type LlmConfigurableProvider,
  type LlmDiscoveredModel, type LlmImageRequestPricing, type LlmModelDiscoveryRequest, type LlmModelInfo, type LlmProviderInfo,
  type LlmResolvedModelInfo, type LlmService, type LlmStreamOptions, type ModelRoute, type PreparedCallInfo,
  type PreparedLlmCall, type RequestImageAttachment, type RequestImageVersion, type ResolvedRetryPolicy, type RouteCredentials,
  type RouteDeclaration, type SaveFileAttachment, type SaveFileStreamAttachment, type SaveImageAttachment,
  type StoredImageAttachment, type StreamChunk, type UserFile,
} from '@ftai/plugin-host-api'
import { freezeDeep } from './llm-stream.js'
import type { HostPort, RegisteredOnHost } from './services.js'

export type ServiceClass = new (ctx: Context) => Service

/** 分块上传时发给宿主的一块的上限（宿主读文件的块同样大：`FILE_CHUNK_BYTES`）。 */
const FILE_CHUNK_BYTES = 64 * 1024

/** 宿主答复的错误：连接层的 `ProtocolError` 带着它（测试里的假宿主也给出同样的形状）。 */
export function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 调用宿主；失败经 `translate` 翻成 0.12 的错误类，翻不了的原样抛出。 */
export async function settle<T>(call: Promise<unknown>, translate: (code: string, error: unknown) => Error | undefined): Promise<T> {
  try {
    return await call as T
  } catch (error) {
    const code = codeOf(error)
    throw (code === undefined ? undefined : translate(code, error)) ?? error
  }
}

/** 读取类的调用：`signal` 接到这次调用上，已中止时一律抛 `signal.reason`，不交出结果，也不把宿主的 `cancelled` 交给调用方。 */
export async function read<T>(signal: AbortSignal | undefined, call: (signal: AbortSignal | undefined) => Promise<unknown>, translate: (code: string, error: unknown) => Error | undefined): Promise<T> {
  signal?.throwIfAborted()
  try {
    return await settle<T>(call(signal), translate)
  } finally {
    signal?.throwIfAborted()
  }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

function fromBase64(text: string): Uint8Array {
  const buffer = Buffer.from(text, 'base64')
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
}

const fsError = (code: string, error: unknown): Error | undefined =>
  (FS_ERROR_CODES as readonly string[]).includes(code) ? new FsError(messageOf(error), code as FsErrorCode, { cause: error }) : undefined

const attachmentError = (code: string, error: unknown): Error | undefined =>
  (ATTACHMENT_ERROR_CODES as readonly string[]).includes(code) ? new AttachmentError(messageOf(error), code as AttachmentErrorCode, { cause: error }) : undefined

/** 模型层的错误码是 0.12 的大写写法（`NO_ADAPTER`、`UNKNOWN_MODEL`）；宿主协议自己的是小写的。 */
const llmError = (code: string, error: unknown): Error | undefined =>
  /^[A-Z][A-Z0-9_]*$/.test(code) ? new LlmError(messageOf(error), code, { cause: error }) : undefined

/** 宿主收下这项注册：校验错误翻成 0.12 的错误类。没人等它时不算没接住的拒绝（运行时已经记了日志）。 */
function readyOf(registration: RegisteredOnHost): Promise<void> {
  const ready = settle<void>(registration.ready ?? Promise.resolve(), llmError)
  ready.catch(() => {})
  return ready
}

/** 本进程拿到的目标 → 它的绝对路径：`processPath` 照 0.12 是同步的，路径随目标一起回来。 */
const processPaths = new WeakMap<FsTarget, string>()

/** 宿主直接给出的目标（列目录的子项、`fs/*` 扩展点的载荷）：本机的文件服务里路径就是 `targetKey`。 */
export function knownTarget(target: FsTarget): FsTarget {
  processPaths.set(target, target.targetKey)
  return target
}

export function fileSystemService(host: HostPort): ServiceClass {
  return class FileSystem extends Service implements FileSystemService {
    constructor(ctx: Context) {
      super(ctx, 'fs')
    }

    async resolve(path: string, opts: { readonly cwd?: string; readonly signal?: AbortSignal } = {}): Promise<FsTarget> {
      const { target, processPath } = await read<{ target: FsTarget; processPath: string }>(
        opts.signal, (cancel) => host.call('fs', 'resolve', [path, opts.cwd ?? null], host.pluginOf(this.ctx), cancel), fsError)
      processPaths.set(target, processPath)
      return target
    }

    processPath(target: FsTarget): string {
      // 复制过的目标（展开、存成 JSON 再读回）认不出对象，本机的文件服务里绝对路径的 targetKey 就是进程路径（同 0.12）
      const path = processPaths.get(target) ?? (typeof target?.targetKey === 'string' && isAbsolute(target.targetKey) ? target.targetKey : undefined)
      if (path === undefined) throw new Error('ctx.fs.processPath() takes a target returned by ctx.fs.resolve() or ctx.fs.listDir() in this process, or given by an fs/* extension point')
      return path
    }

    /** 同 0.12 的本机后端：只看路径，不访问文件。 */
    fileUrl(target: FsTarget): string {
      return pathToFileURL(this.processPath(target)).href
    }

    contains(parent: FsTarget, child: FsTarget): boolean {
      const path = relative(this.processPath(parent), this.processPath(child))
      return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
    }

    /** 0.12 的执行环境可能隔着容器；这里插件进程与宿主同机同文件系统，宿主的绝对路径就是插件进程能打开的路径，不用问宿主。 */
    processPathFromHostPath(hostPath: string): string | undefined {
      return isAbsolute(hostPath) ? hostPath : undefined
    }

    async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
      const info = await read<FsInfo | null>(signal, (cancel) => host.call('fs', 'stat', [target], host.pluginOf(this.ctx), cancel), fsError)
      return info ?? undefined
    }

    async lstat(path: string, opts: { readonly cwd?: string } = {}, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
      const info = await read<FsPathInfo | null>(signal, (cancel) => host.call('fs', 'lstat', [path, opts.cwd ?? null], host.pluginOf(this.ctx), cancel), fsError)
      return info ?? undefined
    }

    async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
      return await read<string>(signal, (cancel) => host.call('fs', 'readText', [target], host.pluginOf(this.ctx), cancel), fsError)
    }

    /** 同 0.12：拿到迭代器不读文件，失败在迭代时抛出。 */
    async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
      const plugin = host.pluginOf(this.ctx)
      return (async function* () {
        for (let offset = 0; ;) {
          const chunk = await read<FsTextChunk>(signal, (cancel) => host.call('fs', 'readTextChunk', [target, offset], plugin, cancel), fsError)
          if (chunk.nextOffset === undefined) return
          // 只有 BOM 的一块去掉之后是空的
          if (chunk.text !== '') yield chunk.text
          offset = chunk.nextOffset
        }
      })()
    }

    async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
      return fromBase64(await read<string>(signal, (cancel) => host.call('fs', 'readBytes', [target, maxBytes], host.pluginOf(this.ctx), cancel), fsError))
    }

    async readByteRange(target: FsTarget, range: { readonly offset: number; readonly length: number }, signal?: AbortSignal): Promise<Uint8Array> {
      return fromBase64(await read<string>(signal, (cancel) => host.call('fs', 'readByteRange', [target, range.offset, range.length], host.pluginOf(this.ctx), cancel), fsError))
    }

    /** 排序同 0.12 的本机后端（`localeCompare`），宿主只负责列出来。 */
    async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
      const entries = await read<FsDirEntry[]>(signal, (cancel) => host.call('fs', 'listDir', [target], host.pluginOf(this.ctx), cancel), fsError)
      for (const entry of entries) knownTarget(entry.target)
      return entries.sort((left, right) => left.name.localeCompare(right.name))
    }

    async writeBytes(target: FsTarget, data: Uint8Array, options: FsWriteBytesOptions = {}): Promise<FsWritten> {
      options.signal?.throwIfAborted()
      const args = [target, toBase64(data), options.execution?.token ?? null, options.expected ?? null]
      return await settle(host.call('fs', 'writeBytes', args, host.pluginOf(this.ctx)), fsError)
    }

    /** 宿主只开了 `writeBytes`：文本在这里编码，写入条件、本轮改动记录与沙箱都走同一条路。 */
    async writeText(target: FsTarget, content: string, options: FsWriteBytesOptions = {}): Promise<FsWritten> {
      return await this.writeBytes(target, new TextEncoder().encode(content), options)
    }

    async editText(target: FsTarget, edit: FsEditRequest, options: FsEditOptions = {}): Promise<FsEditOutcome> {
      options.signal?.throwIfAborted()
      const args = [target, edit, options.execution?.token ?? null, options.expected?.version ?? null]
      return await settle(host.call('fs', 'editText', args, host.pluginOf(this.ctx)), fsError)
    }

    async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>> {
      signal.throwIfAborted()
      const path = this.processPath(target)
      const stop = new AbortController()
      const aborted = (): void => { stop.abort(signal.reason) }
      signal.addEventListener('abort', aborted, { once: true })
      // 挂在调用方的作用域上：插件停用时随之停止，不用自己收拾
      const release = this.ctx.effect(() => () => { stop.abort() }, 'fs.watch')
      const frames = host.stream('fsWatch', 'watch', [path], host.pluginOf(this.ctx), stop.signal)[Symbol.asyncIterator]() as AsyncIterator<FsWatchFrame>
      const stopped = (): void => {
        signal.removeEventListener('abort', aborted)
        void release()
      }
      try {
        await settle(frames.next(), fsError)
      } catch (error) {
        stopped()
        signal.throwIfAborted()
        throw error
      }
      const pump = (async () => {
        try {
          for (;;) {
            const { done } = await settle<IteratorResult<FsWatchFrame>>(frames.next(), fsError)
            if (done === true) throw new FsError('the file watch ended unexpectedly', 'FS_IO_ERROR')
            notify(changed)
          }
        } catch (error) {
          // 调用方要停的不算失败
          if (!stop.signal.aborted) notify(changed, error instanceof Error ? error : new Error(String(error)))
        } finally {
          stopped()
        }
      })()
      return async () => {
        stop.abort()
        await pump
      }
    }
  }
}

/** 调用方的回调抛错只算它自己的错，不打断监听。 */
function notify(changed: (error?: Error) => void, error?: Error): void {
  try {
    changed(error)
  } catch (thrown) {
    console.error('[plugin-runtime] ctx.fs.watch callback failed:', thrown)
  }
}

function imageUpload({ data, mediaType, name }: SaveImageAttachment) {
  return { data: toBase64(data), mediaType, ...name === undefined ? {} : { name } }
}

/**
 * 分块上传：`uploadFile` 这个流就是上传的生命，块经 `appendFile` 一次一块地发（等宿主写下才发下一块），`finishFile` 之后流给出引用。
 * 不管因为什么结束都停下这个流，宿主丢掉它时删除暂存文件（见 crates/agent/src/attachments/api.rs）。
 */
async function uploadFile(host: HostPort, plugin: string | undefined, { data, signal, name }: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
  signal?.throwIfAborted()
  const stop = new AbortController()
  const abort = (): void => { stop.abort(signal?.reason) }
  signal?.addEventListener('abort', abort, { once: true })
  const frames = host.stream('attachments', 'uploadFile', [name ?? null], plugin, stop.signal)[Symbol.asyncIterator]() as AsyncIterator<FileUploadFrame>
  const source = data[Symbol.asyncIterator]()
  try {
    const started = (await settle<IteratorResult<FileUploadFrame>>(frames.next(), attachmentError)).value as FileUploadFrame & { kind: 'started' }
    // 下一条是结果。中止或上传在宿主那边先失败（等块超时）时它先拒绝：来源卡住也不再等
    const outcome = settle<IteratorResult<FileUploadFrame>>(frames.next(), attachmentError)
    const interrupted = outcome.then(() => new Promise<never>(() => {}))
    interrupted.catch(() => {})
    for (;;) {
      const chunk = await Promise.race([source.next(), interrupted])
      if (chunk.done === true) break
      for (let start = 0; start < chunk.value.byteLength; start += FILE_CHUNK_BYTES) {
        const part = chunk.value.subarray(start, start + FILE_CHUNK_BYTES)
        await settle(Promise.race([host.call('attachments', 'appendFile', [started.upload, toBase64(part)], plugin), interrupted]), attachmentError)
      }
    }
    await settle(Promise.race([host.call('attachments', 'finishFile', [started.upload], plugin), interrupted]), attachmentError)
    return ((await outcome).value as FileUploadFrame & { kind: 'saved' }).file
  } finally {
    signal?.removeEventListener('abort', abort)
    void Promise.resolve(source.return?.()).catch(() => {})
    stop.abort()
    await frames.return?.()
  }
}

/** 逐块读存下的文件：一块向宿主要一次，这边算摘要。读完才知道摘要对不对，所以迭代正常结束才算读到了完整的文件。 */
async function* readFile(host: HostPort, plugin: string | undefined, ref: FileAttachmentRef, signal: AbortSignal | undefined): AsyncGenerator<Uint8Array> {
  const hash = createHash('sha256')
  let bytes = 0
  for (;;) {
    const chunk = fromBase64(await read<string>(signal, (cancel) => host.call('attachments', 'readFileChunk', [ref, bytes], plugin, cancel), attachmentError))
    if (chunk.byteLength === 0) break
    hash.update(chunk)
    bytes += chunk.byteLength
    yield chunk
  }
  if (bytes !== ref.bytes || `sha256:${hash.digest('hex')}` !== ref.attachmentId) {
    throw new AttachmentError('Stored file attachment failed integrity verification.', 'ATTACHMENT_CORRUPT')
  }
}

export function attachmentsService(host: HostPort): ServiceClass {
  return class Attachments extends Service implements AttachmentStoreService {
    imageLimits!: ImageAttachmentLimits

    constructor(ctx: Context) {
      super(ctx, 'attachments')
    }

    /**
     * `imageLimits` 照 0.12 是同步属性，跨进程只能先读好：服务要等这里兑现才算提供，依赖它的插件看到的总是读好的快照。
     * 宿主里是常量，快照不会过期。
     */
    async [Service.init](): Promise<void> {
      this.imageLimits = Object.freeze(await host.call('attachments', 'imageLimits', [], undefined) as ImageAttachmentLimits)
    }

    async validateImage(input: SaveImageAttachment): Promise<void> {
      await settle(host.call('attachments', 'validateImage', [imageUpload(input)], host.pluginOf(this.ctx)), attachmentError)
    }

    async saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]> {
      return await settle(host.call('attachments', 'saveImages', [inputs.map(imageUpload)], host.pluginOf(this.ctx)), attachmentError)
    }

    /** 图片已经是 base64，直接走 `saveImages` 的整批准入（字节由宿主核对规范写法）。 */
    async admitPromptContent(content: readonly AttachmentAdmissionPart[]): Promise<AdmittedPromptContentPart[]> {
      const images = content.flatMap((part) => part.type === 'image' ? [{ data: part.data, mediaType: part.mediaType, ...part.name === undefined ? {} : { name: part.name } }] : [])
      const refs = images.length === 0 ? [] : await settle<ImageAttachmentRef[]>(host.call('attachments', 'saveImages', [images], host.pluginOf(this.ctx)), attachmentError)
      let next = 0
      return content.map((part) => {
        if (part.type === 'text') return { type: 'text', text: part.text }
        if (part.type === 'file') return { type: 'file', attachment: part.attachment }
        return { type: 'image', attachment: refs[next++]! }
      })
    }

    async admitEncodedFile(input: EncodedFileAttachment): Promise<FileAttachmentRef> {
      return await settle(host.call('attachments', 'saveFile', [input], host.pluginOf(this.ctx)), attachmentError)
    }

    async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
      return await settle(host.call('attachments', 'saveImage', [imageUpload(input)], host.pluginOf(this.ctx)), attachmentError)
    }

    async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
      return { ref, data: fromBase64(await read<string>(signal, (cancel) => host.call('attachments', 'readImage', [ref], host.pluginOf(this.ctx), cancel), attachmentError)) }
    }

    async imageHostPath(ref: ImageAttachmentRef): Promise<string> {
      return await settle(host.call('attachments', 'imageHostPath', [ref], host.pluginOf(this.ctx)), attachmentError)
    }

    async saveFile({ data, name }: SaveFileAttachment): Promise<FileAttachmentRef> {
      return await this.admitEncodedFile({ data: toBase64(data), ...name === undefined ? {} : { name } })
    }

    async saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
      return await uploadFile(host, host.pluginOf(this.ctx), input)
    }

    readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
      return readFile(host, host.pluginOf(this.ctx), ref, signal)
    }

    async fileHostPath(ref: FileAttachmentRef): Promise<string> {
      return await settle(host.call('attachments', 'fileHostPath', [ref], host.pluginOf(this.ctx)), attachmentError)
    }

    async readImageRequest(ref: ImageAttachmentRef, target: ImageRequestTarget, signal?: AbortSignal): Promise<RequestImageAttachment> {
      const version = await read<RequestImageVersion>(signal, (cancel) => host.call('attachments', 'readImageRequest', [ref, target], host.pluginOf(this.ctx), cancel), attachmentError)
      return { ...version, data: fromBase64(version.data), depth: 'uchar', space: 'srgb' }
    }
  }
}

/** 深度冻结一份数据（宿主给的 JSON 或它的副本）。 */
function freezeValue<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) freezeValue(item)
  }
  return value
}

export function llmService(host: HostPort): ServiceClass {
  return class Llm extends Service implements LlmService {
    constructor(ctx: Context) {
      super(ctx, 'llm')
    }

    registerRoute(route: RouteDeclaration, credentials: (provider: string) => RouteCredentials | Promise<RouteCredentials>): () => void {
      const plugin = host.pluginOf(this.ctx)
      return this.ctx.effect(
        () => host.register('llm', 'registerRoute', [route], plugin, (provider) => credentials(provider as string)),
        `llm.registerRoute(${route.provider})`,
      )
    }

    registerAdapter(routes: readonly RouteDeclaration[], adapter: LlmAdapter): AdapterRegistrationHandle {
      if (routes.length === 0) throw new LlmError('an adapter must register at least one provider', 'INVALID_ADAPTER')
      const plugin = host.pluginOf(this.ctx)
      // 宿主按 token 找到这项注册：replace 不是一项新的注册
      const token = crypto.randomUUID()
      let ready!: Promise<void>
      const dispose = this.ctx.effect(() => {
        const registration = host.register('llm', 'registerAdapter', [token, routes], plugin, (input, signal) => adapter.stream(freezeDeep(input as LlmStreamOptions, signal)))
        ready = readyOf(registration)
        return registration
      }, `llm.registerAdapter(${routes.map((route) => route.provider).join(', ')})`)
      return Object.assign(() => { void dispose() }, {
        ready,
        replace: async (next: readonly RouteDeclaration[]) => { await settle(host.call('llm', 'replaceAdapterRoutes', [token, next], plugin), llmError) },
      })
    }

    async listProviders(): Promise<LlmProviderInfo[]> {
      return await settle(host.call('llm', 'listProviders', [], host.pluginOf(this.ctx)), llmError)
    }

    async listModels(provider: string): Promise<LlmModelInfo[]> {
      return await settle(host.call('llm', 'listModels', [provider], host.pluginOf(this.ctx)), llmError)
    }

    registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle {
      if (entries.length === 0) throw new LlmError('a configurable-provider registration must declare at least one provider', 'INVALID_DIRECTORY')
      const plugin = host.pluginOf(this.ctx)
      const token = crypto.randomUUID()
      let ready!: Promise<void>
      const dispose = this.ctx.effect(() => {
        const registration = host.register('llm', 'registerConfigurableProviders', [token, entries], plugin, undefined)
        ready = readyOf(registration)
        return registration
      }, 'llm.registerConfigurableProviders()')
      return Object.assign(() => { void dispose() }, {
        ready,
        replace: async (next: readonly LlmConfigurableProvider[]) => { await settle(host.call('llm', 'replaceConfigurableProviders', [token, next], plugin), llmError) },
      })
    }

    async listConfigurableProviders(): Promise<LlmConfigurableProvider[]> {
      return await settle(host.call('llm', 'listConfigurableProviders', [], host.pluginOf(this.ctx)), llmError)
    }

    registerModelDiscovery(settingsNs: string, discover: (request: LlmModelDiscoveryRequest, signal: AbortSignal) => readonly LlmDiscoveredModel[] | Promise<readonly LlmDiscoveredModel[]>): () => void {
      const plugin = host.pluginOf(this.ctx)
      return this.ctx.effect(
        () => host.register('llm', 'registerModelDiscovery', [settingsNs], plugin, (request, signal) => discover(request as LlmModelDiscoveryRequest, signal)),
        `llm.registerModelDiscovery(${settingsNs})`,
      )
    }

    async discoverModels(settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal): Promise<LlmDiscoveredModel[]> {
      return await read(signal, () => host.call('llm', 'discoverModels', [settingsNs, request], host.pluginOf(this.ctx), signal), llmError)
    }

    async remoteDiscoverModels(settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal): Promise<LlmDiscoveredModel[]> {
      try {
        return await this.discoverModels(settingsNs, request, signal)
      } catch (error) {
        throw new RemoteError('llm/model-discovery-rejected', messageOf(error), { settingsNs, ...request.baseURL === undefined ? {} : { baseURL: request.baseURL } }, { cause: error })
      }
    }

    async providerRetryPolicy(provider: string): Promise<ResolvedRetryPolicy> {
      return await settle(host.call('llm', 'providerRetryPolicy', [provider], host.pluginOf(this.ctx)), llmError)
    }

    async imageRequestPricing(provider: string, model: string): Promise<LlmImageRequestPricing | undefined> {
      const pricing = await settle<LlmImageRequestPricing | null>(host.call('llm', 'imageRequestPricing', [provider, model], host.pluginOf(this.ctx)), llmError)
      return pricing ?? undefined
    }

    async fileRequestText(ref: UserFile): Promise<string> {
      return await settle(host.call('llm', 'fileRequestText', [ref], host.pluginOf(this.ctx)), llmError)
    }

    async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig> {
      return await read(signal, () => host.call('llm', 'resolveCallConfig', [config], host.pluginOf(this.ctx), signal), llmError)
    }

    /**
     * 两步：先在宿主钉住路由的注册快照、拿到它的模型信息，`configure` 在这里同步跑（同 0.12），结果再按同一份快照校验、补默认值。
     * 句柄是宿主里的 id，这里不碰凭据。
     */
    async prepareCall(config: LlmCallConfig, signal?: AbortSignal, configure?: ConfigureCall): Promise<PreparedLlmCall> {
      const plugin = host.pluginOf(this.ctx)
      const { provider, model, ...controls } = config
      const bound = await read<BoundCall>(signal, () => host.call('llm', 'bindCall', [provider, model], plugin, signal), llmError)
      const proposed = configure === undefined ? config : { ...configure(freezeValue(structuredClone(controls)), freezeValue(structuredClone(bound.model))), provider, model }
      const prepared = await read<PreparedCallInfo>(signal, () => host.call('llm', 'configureBoundCall', [bound.id, proposed], plugin, signal), llmError)
      let dispatched = false
      return Object.freeze({
        ...freezeValue(prepared),
        stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
          if (dispatched) throw new LlmError('a prepared LLM call can only be dispatched once', 'INVALID_PREPARED_CALL')
          if (!callConfigEquals(options, prepared.config)) throw new LlmError('prepared LLM call config changed before adapter dispatch', 'INVALID_PREPARED_CALL')
          dispatched = true
          const { signal: dispatchSignal, ...request } = options
          return host.stream('llm', 'streamPrepared', [bound.id, request], plugin, dispatchSignal) as AsyncIterable<StreamChunk>
        },
      })
    }

    async resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
      return await read(signal, (cancel) => host.call('llm', 'resolveModelInfo', [provider, model], host.pluginOf(this.ctx), cancel), llmError)
    }

    stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      const { signal, ...request } = options
      return host.stream('llm', 'stream', [request], host.pluginOf(this.ctx), signal) as AsyncIterable<StreamChunk>
    }
  }
}
