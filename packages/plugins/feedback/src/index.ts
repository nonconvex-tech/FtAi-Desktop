/**
 * 问题反馈（服务 `ctx.ftaiFeedback`，remote 命名空间 `ftaiFeedback`）。后端在 Rust 宿主的 TS 插件进程里。
 *
 * - **日志包**（bundle.ts）：feedback.md、近 3 天的应用日志、
 *   Guardian 审批记录与可选的会话历史，内容与格式同旧版。会话历史是宿主导出的会话日志（内部 SDK 的 `sessionLog`，
 *   规范的 JSONL，同 0.12 的会话导出）。
 * - **提交**：图片由界面逐张交来上传；日志包在这里打好后直接上传，不再回到界面；
 *   最后提交正文与附件 id。请求经宿主的账号服务（内部 SDK 的 `ftaiAccount`）带登录头发出（出网按设置页的代理），
 *   账号服务不在时按不可用处理。
 * - **会话预览**（preview.ts）：读提交时同一份会话日志，整理成可读的条目给界面看「附上当前会话」会发送什么。
 * @module @ftai/plugin-feedback
 */

import type { Context } from 'cordis'
import { Remote, RemoteError, TypertRemoteService } from '@ftai/plugin-sdk/host'
import type { FtaiAccountApi, FtaiFormPart, FtaiRequest, FtaiResponse } from '@ftai/plugin-sdk-internal/host'
import { buildFeedbackBundle, feedbackProblem, presentOrNull } from './bundle.ts'
import { sessionPreview } from './preview.ts'
import type { FeedbackImage, FeedbackSessionPreview, FeedbackSubmitRequest } from './types.ts'

export type * from './types.ts'

export const FEEDBACK_PATH = '/api/v1/desktop/feedback'
/** 与服务端一致：单张图片 5 MiB、一条反馈至多 10 张。界面选图时按同样的上限先拦（client/limits.ts），这里再查一遍。 */
export const FEEDBACK_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const FEEDBACK_MAX_IMAGES = 10
/** 同旧版：提交 30 秒，上传附件 2 分钟（日志包可能有几 MB）。 */
const SUBMIT_TIMEOUT_MS = 30_000
const UPLOAD_TIMEOUT_MS = 120_000
/** 服务端按它归类反馈，如 `darwin-arm64`。 */
const PLATFORM = `${process.platform}-${process.arch}`

declare module 'cordis' {
  interface Context {
    ftaiFeedback: FtaiFeedback
  }
}

export interface Config {
  /** 写进 feedback.md、随反馈提交的应用版本（主进程给的 package.json 版本）。 */
  appVersion: string
  /** 应用日志目录（主进程给出）；没有时包里不带日志。 */
  logDir?: string | undefined
  /** Guardian 审批记录，与 ftai-guardian 行写的是同一个文件。 */
  auditFile: string
}

type AttachmentKind = 'image' | 'bundle'

/** 要上传的一个文件；字节按 base64，宿主解开后按 multipart 发出。 */
interface Attachment {
  fileName: string
  contentType: string
  dataBase64: string
}

function unavailable(message: string): RemoteError<'ftai-feedback/unavailable'> {
  return new RemoteError('ftai-feedback/unavailable', message, {})
}

function signedOut(): RemoteError<'ftai-feedback/signed-out'> {
  return new RemoteError('ftai-feedback/signed-out', 'not signed in', {})
}

/** 宿主先拦下的图片问题用服务端的同一套业务码，界面只有一张翻译表。 */
function rejected(code: string): RemoteError<'ftai-feedback/rejected'> {
  return new RemoteError('ftai-feedback/rejected', code, { code })
}

/**
 * 解出图片的字节并按服务端的规则检查大小（格式已由 remote 边界按类型校验）。先看 base64 的长度，超限的不解码。
 * @throws RemoteError `ftai-feedback/rejected`（`FEEDBACK_ATTACHMENT_TOO_LARGE`、`FEEDBACK_ATTACHMENT_TYPE_INVALID`）。
 */
export function imageBytes(image: FeedbackImage): Buffer {
  if (image.dataBase64.length > Math.ceil(FEEDBACK_IMAGE_MAX_BYTES / 3) * 4) throw rejected('FEEDBACK_ATTACHMENT_TOO_LARGE')
  const bytes = Buffer.from(image.dataBase64, 'base64')
  if (bytes.length > FEEDBACK_IMAGE_MAX_BYTES) throw rejected('FEEDBACK_ATTACHMENT_TOO_LARGE')
  if (bytes.length === 0) throw rejected('FEEDBACK_ATTACHMENT_TYPE_INVALID')
  return bytes
}

