/**
 * 菜单栏图标菜单里电脑操控的一块（`FeatureDefinition.trayMenu`，契约 2.8 起），照 Codex 菜单栏菜单的「Computer Use」。
 *
 * - 订阅宿主的 `busy`（连接断开后由 `$stream` 重开，重开时宿主先推当前状态）。
 * - 有对话在用电脑时，子菜单是普通项「停止使用 <应用>」与那个对话的会话项（文字「打开对话：<标题>」、点了打开对话并调出
 *   主窗口，都由应用负责）；这一行的图标取这个对话画中画卡片里同一应用的图标（订阅宿主的 `views`），取不到就不放。
 *   没有对话在用电脑时，子菜单只有灰色的「没有进行中的操控」。
 * - 点「停止使用」调宿主的 `stop`，参数是那个对话，不唤起主窗口。
 * - 占用或界面语言变化时整份重算并通知；内容不变时快照是同一个对象。`dispose` 停掉全部订阅。
 */
import type { FeatureTrayMenu, FeatureTraySection, MessageScope } from '@ftai/plugin-sdk/features'
import type { ClientRemote, ReconnectingStream } from '@ftai/plugin-sdk/remote'
import type { ComputerUseBusy, ComputerUseHostRemote } from './host-remote.ts'
import type { ComputerUseViewCard } from './host-types.ts'

export interface ComputerUseTrayDeps {
  remote: Pick<ComputerUseHostRemote, 'busy' | 'stop' | 'views'>
  streams: Pick<ClientRemote, '$stream'>
  messages: MessageScope
  warn(message: string, error: unknown): void
}

export interface ComputerUseTrayMenu extends FeatureTrayMenu {
  /** 停掉 `busy`、`views` 与文案的订阅；之后 `select` 不再生效。重复调用不出错。 */
  dispose(): void
}

/** 「停止使用」的项 id：带上会话 id，点的是过时的项（占用已换成别的对话）时能认出来。 */
const STOP_PREFIX = 'stop:'

/** 跟随一路 `$stream`：逐条交给 `onValue`；出错（`disconnected` 以外，那种由 `$stream` 自己重开）交给 `onError`。 */
function follow<T>(stream: ReconnectingStream<T>, onValue: (value: T) => void, onError: (error: unknown) => void) {
  void (async () => {
    for await (const item of stream) {
      onValue(item.value)
      item.accept()
    }
  })().catch(onError)
}

