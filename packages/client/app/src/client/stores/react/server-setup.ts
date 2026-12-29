import { createStore } from 'zustand/vanilla'
import { logger } from '@/lib/logger'
import { RemoteJoinError, type RemoteJoinEvent, type RemoteJoinKey } from '@/services/remote-devices.service'
import type { ReactRemoteDevices } from './remote-devices'

/** 官网的安装脚本：装好命令行后接着跑 `ftai setup`。 */
const INSTALL_SCRIPT = 'https://ftai.chat/desktop/install.sh'

/** 服务器上有没有装好 `ftai`：`install` 先安装再接入，`installed` 已经装好、只接入。 */
export type ServerSetupMode = 'install' | 'installed'

/**
 * 服务器上运行的命令。添加码随命令带给 `ftai setup`：服务器凭它登录到这个账号、免输配对码；安装脚本只是装好后接着运行它。
 * 添加码可能以 `-` 开头，0.16.10 及更早的 `ftai` 只有写成 `--join=` 才不会把它当成选项；安装脚本只认空格的写法。
 */
export function serverSetupCommand(mode: ServerSetupMode, code: string) {
  return mode === 'installed' ? `ftai setup --join=${code}` : `curl -fsSL ${INSTALL_SCRIPT} | sh -s -- --join ${code}`
}

/**
 * - `starting`：正在生成添加码；
 * - `command`：命令已给出，等用户在服务器上运行；
 * - `verify`：服务器发起了登录，确认页已在浏览器里打开，等用户在那里确认；
 * - `online`：已确认，等服务器开启远程控制并上线；
 * - `connecting`：已经加进来，连接的进展看远程设备里它的状态；
 * - `done`：连上了；
 * - `failed`：这一轮没成（{@link ServerSetupState.notice}）；走到哪一步记在 {@link ServerSetupState.reached}，界面照旧画出
 *   已经完成的步骤，再按原因给出路。
 */
export type ServerSetupPhase = 'starting' | 'command' | 'verify' | 'online' | 'connecting' | 'done' | 'failed'

/**
 * 这一轮没成的原因：`denied` 用户在确认页拒绝了，`expired` 添加码过期了（10 分钟），`offline` 确认后服务器迟迟没上线，
 * `signedOut` 这台电脑没登录，`unreachable` 连不上账号服务，`removed` 连接途中这台服务器被移除了。
 */
export type ServerSetupNotice = 'denied' | 'expired' | 'offline' | 'signedOut' | 'unreachable' | 'removed' | 'failed'

export interface ServerSetupState {
  phase: ServerSetupPhase
  /** 用户选的接入方式；重新生成命令时沿用。 */
  mode: ServerSetupMode
  /** 给用户复制的命令；还没生成时为空串。 */
  command: string
  /** 发起登录的那台服务器自报的机器名与来源地址。 */
  device: { name: string; ip: string | null } | null
  /** 确认页的地址，给「重新打开」用。 */
  verificationUri: string | null
  /** 把本机已注册托管模型的凭据共享给服务器；{@link ServerSetup.canShareKey} 为假时不起作用。 */
  shareKey: boolean
  notice: ServerSetupNotice | null
  /** 失败前走到的那一步（`failed` 之外与 `phase` 相同）。 */
  reached: Exclude<ServerSetupPhase, 'failed'>
  /** 加进来的那台服务器（远程设备的 serverId）。 */
  serverId: string | null
  /** 共享给它的 Key 的去向；不是经添加码验证过的连接时没有。 */
  sharedKey: RemoteJoinKey | null
  /** 添加码到期的时刻（毫秒）；还没生成时为 null。到点还没确认就按过期结束，不等宿主下一次问到。 */
  expiresAt: number | null
  /** 宿主一时连不上账号服务、正在重试：界面说一声；宿主问到下一步后撤掉。 */
  stalled: boolean
}

/**
 * 「添加新的 Linux 服务器」的流程。用户只做两件事：在服务器上粘贴命令，在
 * 浏览器里点确认。每一段都由真实状态推进：
 *
 * 1. 宿主生成一次性的添加码并向账号服务登记，命令里带着它。
 * 2. 服务器上的 `ftai setup` 凭它发起设备登录；这里收到后在系统浏览器里打开账号服务的确认页，用户在那里确认。确认页由
 *    账号服务出：是不是自己的机器、要不要让它登录，由用户在账号服务的页面上决定。
 * 3. 服务器登录后自己开启远程控制并上线；宿主按它的设备标识认出它，这里把它加进侧栏并带着这次添加连上去，握手时双方凭
 *    添加码互相验证，不用输配对码。要共享 Key 的，验证过了才交给它。
 *
 * 服务器那一侧没能自动配对（添加码过期等）时，连接照常走人工配对，配对码显示在这里。
 */
