/**
 * 菜单栏图标菜单里电脑操控的一块（`FeatureDefinition.trayMenu`，契约 2.8 起），照 Codex 菜单栏菜单的「Computer Use」。
 *
 * - 订阅宿主的 `busy`：每个在用电脑的对话一项，带它在用的应用，对话与应用都按最近使用排好（连接断开后由 `$stream`
 *   重开，重开时宿主先推当前状态）。
 * - 子菜单按对话分组（`trayGroups`）：每个对话一行普通项「停止使用 <应用们>」（最多列 3 个应用，多的只报个数），下面一行
 *   那个对话的会话项（文字「打开对话：<标题>」、点了打开对话并调出主窗口，都由应用负责）。没有对话在用电脑时，子菜单
 *   只有灰色的「没有进行中的操控」。
 * - 这一行的图标取各对话画中画卡片里同一应用的图标（逐个订阅在用电脑的对话的 `views`），一个对话的卡片只给它自己的
 *   应用配图标；取不到就不放。
 * - 点「停止使用」调宿主的 `stop`，参数是那个对话，只停这一个对话，不唤起主窗口。
 * - 占用或界面语言变化时整份重算并通知；内容不变时快照是同一个对象。`dispose` 停掉全部订阅。
 */
import type { FeatureTrayItem, FeatureTrayMenu, FeatureTraySection, MessageScope } from '@ftai/plugin-sdk/features'
import type { ClientRemote, ReconnectingStream } from '@ftai/plugin-sdk/remote'
import type { ComputerUseHostRemote, ComputerUseInUse } from './host-remote.ts'
import type { ComputerUseViewCard } from './host-types.ts'
import { type TrayGroup, trayGroups } from './tray-groups.ts'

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

/** 「停止使用」的项 id：带上会话 id，点的是过时的项（那个对话已不在用电脑）时能认出来。 */
const STOP_PREFIX = 'stop:'