export function createComputerUseTrayMenu(deps: ComputerUseTrayDeps): ComputerUseTrayMenu {
  const listeners = new Set<() => void>()
  let disposed = false
  /** 宿主此刻的占用；还没推来时当作没有对话在用电脑。 */
  let busy: ComputerUseBusy | null = null
  /** 被占用的那个对话的卡片订阅；换了对话就停掉重开，没有占用时不订阅。 */
  let views: { sessionId: string; stream: ReconnectingStream<ComputerUseViewCard[]>; cards: readonly ComputerUseViewCard[] } | null = null
  /** `stop` 还在途的对话：在途时重复点只发一次，结束（不论成败）后再点会再发。 */
  const stopping = new Set<string>()
  /**
   * 已经停成功、宿主还没推来释放的对话。宿主按轮询（约 500 毫秒一次）推送占用的变化，停止成功后要等下一次轮询才推来 null；
   * 这段时间按已停掉显示，不让「停止使用」又冒出来。占用推来别的值（释放、换成别的对话）时清掉。
   */
  let stopped: string | null = null
  let snapshot = compute()

  function compute(): FeatureTraySection {
    const { t } = deps.messages
    const base = { label: t('tray.title'), emptyLabel: t('tray.empty') }
    // 点了「停止使用」就立刻按没有操控显示（不等宿主推释放）；停止失败时 stopping 清掉，回到正在操控的样子
    if (!busy || stopping.has(busy.sessionId) || stopped === busy.sessionId) return { ...base, icons: [], items: [] }
    const bundleId = busy.bundleId
    // 只认同一应用、带图标的卡片：别的应用的图标放在「停止使用 <应用>」这一行旁边会误导。
    const icon = views?.sessionId === busy.sessionId ? views.cards.find(card => card.bundleId === bundleId && card.icon)?.icon : undefined
    return {
      ...base,
      icons: icon ? [icon] : [],
      // 有对话在用电脑：应用据此在菜单栏图标旁画进行中的圆点
      active: true,
      items: [
        { kind: 'action', id: `${STOP_PREFIX}${busy.sessionId}`, label: t('tray.stop', { app: busy.appName }), enabled: true },
        { kind: 'session', sessionId: busy.sessionId },
      ],
    }
  }

  /** 重算快照；内容没变时保留原来的对象、不通知，变了才通知。 */
  function refresh() {
    if (disposed) return
    const next = compute()
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  function closeViews() {
    const current = views
    views = null
    void current?.stream.dispose().catch((error: unknown) => deps.warn('computer-use: closing the tray card stream failed', error))
  }

  /** 卡片订阅跟着占用的对话走：图标要从这个对话画中画卡片里取。 */
  function followViews() {
    const sessionId = busy?.sessionId
    if (views?.sessionId === sessionId) return
    closeViews()
    if (sessionId === undefined) return
    const stream = deps.streams.$stream<ComputerUseViewCard[]>({
      name: 'computer-use tray cards',
      open: signal => deps.remote.views({ sessionId }, signal),
      ended: () => new Error('computer-use tray card stream ended'),
    })
    const current = { sessionId, stream, cards: [] as readonly ComputerUseViewCard[] }
    views = current
    follow(
      stream,
      cards => {
        // 迟到的推送（已换成别的对话、或已撤销）不写进接手方
        if (disposed || views !== current) return
        current.cards = cards
        refresh()
      },
      error => {
        if (disposed || views !== current) return
        // 卡片取不到只影响图标：记警告，清掉图标，子菜单照常
        deps.warn('computer-use: following the tray cards failed', error)
        current.cards = []
        refresh()
      },
    )
  }

  function setBusy(next: ComputerUseBusy | null) {
    busy = next
    // 宿主推来了别的占用（释放了、或换成别的对话）：之前「已停掉、等宿主推释放」的记录作废
    if (stopped !== null && next?.sessionId !== stopped) stopped = null
    followViews()
    refresh()
  }

  const busyStream = deps.streams.$stream<ComputerUseBusy | null>({
    name: 'computer-use busy',
    open: signal => deps.remote.busy(signal),
    ended: () => new Error('computer-use busy stream ended'),
  })
  follow(
    busyStream,
    value => {
      if (!disposed) setBusy(value)
    },
    error => {
      if (disposed) return
      // 占用流不会再重开（断开以外的失败）：不留一个点了也停不掉的「停止使用」，回到空状态
      deps.warn('computer-use: following the busy state failed', error)
      setBusy(null)
    },
  )
  // 切换界面语言时这一行、空状态与「停止使用」的文字跟着变
  const unsubscribeMessages = deps.messages.subscribe(refresh)

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    select(itemId) {
      if (disposed || !itemId.startsWith(STOP_PREFIX)) return
      const sessionId = itemId.slice(STOP_PREFIX.length)
      // 过时的项（占用已换成别的对话、或已释放）什么也不做：不能按旧的项去停另一个对话
      if (busy?.sessionId !== sessionId || stopping.has(sessionId)) return
      stopping.add(sessionId)
      refresh()
      void deps.remote
        .stop({ sessionId })
        .then(result => {
          if (!result.ok) deps.warn('computer-use: stopping computer use from the tray failed', result.error)
          // 只在这个对话仍占着时记：释放可能已经先推来了，那时再记，这个对话下一轮用电脑时会被当成已停掉而不显示
          else if (busy?.sessionId === sessionId) stopped = sessionId
        })
        .catch((error: unknown) => deps.warn('computer-use: stopping computer use from the tray failed', error))
        .finally(() => {
          stopping.delete(sessionId)
          refresh()
        })
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeMessages()
      listeners.clear()
      closeViews()
      void busyStream.dispose().catch((error: unknown) => deps.warn('computer-use: closing the busy stream failed', error))
    },
  }
}