export function createServerSetup(deps: {
  remote: ReactRemoteDevices
  /** 在系统浏览器里打开确认页。 */
  openExternal(url: string): Promise<unknown>
  /** 这台电脑有可以共享的托管模型凭据（由已注册的托管模型扩展决定）。 */
  canShareKey(): boolean
}) {
  const store = createStore<ServerSetupState>(() => ({
    phase: 'starting',
    mode: 'install',
    command: '',
    device: null,
    verificationUri: null,
    shareKey: true,
    notice: null,
    reached: 'starting',
    serverId: null,
    sharedKey: null,
    expiresAt: null,
    stalled: false
  }))
  let disposed = false,
    // 每一轮的中止信号：重新生成或关掉之后，旧一轮的结果不再写进来
    round = new AbortController(),
    unsubscribe = () => {},
    expiry: ReturnType<typeof setTimeout> | undefined,
    // 这一轮的添加码；换接入方式只换命令的写法，用的还是它
    code = ''
  const set = (next: Partial<ServerSetupState>) => {
    if (disposed) return
    // 失败时留着走到的那一步，界面据此保留已完成的进度
    if (next.phase && next.phase !== 'failed') next = { ...next, reached: next.phase }
    store.setState(next)
  }
  function fail(signal: AbortSignal, error: unknown) {
    if (signal.aborted) return
    if (!(error instanceof RemoteJoinError)) logger.warn('[react:server-setup] adding the server failed', error)
    set({ phase: 'failed', notice: error instanceof RemoteJoinError ? error.code : 'failed' })
  }
  function open(url: string) {
    void deps.openExternal(url).catch((error: unknown) => logger.warn('[react:server-setup] could not open the confirmation page', error))
  }
  /** 跟着这台设备的连接状态：连上就完成；之后断开不再退回去（侧栏照常显示它的状态）。 */
  function follow(serverId: string) {
    let seen = false
    const check = () => {
      const device = deps.remote.store.getState().devices.find((d) => d.serverId === serverId)
      if (device) seen = true
      // 连接途中被移除（用户在侧栏里移除了它）：这一轮结束，不再一直转圈
      else if (seen && store.getState().phase === 'connecting') set({ phase: 'failed', notice: 'removed' })
      if (device?.joined !== undefined && store.getState().sharedKey !== device.joined) set({ sharedKey: device.joined })
      if (device?.status.kind === 'ready') set({ phase: 'done' })
    }
    unsubscribe = deps.remote.store.subscribe(check)
    check()
  }
  async function receive(signal: AbortSignal, joinId: string, event: RemoteJoinEvent) {
    if (signal.aborted) return
    // 宿主连不上账号服务时说一声；之后到的任何一步都说明又连上了
    if (event.type === 'unreachable') return set({ stalled: true })
    if (store.getState().stalled) set({ stalled: false })
    if (event.type === 'pending') {
      const first = store.getState().phase !== 'verify'
      set({ phase: 'verify', device: { name: event.deviceName, ip: event.ip }, verificationUri: event.verificationUri })
      // 只在服务器刚发起时自动打开一次；之后用户自己点「重新打开」
      if (first) open(event.verificationUri)
    } else if (event.type === 'approved') set({ phase: 'online' })
    else if (event.type === 'denied' || event.type === 'expired') set({ phase: 'failed', notice: event.type })
    else if (event.type === 'online') {
      const { device, shareKey } = store.getState()
      try {
        await deps.remote.addJoined(event.serverId, device?.name ?? '', { joinId, shareCredential: shareKey && deps.canShareKey() })
      } catch (error) {
        fail(signal, error)
        return
      }
      if (signal.aborted) return
      set({ phase: 'connecting', serverId: event.serverId })
      follow(event.serverId)
    }
  }
  async function run() {
    const { signal } = round
    set({ phase: 'starting', command: '', device: null, verificationUri: null, notice: null, serverId: null, sharedKey: null, expiresAt: null, stalled: false })
    unsubscribe()
    unsubscribe = () => {}
    clearTimeout(expiry)
    try {
      const join = await deps.remote.startJoin()
      if (signal.aborted) return
      const expiresAt = Date.now() + join.expiresIn * 1000
      code = join.code
      set({ phase: 'command', command: serverSetupCommand(store.getState().mode, code), expiresAt })
      // 添加码到点：还没确认（命令或确认页这一步）就按过期结束，界面不再显示一条已经失效的命令
      expiry = setTimeout(() => {
        const phase = store.getState().phase
        if (signal.aborted || (phase !== 'command' && phase !== 'verify')) return
        set({ phase: 'failed', notice: 'expired', stalled: false })
        round.abort()
      }, join.expiresIn * 1000)
      // 最后一步（上线后加进侧栏）是异步的，流结束时可能还在做：等它做完再看停在了哪一步
      let receiving = Promise.resolve()
      await deps.remote.onJoinEvent(join.joinId, (event) => { receiving = receive(signal, join.joinId, event) }, signal)
      await receiving
      // 流结束了却没到终态（宿主那边的这次添加没了）：按没成结束，给出重新生成，不停在半路
      const phase = store.getState().phase
      if (!signal.aborted && (phase === 'command' || phase === 'verify' || phase === 'online')) set({ phase: 'failed', notice: 'failed', stalled: false })
    } catch (error) {
      fail(signal, error)
    }
  }
  void run()
  return {
    store,
    canShareKey: deps.canShareKey,
    /** 要不要共享 Key：连上去之前都能改，连上时按当时的选择。 */
    setShareKey(shareKey: boolean) {
      set({ shareKey })
    },
    /** 换接入方式：命令随之改写，添加码与这一轮的进度不变。只在给出命令、等用户运行时能换。 */
    setMode(mode: ServerSetupMode) {
      if (store.getState().phase === 'command') set({ mode, command: serverSetupCommand(mode, code) })
    },
    /** 再打开一次确认页（浏览器没弹出来、被关掉了）。 */
    reopenVerification() {
      const { phase, verificationUri } = store.getState()
      if (!disposed && phase === 'verify' && verificationUri) open(verificationUri)
    },
    /** 这一轮没成：重新生成命令再来。 */
    restart() {
      if (disposed || store.getState().phase !== 'failed') return
      round.abort()
      round = new AbortController()
      void run()
    },
    dispose() {
      if (disposed) return
      disposed = true
      round.abort()
      unsubscribe()
      clearTimeout(expiry)
    }
  }
}

export type ServerSetup = ReturnType<typeof createServerSetup>