export class FtaiFeedback extends TypertRemoteService {
  static inject = ['sessionLog']

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'ftaiFeedback')
  }

  @Remote
  async uploadImage(image: FeedbackImage, signal: AbortSignal): Promise<string> {
    // 解开再编回去：宿主按标准 base64 严格解码，界面给的可能带换行等字符
    const dataBase64 = imageBytes(image).toString('base64')
    return await this.upload('image', { fileName: image.name || 'image', contentType: image.type, dataBase64 }, signal)
  }

  /**
   * 预览「附上当前会话」会发送的内容：与提交读同一份会话日志，每次调用都重读，所以就是此刻会发送的内容。
   * @throws RemoteError `ftai-feedback/session-required`、`session-not-found`、`session-read-failed`。
   */
  @Remote
  async previewSession(sessionId: string): Promise<FeedbackSessionPreview> {
    return sessionPreview(await this.readSession(presentOrNull(sessionId)))
  }

  /**
   * 打日志包、上传，再提交反馈。会话历史是用户勾选要带的：没有会话 id、找不到或读不出来都直接失败，不静默少带（同旧版）。
   * @returns 服务端的反馈 id。
   * @throws RemoteError `ftai-feedback/*`。
   */
  @Remote
  async submit(request: FeedbackSubmitRequest, signal: AbortSignal): Promise<number> {
    if (request.imageIds.length > FEEDBACK_MAX_IMAGES) throw rejected('FEEDBACK_ATTACHMENT_COUNT_EXCEEDED')
    const { userId } = await this.signedIn()
    const bundle = await this.bundle(request, userId)
    const bundleId = await this.upload('bundle', {
      fileName: 'ftai-feedback.tar.gz',
      contentType: 'application/gzip',
      dataBase64: bundle.toString('base64'),
    }, signal)
    const response = await this.send(FEEDBACK_PATH, {
      method: 'POST',
      body: {
        content: request.details.trim(),
        attachment_ids: [bundleId, ...request.imageIds],
        contact: { email: request.contact.email },
        app_version: this.config.appVersion,
        platform: PLATFORM,
      },
      timeoutMs: SUBMIT_TIMEOUT_MS,
    }, signal)
    const id = readBody(response)?.['id']
    if (typeof id !== 'number') throw unavailable('feedback id missing')
    return id
  }

  private async bundle(request: FeedbackSubmitRequest, userId: string | null): Promise<Buffer> {
    const problem = feedbackProblem(request.details, [request.sessionId, userId])
    if (problem !== undefined) throw new RemoteError(`ftai-feedback/${problem}`, problem, {})
    const sessionId = presentOrNull(request.sessionId)
    const session = request.includeSession ? await this.readSession(sessionId) : undefined
    try {
      return await buildFeedbackBundle(
        { details: request.details.trim(), appVersion: this.config.appVersion, userId, sessionId },
        { logDir: this.config.logDir || undefined, auditFile: this.config.auditFile, session },
        new Date(),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteError('ftai-feedback/bundle-failed', message, { message })
    }
  }

  /** 会话日志的规范 JSONL。宿主的写入同步落盘，读到的已包含刚发生的事件。 */
  private async readSession(sessionId: string | null): Promise<string> {
    if (sessionId === null) throw new RemoteError('ftai-feedback/session-required', 'session id is required', {})
    let text: string | null
    try {
      text = await this.ctx.sessionLog.read(sessionId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteError('ftai-feedback/session-read-failed', message, { message })
    }
    if (text === null) throw new RemoteError('ftai-feedback/session-not-found', `session "${sessionId}" not found`, {})
    return text
  }

  /** 上传一个附件，返回附件 id。 */
  private async upload(kind: AttachmentKind, file: Attachment, signal: AbortSignal): Promise<string> {
    const form: FtaiFormPart[] = [{ kind: 'text', name: 'kind', value: kind }, { kind: 'file', name: 'file', ...file }]
    const response = await this.send(`${FEEDBACK_PATH}/attachments`, { method: 'POST', form, timeoutMs: UPLOAD_TIMEOUT_MS }, signal)
    const id = readBody(response)?.['id']
    if (typeof id !== 'string' || id.length === 0) throw unavailable('attachment id missing')
    return id
  }

  /** 账号服务与已登录的用户 id；账号服务自己先等启动时的登录恢复完，不把「还没恢复」当成未登录。 */
  private async signedIn(): Promise<{ account: FtaiAccountApi; userId: string }> {
    const account = this.ctx.get('ftaiAccount')
    if (account === undefined) throw unavailable('the account service is not running')
    const userId = await account.currentUserId()
    if (userId === null) throw signedOut()
    return { account, userId }
  }

  /**
   * 以当前登录身份发请求，非 2xx 归类：401 为未登录，400 带业务码的为拒绝，其余为不可用。
   * 响应体只取业务码，原文不进错误。宿主的请求不能中途取消：界面取消后不再发下一个请求。
   */
  private async send(path: string, init: FtaiRequest, signal: AbortSignal): Promise<FtaiResponse> {
    signal.throwIfAborted()
    const { account } = await this.signedIn()
    let response: FtaiResponse
    try {
      response = await account.request(path, init)
    } catch (error) {
      throw unavailable(error instanceof Error ? error.message : String(error))
    }
    if (response.status >= 200 && response.status < 300) return response
    if (response.status === 401) throw signedOut()
    const code = response.status === 400 ? errorCode(response.body) : undefined
    if (code !== undefined) throw rejected(code)
    throw unavailable(`HTTP ${String(response.status)}`)
  }
}

/** 400 响应里服务端的业务码；不是 JSON 或没有时为 undefined。 */
function errorCode(body: string): string | undefined {
  try {
    const code = (JSON.parse(body) as { code?: unknown } | null)?.code
    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

/** 读 JSON 对象形的响应体；不是 JSON（如网关错误页）时为不可用。 */
function readBody(response: FtaiResponse): Record<string, unknown> | undefined {
  let body: unknown
  try {
    body = JSON.parse(response.body)
  } catch {
    throw unavailable('response is not JSON')
  }
  return typeof body === 'object' && body !== null ? body as Record<string, unknown> : undefined
}

export default FtaiFeedback
