/**
 * 插件 remote 的一致性测试插件：按 0.12 的写法提供一个 remote 服务，
 * 由 Rust 宿主的测试经宿主协议调用：请求/应答、业务错误带 details、流式、界面取消时收到取消信号、随插件停用撤销。
 */
import type { Context } from 'cordis'
import { Remote, RemoteError, TypertRemoteService } from '@ftai/plugin-sdk/host'

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap {
    'conformance/refused': { readonly reason: string }
  }
}

export class ConformanceRemote extends TypertRemoteService {
  /** 收到过的取消。 */
  private cancellations = 0

  constructor(ctx: Context) {
    super(ctx, 'conformanceRemote')
  }

  @Remote
  async reverse(text: string): Promise<string> {
    return [...text].reverse().join('')
  }

  @Remote
  async refuse(): Promise<never> {
    throw new RemoteError('conformance/refused', 'refused on purpose', { reason: 'test' })
  }

  @Remote({ mode: 'stream' })
  async *count(to: number): AsyncGenerator<number> {
    for (let index = 1; index <= to; index++) yield index
  }

  /** 一直等到界面取消。 */
  @Remote
  async hang(signal: AbortSignal): Promise<null> {
    await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    this.cancellations++
    return null
  }

  @Remote('cancellations')
  async cancelled(): Promise<number> {
    return this.cancellations
  }
}

export default ConformanceRemote
