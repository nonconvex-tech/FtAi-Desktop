/**
 * 收件箱子来源的令牌：对话里的模型要令牌时，界面在那个对话里弹框让用户填，值存进本插件的凭据，跑取消息的命令时经环境变量给脚本。
 * 模型只知道填没填，拿不到值；值也不进会话、快照与日志。每个来源一份，再填一次就是更换。
 */
import type { Context } from 'cordis'
import type { TokenRequest } from './types.ts'
import { INBOX_PREFIX } from './feed-on.ts'

/** 弹框等多久没人填就算了（产品约束）：在子 agent、手机上发起时弹不到用户面前，不能一直等。 */
export const TOKEN_WAIT_MS = 30 * 60_000
/** 令牌最长多少字（产品约束）。 */
const TOKEN_MAX = 4096

/** 凭据的引用名（环境变量的写法）。文件夹名里 `-` 与 `_` 都合法，分别转义，免得 `a-b` 与 `a_b` 共用一份。 */
export const sourceTokenRef = (id: string) =>
  `SUPERAGENT_SOURCE_${id.slice(INBOX_PREFIX.length).toUpperCase().replace(/[-_]/g, char => char === '-' ? '_D' : '_U')}`

/** 收拾用户粘贴的令牌：去掉两头空白；空的、过长的或带控制字符（含换行）的不收，为 null。 */
export function cleanToken(value: unknown): string | null {
  const token = typeof value === 'string' ? value.trim() : ''
  // eslint-disable-next-line no-control-regex
  return token && token.length <= TOKEN_MAX && !/[\u0000-\u001f\u007f]/.test(token) ? token : null
}

export class SourceTokens {
  private readonly waiting = new Map<string, { request: TokenRequest; source: string; settle(saved: boolean): void }>()

  constructor(private readonly credentials: Pick<Context['credentials'], 'resolve' | 'set' | 'unset'>, private readonly changed: () => void) {}

  /** 等着用户填的，推给界面。 */
  requests(): TokenRequest[] {
    return [...this.waiting.values()].map(item => item.request)
  }

  /** 弹框并等用户：填好并存下为 true，用户关掉为 false；调用取消或超过 {@link TOKEN_WAIT_MS} 时抛错。 */
  ask(source: string, request: Omit<TokenRequest, 'id'>, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new Error('cancelled')); return }
      const id = crypto.randomUUID()
      const finish = (end: () => void) => {
        if (!this.waiting.delete(id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.changed()
        end()
      }
      const abort = () => finish(() => reject(new Error('cancelled')))
      const timer = setTimeout(() => finish(() => reject(new Error('the user did not respond to the token dialog; it shows only in the main conversation in the desktop app'))), TOKEN_WAIT_MS)
      signal.addEventListener('abort', abort, { once: true })
      this.waiting.set(id, { request: { ...request, id }, source, settle: saved => finish(() => resolve(saved)) })
      this.changed()
    })
  }

  /** 界面的回答：`token` 为 null 是用户关掉。返回是否有效；存失败时抛错，弹框留着可以再试。已不在等的忽略。 */
  async answer(id: string, token: string | null): Promise<boolean> {
    const item = this.waiting.get(id)
    if (!item) return true
    if (token !== null) {
      const clean = cleanToken(token)
      if (!clean) return false
      await this.credentials.set(sourceTokenRef(item.source), clean)
    }
    item.settle(token !== null)
    return true
  }

  async get(source: string): Promise<string | null> {
    return (await this.credentials.resolve(sourceTokenRef(source)))?.value ?? null
  }

  /** 来源移除了：令牌一起删，还等着填的弹框收掉。 */
  async forget(source: string): Promise<void> {
    for (const item of [...this.waiting.values()]) if (item.source === source) item.settle(false)
    await this.credentials.unset(sourceTokenRef(source))
  }
}
