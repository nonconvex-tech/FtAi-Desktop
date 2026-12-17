import type { AppPreferences } from '@ftai/plugin-sdk/app'
import type { ClientRemote, ReconnectingStream, RemoteResult, RemoteStream } from '@ftai/plugin-sdk/remote'
import type { Status } from './host-types.ts'

// 宿主负责打开浏览器和处理回调。接口只传本机记录的 ID 与脱敏快照，不接收授权地址或令牌。
type Reply = Promise<RemoteResult<Status>>
interface ChatGPTRemote {
  watch(signal?: AbortSignal): RemoteStream<Status>
  signIn(params: { id: string | null }): Reply
  cancel(): Reply
  refresh(): Reply
  switchAccount(params: { id: string }): Reply
  signOut(params: { id: string }): Reply
}

declare module '@ftai/plugin-sdk/remote' {
  interface RemoteNamespaceMap { chatgpt: ChatGPTRemote }
}

type Command = Exclude<keyof ChatGPTRemote, 'watch'>
interface Snapshot {
  status: Status | null
  pending: Command | null
  failure: 'connection' | 'operation' | null
  welcome: boolean
}

export function currentAccount(status: Status | null) {
  return status?.accounts.find(account => account.id === status.currentId)
}

export function available(status: Status | null) {
  return !!status?.models.length && currentAccount(status)?.state === 'authorized'
}

/** 只在本次登录真正取得新许可时提示。冷启动的首帧、切号和解限后刷新都不算首次授权。 */
export function newlyAuthorized(previous: Status | null, next: Status) {
  if (!previous || next.signingIn) return undefined
  // 授权和切号是两件事。目录返回前当前账号可能仍是原账号，目录失败也不影响已获授的许可。
  return next.accounts.find(account => account.state === 'authorized' &&
    !previous.accounts.some(item => item.id === account.id && item.state === 'authorized'))
}

/** 同一代界面共享一个快照流，离开设置页不会取消正在浏览器里进行的登录。 */
export function createRuntime(remote: ClientRemote, prefs: AppPreferences) {
  const host = remote.chatgpt
  const listeners = new Set<() => void>()
  let state: Snapshot = { status: null, pending: null, failure: null, welcome: false }
  let stream: ReconnectingStream<Status> | undefined
  let disposed = false, generation = 0, request = 0, welcomed = false, ready = false
  let beforeLogin: Status | null = null

  function publish(patch: Partial<Snapshot>) {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  async function welcomeOnce(owner: number, id: string) {
    // 只记是否展示过，不把身份、账号标识或用量写入浏览器偏好。偏好不可读时仍在本次激活内去重。
    if (welcomed || await prefs.get('usageNoticeShown', false).catch(() => false) === true) return
    if (disposed || generation !== owner || welcomed || !state.status?.accounts.some(account => account.id === id && account.state === 'authorized')) return
    welcomed = true
    publish({ welcome: true })
    await prefs.set('usageNoticeShown', true).catch(() => {})
  }

  function receive(next: Status) {
    const previous = state.status
    // 操作应答与推送可能交错；切号、取消、退出后的旧快照不能盖回去。
    if (previous && next.revision <= previous.revision) return
    const granted = newlyAuthorized(beforeLogin, next)
    if (!next.signingIn) beforeLogin = null
    if (!next.loading) ready = true
    publish({ status: next, failure: null })
    if (granted) void welcomeOnce(generation, granted.id)
  }

  function disconnect() {
    // 宿主重启后 revision 可从头计数。先废弃旧代响应，再允许重连的首帧作为新基线。
    generation++
    ready = true
    beforeLogin = null
    publish({ status: null, pending: null, failure: 'connection', welcome: false })
  }

  function connect() {
    if (disposed) return
    void stream?.dispose()
    publish({ failure: null })
    const source = remote.$stream<Status>({
      name: 'chatgpt',
      async *open(signal) {
        try {
          // watch 首帧就是当前状态，不能再并行发起一次无序的 status 读取。
          yield* host.watch(signal)
        } catch (error) {
          if (!signal.aborted && stream === source) disconnect()
          throw error
        }
      },
      ended: () => new Error('ChatGPT status stream ended'),
    })
    stream = source
    void (async () => {
      for await (const frame of source) {
        if (disposed || stream !== source) return
        receive(frame.value)
        frame.accept()
      }
    })().catch(() => {
      if (!disposed && stream === source && !state.failure) disconnect()
    })
  }

  async function run(command: Command, invoke: () => Reply) {
    const { status, pending } = state
    if (disposed || !status) return
    // 浏览器已经打开时，即使启动请求的响应还没到，也应允许用户取消。
    if (command === 'cancel' ? !status.signingIn || pending === 'cancel' : pending || status.signingIn || status.loading) return
    const owner = generation, token = ++request
    // 只有发起登录的窗口需要弹出首次用量告知；撤销后不消费迟到的授权结果。
    beforeLogin = command === 'signIn' ? status : null
    publish({ pending: command, failure: null })
    const result = await invoke().catch(() => null)
    if (disposed || owner !== generation || token !== request) return
    if (result?.ok) receive(result.value)
    publish({ pending: null, ...(!result?.ok && { failure: 'operation' }) })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    isReady: () => ready,
    isAvailable: () => available(state.status),
    signIn: (id: string | null) => run('signIn', () => host.signIn({ id })),
    cancel: () => run('cancel', () => host.cancel()),
    refresh: () => run('refresh', () => host.refresh()),
    switchAccount: (id: string) => run('switchAccount', () => host.switchAccount({ id })),
    signOut: (id: string) => run('signOut', () => host.signOut({ id })),
    dismissWelcome: () => publish({ welcome: false }),
    connect,
    dispose() {
      disposed = true
      listeners.clear()
      void stream?.dispose()
    },
  }
}
export type Runtime = ReturnType<typeof createRuntime>