/** 一个对话的卡片订阅：图标要从这个对话画中画卡片里取。 */
interface ViewsFollow {
  stream: ReconnectingStream<ComputerUseViewCard[]>
  cards: readonly ComputerUseViewCard[]
}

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
  /** 宿主此刻在用电脑的对话；还没推来时当作没有。 */
  let inUse: readonly ComputerUseInUse[] = []
  /** 在用电脑的各个对话的卡片订阅，键是会话 id；对话不在用了就停掉。 */
  const views = new Map<string, ViewsFollow>()
  /** `stop` 还在途的对话：在途时重复点只发一次，结束（不论成败）后再点会再发。 */
  const stopping = new Set<string>()
  /**
   * 已经停成功、宿主还没推来释放的对话。宿主按轮询（约 500 毫秒一次）推送占用的变化，停止成功后要等下一次轮询才推来
   * 不含它的列表；这段时间按已停掉显示，不让它的「停止使用」又冒出来。宿主推来的列表里没有它了就清掉。
   */
  const stopped = new Set<string>()
  let snapshot = compute()

  /**
   * 「停止使用 <应用们>」：应用名按界面语言列举，多出来的只报个数。
   * 全列出时用带「和 / and」的长式（「计算器、词典和文本编辑」）；后面还要接「等 N 个应用 / and N more」时用不带连词的
   * 窄式（「计算器、词典、文本编辑等 5 个应用」），否则会读成「A、B和C等 5 个」。
   */
  function stopLabel(group: TrayGroup): string {
    const { t, n, locale } = deps.messages
    const names = group.apps.map(app => app.appName)
    if (group.more === 0) {
      const apps = new Intl.ListFormat(locale(), { type: 'conjunction', style: 'long' }).format(names)
      return t('tray.stop', { apps })
    }
    const apps = new Intl.ListFormat(locale(), { type: 'conjunction', style: 'narrow' }).format(names)
    return t('tray.stopMore', { apps, more: n(group.more), total: n(group.apps.length + group.more) })
  }

  /** 行左侧的图标：按组的顺序取各对话卡片里同一应用的图标，同一应用只取一次。别的对话的卡片不给这个对话的应用配图标。 */
  function icons(groups: readonly TrayGroup[]): string[] {
    const seen = new Set<string>()
    const found: string[] = []
    for (const group of groups) {
      const cards = views.get(group.sessionId)?.cards ?? []
      for (const app of group.apps) {
        if (seen.has(app.bundleId)) continue
        const icon = cards.find(card => card.bundleId === app.bundleId && card.icon)?.icon
        if (!icon) continue
        seen.add(app.bundleId)
        found.push(icon)
      }
    }
    return found
  }

  function compute(): FeatureTraySection {
    const { t } = deps.messages
    const base = { label: t('tray.title'), emptyLabel: t('tray.empty') }
    // 点了「停止使用」就立刻按这个对话已停掉显示（不等宿主推释放）；停止失败时 stopping 清掉，回到正在操控的样子
    const shown = inUse.filter(entry => !stopping.has(entry.sessionId) && !stopped.has(entry.sessionId))
    const groups = trayGroups(shown)
    if (groups.length === 0) return { ...base, icons: [], items: [] }
    const items: FeatureTrayItem[] = groups.flatMap((group): FeatureTrayItem[] => [
      { kind: 'action', id: `${STOP_PREFIX}${group.sessionId}`, label: stopLabel(group), enabled: true },
      { kind: 'session', sessionId: group.sessionId },
    ])
    return {
      ...base,
      icons: icons(groups),
      // 有对话在用电脑：应用据此在菜单栏图标旁画进行中的圆点
      active: true,
      items,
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

  function closeViews(sessionId: string) {
    const current = views.get(sessionId)
    if (!current) return
    views.delete(sessionId)
    void current.stream.dispose().catch((error: unknown) => deps.warn('computer-use: closing the tray card stream failed', error))
  }

  function openViews(sessionId: string) {
    const stream = deps.streams.$stream<ComputerUseViewCard[]>({
      name: 'computer-use tray cards',
      open: signal => deps.remote.views({ sessionId }, signal),
      ended: () => new Error('computer-use tray card stream ended'),
    })
    const current: ViewsFollow = { stream, cards: [] }
    views.set(sessionId, current)
    follow(
      stream,
      cards => {
        // 迟到的推送（这个对话已不在用电脑、或已撤销）不写进接手方
        if (disposed || views.get(sessionId) !== current) return
        current.cards = cards
        refresh()
      },
      error => {
        if (disposed || views.get(sessionId) !== current) return
        // 卡片取不到只影响图标：记警告，清掉这个对话的图标，子菜单照常
        deps.warn('computer-use: following the tray cards failed', error)
        current.cards = []
        refresh()
      },
    )
  }

  /** 卡片订阅跟着在用电脑的对话走：新来的开一路，不在用了的停掉。 */
  function followViews() {
    const sessions = new Set(inUse.map(entry => entry.sessionId))
    for (const sessionId of [...views.keys()]) {
      if (!sessions.has(sessionId)) closeViews(sessionId)
    }
    for (const sessionId of sessions) {
      if (!views.has(sessionId)) openViews(sessionId)
    }
  }

  function setInUse(next: readonly ComputerUseInUse[]) {
    inUse = next
    // 宿主推来的列表里没有它了（已释放）：之前「已停掉、等宿主推释放」的记录作废
    for (const sessionId of [...stopped]) {
      if (!next.some(entry => entry.sessionId === sessionId)) stopped.delete(sessionId)
    }
    followViews()
    refresh()
  }

  const inUseStream = deps.streams.$stream<ComputerUseInUse[]>({
    name: 'computer-use busy',
    open: signal => deps.remote.busy(signal),
    ended: () => new Error('computer-use busy stream ended'),
  })
  follow(
    inUseStream,
    value => {
      if (!disposed) setInUse(value)
    },
    error => {
      if (disposed) return
      // 占用流不会再重开（断开以外的失败）：不留点了也停不掉的「停止使用」，回到空状态
      deps.warn('computer-use: following the busy state failed', error)
      setInUse([])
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
      const inUseNow = () => inUse.some(entry => entry.sessionId === sessionId)
      // 过时的项（这个对话已不在用电脑）什么也不做；在途时重复点不重发
      if (!inUseNow() || stopping.has(sessionId)) return
      stopping.add(sessionId)
      refresh()
      void deps.remote
        .stop({ sessionId })
        .then(result => {
          if (!result.ok) deps.warn('computer-use: stopping computer use from the tray failed', result.error)
          // 只在这个对话仍在列表里时记：释放可能已经先推来了，那时再记，这个对话下一轮用电脑时会被当成已停掉而不显示
          else if (inUseNow()) stopped.add(sessionId)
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
      for (const sessionId of [...views.keys()]) closeViews(sessionId)
      void inUseStream.dispose().catch((error: unknown) => deps.warn('computer-use: closing the busy stream failed', error))
    },
  }
}
