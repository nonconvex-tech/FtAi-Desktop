import { AGENT_CURSOR_STYLE, AGENT_GLOW_STYLE } from '@shared/browser/agent/agent-overlay-style'
import { isAgentInteractionEcho } from '@/lib/browser/agent/browser-user-priority'
import { selectBrowserFaviconUrl, type VisitTransition } from '@shared/browser/browser-navigation'
import { createStore } from 'zustand/vanilla'
import type { WebviewTag, DidNavigateEvent, DidNavigateInPageEvent, DidFailLoadEvent, PageTitleUpdatedEvent } from 'electron'
import { chatTurnId, turnOfTurnId } from '@/services/chat.service'
import type { BrowserToolContext, ChromeToolContext, BrowserToolService } from '@/services/browser-tool.service'
import type { browserGuestService } from '@/services/browser-guest.service'
import type { browserAgentService } from '@/services/browser-agent.service'
import type { BrowserExternalService } from '@/services/browser-external.service'
import type { BrowserCallFrame, BrowserToolBridge } from '@/services/browser-tool-bridge.service'
import { BROWSER_BLANK_URL, buildBrowserGuestWebPreferences, isAllowedBrowserUrl, isAllowedBrowserTabUrl } from '@shared/browser/browser-navigation'
import { parseBrowserGuestEvent } from '@shared/browser/browser-guest-events'
import { parseBrowserDownloadEvent } from '@shared/browser/browser-download'
import type { TabShortcut } from '@shared/tab-shortcuts'
import { browserContextMenuLabels, browserDialogLabels } from '@/lib/browser/browser-labels'
import { resolveBrowserDownloadNavigation, type CommittedBrowserPage } from '@/lib/browser/browser-download-navigation'
import { browserEntryPlacement, intersectsViewport, VISIBLE_SIZE_SETTLE_MS, type BrowserEntryPlacement } from '@/lib/browser/browser-entry-placement'
import { removeGuestContainer } from '@/lib/browser/browser-guest-lifecycle'
import { resolveBrowserSurfaceMask, type CornerRadii } from '@/lib/browser/browser-surface-clip'
import { siteOriginOf } from '@shared/browser/browser-site-origin'
import { isFeatureKey } from '@/lib/feature-ids'
import { createLifetime } from '@/lib/lifetime'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import { createBrowserCreateQueue, BROWSER_CREATE_CONCURRENCY, BROWSER_CREATE_TIMEOUT_MS } from '@/lib/browser/browser-create-queue'
import type { BrowserToolExecutor } from './browser-tools'
import type { AgentViewCard, AgentViewSource } from '@/lib/agent-view/agent-view-source'
import { createChromePreviewQueue } from '@/lib/agent-view/chrome-preview-queue'
import { planTurnEnd, type BrowserTabKeep, type BrowserTabKeepPurpose } from '@/lib/browser/agent/browser-tab-lease'
import { isRecord, type ExternalGroupTab, type ExternalPreviewFrame } from '@shared/browser/external/protocol'

export interface BrowserServices {
  execution: BrowserToolService
  guest: Pick<typeof browserGuestService, 'getGuestConfig' | 'setContextMenuLabels' | 'setDialogLabels' | 'onGuestEvent' | 'clearNavigationHistory'> & Partial<Pick<typeof browserGuestService, 'saveNavigationHistory' | 'hasNavigationHistory' | 'recordVisit' | 'annotateVisit' | 'openStream' | 'onDownloadEvent' | 'markUserActivated'>>
  agent: typeof browserAgentService
  /** `preview`、`focusChrome` 给画中画的 Chrome 卡片用；没有时 Chrome 标签不出卡片、点卡片不调起 Chrome。 */
  chrome: Pick<BrowserExternalService, 'status' | 'groupList' | 'openTab' | 'readTab' | 'closeTab' | 'act' | 'turnEnd' | 'onControlCancelled'> & Partial<Pick<BrowserExternalService, 'resumeControl' | 'setEnabled' | 'preview' | 'focusChrome'>>
  permission: BrowserToolBridge['requestPermission']
  /** Chrome 扩展此刻开不开放（能力键的远程可用性）：应用组装时换成读可用性的 getter，每次工具调用读当前值。 */
  readonly chromeEnabled: boolean
}
export interface BrowserTab {
  id: string
  sessionId: string
  url: string
  title: string
  openedBy: 'agent' | 'user'
  turnId?: string
  /** agent 给这个标签打的「留下」标记（交付或交接，带打标记的那一轮）；没有标记时不带。 */
  keep?: BrowserTabKeep
  /**
   * 这个 agent 标签显示给用户过：模型要求显示过（含等用户切回再显示），或在右栏里显示过（用户展开右栏、在标签条切到它、
   * 点画中画卡片都算）。显示过的标签轮末不再关（见 planTurnEnd），只增不减，随快照保存。用户的标签轮末本来就不关，不记。
   */
  displayed?: true
  webContentsId?: number
  generation: number
  timedOut: boolean
  failure?: { code: number | 'renderer' | 'setup'; description: string; url?: string }
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  faviconUrl?: string | null
  find?: { query: string; matches: number; ordinal: number; requestId: number }
  lastAgentActionAtMs?: number
  userNavigationPending?: boolean
  /** 页面弹窗只沿用来源的会话、面板和所有权；该临时关联不写入偏好。 */
  openerId?: string
  userSiteOrigin?: string
  /** 启动恢复的标签排队创建；只在内存标记，不能写回快照。 */
  fromSnapshot?: boolean
  /** 网页进程意外退出后正在等待自动重建；面板据此显示恢复中，只在内存。 */
  recovering?: boolean
  /** 主进程为整页截图把 webview 撑到的尺寸；撑大期间面板收起工具栏与进度条，只在内存。 */
  captureSurface?: { width: number; height: number }
  /**
   * 唯一网页标签在活跃下载期间暂缓关闭，待该 downloadId 进入终态后再自动关掉；
   * 只在内存，持久化快照（panel-kinds.ts）会跳过带此标记的未提交下载占位标签。
   */
  pendingDownloadId?: string
}
interface GuestGeometry {
  left: string
  top: string
  width: string
  height: string
  opacity: string
  borderRadius: string
  clipPath: string
  transform: string
  pointerEvents: string
  hidden: boolean
  agentControlled: boolean
}
interface Guest {
  tabId: string
  generation: number
  container: HTMLElement
  frame: WebviewTag
  cursor: HTMLElement
  nextVisit: VisitTransition | null
  /** 最近一次真实提交（或空白新标签页）的信息；用于下载导航未提交时区分“关空标签”与“还原地址栏”。 */
  committed: CommittedBrowserPage | null
  /** 用户已主动经地址栏/工具栏触发过操作；若 dom-ready 晚于操作才拿到 webContentsId，届时补通知主进程解除恢复拦截。 */
  userActivated?: boolean
  saveTimer?: ReturnType<typeof setTimeout>
  idleTimer?: ReturnType<typeof setTimeout>
  navigationFailed: boolean
  pendingUrl?: string
  lastGeometry?: GuestGeometry
  flushNavigation(): void
  cleanup(): void
}

/**
 * 画中画拿到画面后等第一帧的时限：5 秒。依据：实测正常的轮次从拿到画面到第一帧是 0.1～3.9 秒。
 * 到点还没有第一帧就按失败处理（见 viewAttemptFailed），不让卡片一直空白。
 */
const AGENT_VIEW_FIRST_FRAME_TIMEOUT_MS = 5_000
/** HTMLMediaElement.HAVE_CURRENT_DATA：至少有了当前这一帧，用来判断第一帧到没到。 */
const HAVE_CURRENT_DATA = 2

/** 画中画的一路取流。 */
interface ViewMount {
  tabId: string
  container: HTMLElement
  /** 交给画中画这一路此刻的画面：出了第一帧交 video，这一路释放（失败、换句柄）时交 null。 */
  onPicture: (picture: HTMLVideoElement | null) => void
  stopped: boolean
  /** 正在进行的这次尝试（取流、播放、等第一帧），或已拿到的流，对应的 Guest 句柄；换了 Guest 就作废。 */
  webContentsId?: number
  /** 这次尝试的标记：释放这一路或开始下一次时换掉。迟到的取流结果、播放结果、计时与轨道事件认不出自己就丢弃。 */
  attempt?: object
  stream?: MediaStream
  video?: HTMLVideoElement
  /** 等第一帧的计时；第一帧到了、这一路释放时清掉。 */
  firstFrameTimer?: ReturnType<typeof setTimeout>
  /** 这一次取到的画面出了第一帧（已交给画中画）。释放这一路时清掉。 */
  painted?: boolean
  /** 按这个句柄这一轮的两次都失败了：同一个句柄、同一次页面加载内不再取，页面再加载完或换了 Guest 才重新取。 */
  failedFor?: number
  /** 放弃时这个标签已完成的页面加载次数，见 viewLoads。 */
  failedLoad?: number
  /**
   * 立刻重取的额度用在了哪一轮，记那一轮的页面加载次数。每轮一次：与此刻的加载次数不同，就是新的一轮，额度还在。
   * 收起再展开、切走再切回会重新 mount，是新的一路，从没有用过额度开始。
   */
  retriedLoad?: number
}

/**
 * 画中画的内置浏览器画面源：每个被 agent 在本轮操作过的标签一张卡片。
 * 另给画中画判断「被压掉」：某个对话有标签正显示在窗口里时（落点 visible 且与视口有交集），压掉这个对话的全部标签卡片。
 */
export interface BrowserAgentViewSource extends AgentViewSource {
  /** 此刻正显示在窗口里的标签 id（与 `isTabShownInWindow` 同一判据），卡片 id 就是标签 id。 */
  shownTabs(): ReadonlySet<string>
  /**
   * 画中画该压掉的卡片 id：有标签正显示在窗口里的对话，它的全部标签。
   * 右栏顶部的标签条已经列着这个对话的所有标签，画中画再显示别的被控标签是重复的；其他画面源（电脑操控）不受影响。
   */
  suppressedTabs(): ReadonlySet<string>
  /** `shownTabs` 或 `suppressedTabs` 可能变化时通知（落点同步之后），返回取消订阅。 */
  onShownChange(listener: () => void): () => void
}

/**
 * 画中画 Chrome 这一路的一条记录：本轮经调试器做过会改页面的动作的一个 Chrome 标签（键是 Chrome 标签编号）。
 * 只在内存里，不进快照。画面不是连续的：每做完一个会改页面的动作，给这个标签立刻补截一张，过 CHROME_PREVIEW_SETTLE_MS
 * 再补一张（接住 load 之后才渲染完的页面），之后到下一个动作前不再补（见 createChromePreviewQueue）。
 */
export interface ChromeViewRecord {
  sessionId: string
  /** 最近一次动作所在的那一轮。 */
  turnId: string
  /** 卡片的标签名：网址的域名，取不到时用标题，再取不到用网址（见 chromeViewLabel）。 */
  label: string
  /** 最近一次会改页面的动作的时刻（毫秒）。 */
  activeAt: number
  /** 最近一帧补截；还没有时为 null，这时不出卡片（拿到第一帧才出，免得空卡片顶出顶栏的「操控中」）。 */
  frame: ExternalPreviewFrame | null
  /** 会话被接替后为 true：卡片跟到新会话、显示完成（照内置浏览器）。 */
  done: boolean
  /** 这条记录的编号，新建记录时换一个：补截开始时记下，结果回来时对不上就丢掉（轮末、关页、取消、重连之后迟到的结果）。 */
  serial: number
}
/** 画中画 Chrome 这一路的全部记录，Chrome 标签编号 → 记录。下面的纯函数每次交回新表，没变时交回原表。 */
export type ChromeViewState = ReadonlyMap<string, ChromeViewRecord>

/** Chrome 卡片的标签名：网址的域名；取不到时用标题，再取不到用网址。 */
export function chromeViewLabel(url: string, title: string): string {
  try { const hostname = new URL(url).hostname; if (hostname) return hostname } catch {}
  return title || url
}
/**
 * 会改页面的动作成功了：同一会话同一轮里已有的记录只更新活动时间与标签名，保留上一帧（卡片接着显示旧帧，等新的补截）；
 * 新的一轮、换了会话、接替后完成的或还没有记录的，建一条没有帧的新记录，拿到第一帧才出卡片。
 */
export function chromeViewActed(state: ChromeViewState, input: { tabId: string; sessionId: string; turnId: string; label: string; now: number; serial: number }): ChromeViewState {
  const { tabId, sessionId, turnId, label, now, serial } = input
  const previous = state.get(tabId)
  const next = new Map(state)
  if (previous && previous.sessionId === sessionId && previous.turnId === turnId && !previous.done) {
    next.set(tabId, { ...previous, label: label || previous.label, activeAt: now })
  } else {
    next.set(tabId, { sessionId, turnId, label, activeAt: now, frame: null, done: false, serial })
  }
  return next
}
/** 补截回来了：记录还是发出补截时的那一条（编号对得上）才换上这一帧，否则丢掉。 */
export function chromeViewFramed(state: ChromeViewState, tabId: string, serial: number, frame: ExternalPreviewFrame): ChromeViewState {
  const record = state.get(tabId)
  if (!record || record.serial !== serial) return state
  return new Map(state).set(tabId, { ...record, frame })
}
/** 去掉 `drop` 选中的记录（标签不在、轮末、用户取消、重连），卡片随之消失。 */
export function chromeViewWithout(state: ChromeViewState, drop: (record: ChromeViewRecord, tabId: string) => boolean): ChromeViewState {
  let next: Map<string, ChromeViewRecord> | undefined
  for (const [tabId, record] of state) if (drop(record, tabId)) (next ??= new Map(state)).delete(tabId)
  return next ?? state
}
/**
 * 这个会话的这一轮结束时要去掉的记录：这一轮以及更早的轮次（更早的本该在它们的轮末去掉，这里一并兜住）。
 * 轮次序号认不出（不是 chatTurnId 的格式）时只认同一轮。不去掉别的会话的。
 */
export function chromeViewEndedBy(record: ChromeViewRecord, sessionId: string, turnId: string): boolean {
  if (record.sessionId !== sessionId) return false
  const ended = turnOfTurnId(turnId), turn = turnOfTurnId(record.turnId)
  return ended !== undefined && turn !== undefined ? turn <= ended : record.turnId === turnId
}
/** 会话被接替：旧会话的记录跟到新会话，显示完成（照内置浏览器：接替后卡片算完成，退场计时归画中画核心）。 */
export function chromeViewMoved(state: ChromeViewState, oldId: string, newId: string): ChromeViewState {
  let next: Map<string, ChromeViewRecord> | undefined
  for (const [tabId, record] of state) if (record.sessionId === oldId) (next ??= new Map(state)).set(tabId, { ...record, sessionId: newId, done: true })
  return next ?? state
}

/**
 * 会改页面的动作：成功后给这个标签补截（立刻一张、稍后再一张，见 createChromePreviewQueue）。除点击、悬停、拖动、输入、按键、滚动、跳转、后退前进、刷新外，
 * 选下拉、上传文件、处理网页对话框也会改页面；取结构、等待、模型自己的截图、查历史记录不算，关页另行处理。
 */
const CHROME_PAGE_ACTIONS = new Set(['click', 'hover', 'drag', 'fill', 'type', 'press', 'scroll', 'navigate', 'back', 'forward', 'reload', 'select', 'upload', 'dialog'])
/** 导航类动作的结果带到达页面的地址与标题，卡片标签名据此更新。 */
const CHROME_NAVIGATIONS = new Set(['navigate', 'back', 'forward', 'reload'])
/** 预览报这两个码说明标签已经不在（被关、移出分组），这张卡片消失。 */
const CHROME_TAB_GONE = new Set(['tab_not_found', 'tab_not_in_group'])

/** 画中画 Chrome 这一路的一个画面：一路 mount 对应一块画布，帧来了重画同一块。 */
interface ChromeViewMount {
  tabId: string
  canvas: HTMLCanvasElement
  onPicture: (picture: HTMLCanvasElement | null) => void
  stopped: boolean
  /** 已经把画布交给画中画（画好了第一帧）。 */
  painted: boolean
  /** 画布上此刻画的是哪一帧；同一帧不重画。 */
  drawn?: ExternalPreviewFrame
  /** 正在解码的那一次的标记：又来了新帧或这一路停了就换掉，旧的解码结果认不出自己就丢弃。 */
  drawing?: object
}

/** 标签、Guest 与执行上下文归应用；面板只提供几何，隐藏/切会话不得 reparent webview。 */
export function createBrowser(services: BrowserServices, host: {
  available(id: string): boolean
  retained(id: string): boolean
  currentSession(): string | null
  title(id: string): string
  t(key: string): string
  /** 无人值守的一轮（本轮由定时任务发起）：这一轮操作的标签不出画中画卡片。不给时都按有人看着。 */
  unattended?(sessionId: string, turnId: string): boolean
  /** 用户此刻停在这个对话（主列显示着它）：agent 要求显示时马上展开，否则等切回再展开。不给时都按停在这里。 */
  isCurrent?(sessionId: string): boolean
}) {
  const lifetime = createLifetime(error => logger.error('[react:browser-runtime] cleanup failed', error))
  const store = createStore<{ ready: boolean; tabs: ReadonlyMap<string, BrowserTab>; active: ReadonlyMap<string, string>; panels: ReadonlySet<string> }>(() => ({ ready: false, tabs: new Map(), active: new Map(), panels: new Set() }))
  const guests = new Map<string, Guest>(), armed = new Map<string, Set<object>>()
  const createQueue = createBrowserCreateQueue({ limit: BROWSER_CREATE_CONCURRENCY, timeoutMs: BROWSER_CREATE_TIMEOUT_MS })
  const pendingCreates = new Map<string, object>()
  const recovery = new Map<string, { attempts: number; since: number; timer?: ReturnType<typeof setTimeout> }>()
  const ended = new Map<string, number>(), usedChrome = new Map<string, string>(), cancelled = new Set<string>()
  const executions = new Map<string, number>()
  const waiters = new Set<() => void>()
  let layer: HTMLElement | null = null, anchor: HTMLElement | null = null, shown = false, partition: string | undefined
  const hosts = new Map<string, HTMLElement>()
  let layoutManaged = false, interactionBlocked = false
  let attached: (() => void) | undefined, connected = false
  let shortcut: ((action: TabShortcut | 'reload', tabId: string) => void) | undefined
  const ui = new Map<string, (action: string) => void>()
  const modalTabs = new Set<string>()
  /** 暂缓关闭的唯一下载标签若在下载弹窗打开期间进入终态，先记下，等弹窗关闭时再收尾关闭。 */
  const deferredDownloadFinished = new Set<string>()
  /**
   * 画中画：被 agent 在有人看着的一轮里操作过的标签。只在内存里，不进标签快照。
   * `turnId` 是最近一次被操作的那一轮。这一轮结束或宿主重连时记录直接删掉，卡片随之退场（见 finishTurn）；
   * 只有会话接替（标签的 turnId 被清掉、记录还在）时卡片算 done。
   */
  const viewTabs = new Map<string, { turnId: string; activeAt: number; cursor: { x: number; y: number } | null; pulse: number }>()
  /** 画中画正在为这个标签取流的各路（每次 mount 一路）；有一路就让 webview 按截图的 armed 办法留在视口内。 */
  const viewMounts = new Map<string, Set<ViewMount>>()
  /** 画中画 Chrome 这一路的记录（见 ChromeViewRecord），每次变化整份换掉，经 setChromeView 推给订阅者。 */
  let chromeView: ChromeViewState = new Map()
  let chromeSerial = 0
  /**
   * 各对话最近一次列分组时 Chrome 标签的网址与标题，卡片标签名用（动作结果不带网址，导航类除外）。
   * 每次列分组整份换掉这个对话的；Chrome 工具每次操作标签前都会先列分组，所以动作时总有当下的。
   */
  const chromeTabInfo = new Map<string, Map<string, { url: string; title: string }>>()
  const chromeWatchers = new Map<string, Set<(cards: readonly AgentViewCard[]) => void>>()
  const chromeSignatures = new Map<string, string>()
  const chromeMounts = new Map<string, Set<ChromeViewMount>>()
  /**
   * 补截排队：同一标签上补截与模型动作不并发，稍后补帧的计时也在这里（见 createChromePreviewQueue）。
   * 卡片被去掉时由 setChromeView 作废这个标签排着的与计时中的补截。
   */
  const previewQueue = createChromePreviewQueue(job => captureChrome(job))
  /**
   * 每个标签上次在侧栏里显示时的尺寸（CSS 像素，取整）。不在侧栏显示时网页按它排版，没有才按 1280×720（照 Codex 的
   * `lastVisibleBounds`），这样点画中画展开、收起侧栏不会每次都重排。只在这个标签真的显示在侧栏里、且不在整页截图撑大时更新；
   * 按标签 id 记，Guest 重建后照样沿用；只在内存，重启应用后从 1280×720 重新开始（与 Codex 相同）。
   * 尺寸要在侧栏里保持 `VISIBLE_SIZE_SETTLE_MS` 不变才记（`pendingVisible` 等着）：右栏收放时网页仍按侧栏排版、宽度一帧帧变，
   * 收起动画还没停稳标签就移出窗口了，等着的那次随之作废，记下的仍是收起前的尺寸。
   */
  const lastVisible = new Map<string, { width: number; height: number }>()
  const pendingVisible = new Map<string, { width: number; height: number; timer: ReturnType<typeof setTimeout> }>()
  function dropPendingVisible(id: string) {
    const pending = pendingVisible.get(id)
    if (pending) { clearTimeout(pending.timer); pendingVisible.delete(id) }
  }
  /** 这个标签此刻显示在侧栏里、尺寸是 `size`：和记下的一样就不动；变了就等它停稳再记。 */
  function noteVisibleSize(id: string, size: { width: number; height: number }) {
    const last = lastVisible.get(id), pending = pendingVisible.get(id)
    if (last && last.width === size.width && last.height === size.height) { dropPendingVisible(id); return }
    if (pending && pending.width === size.width && pending.height === size.height) return
    dropPendingVisible(id)
    const timer = setTimeout(() => {
      pendingVisible.delete(id)
      const tab = store.getState().tabs.get(id)
      if (!tab || lifetime.disposed || tab.captureSurface) return
      // 到点时再核对一次：还显示在侧栏里、尺寸还是这个，才算停稳。
      const place = placement(tab)
      if (place.mode === 'visible' && Math.round(place.rect.width) === size.width && Math.round(place.rect.height) === size.height) lastVisible.set(id, size)
    }, VISIBLE_SIZE_SETTLE_MS)
    pendingVisible.set(id, { ...size, timer })
  }
  /**
   * 每个标签完成过几次页面加载（did-finish-load）。画中画取流按它分轮：每次加载完成开始新的一轮，有一次立刻重取的额度，
   * 这一轮两次都失败就等下一次加载完成再取（见 viewAttemptFailed）。实测在空白页跳到目标站点的那一刻取流，
   * 会因为网页换进程失败（AbortError「Failed due to shutdown」），之后同一个句柄不会再变，只能靠加载完成再取。
   */
  const viewLoads = new Map<string, number>()
  const viewWatchers = new Map<string, Set<(cards: readonly AgentViewCard[]) => void>>()
  /** 每个会话上次推出去的卡片内容，没变就不推。 */
  const viewSignatures = new Map<string, string>()
  const shownListeners = new Set<() => void>()
  let shownSignature = ''
  /** 用户点画中画、要转到被控标签时通知右栏（见 revealTab）。 */
  const revealListeners = new Set<(tabId: string) => void>()
  /** agent 要求收起某个标签时通知右栏：右栏正显示它就收起（见 presentTab）。 */
  const hideListeners = new Set<(tabId: string) => void>()
  /**
   * agent 要求显示、但用户停在别的对话：按对话记下要显示的标签，用户切回这个对话时展开一次（见 showPending）。
   * 只在内存，同一个对话以最后一次为准；等待期间要求收起这个标签、或标签关掉，就取消。
   */
  const pendingShows = new Map<string, string>()
  /**
   * 开出来就要显示给用户、还没显示的 agent 标签（`browser_open` 带 `visible: true`，页面打开成功后才展开右栏）。
   * 这段时间画中画不给它们卡片；显示、收起、没打开成功（`cancelAwaitShow`、开标签返回空、要显示时调用已作废）、
   * 标签关掉或宿主重连时移出。只在内存。
   */
  const awaitingShow = new Set<string>()
  /** 排着的那一帧刷新（见 scheduleRefresh）。 */
  let refreshFrame: number | undefined
  /** 排着的那一帧几何同步（见 scheduleSyncGeometry）。 */
  let syncFrame: number | undefined
  /** 宿主窗口进入卸载流程后不再响应该窗口下 Guest 的 `destroyed` 自动重建。 */
  let unloading = false
  if (typeof window !== 'undefined') {
    const onPageHide = () => { unloading = true }
    const onPageShow = () => { unloading = false }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    lifetime.add(() => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
    })
  }
  const wake = () => { for (const resolve of [...waiters]) resolve() }
  function cancelSyncGeometry() {
    if (syncFrame === undefined) return
    cancelAnimationFrame(syncFrame); syncFrame = undefined
  }
  /** 高频布局触发（window.resize / ResizeObserver）统一经 rAF 合帧，单帧内只跑一次两阶段同步。 */
  function scheduleSyncGeometry() {
    if (syncFrame !== undefined || lifetime.disposed) return
    syncFrame = requestAnimationFrame(() => { syncFrame = undefined; if (!lifetime.disposed) syncGeometry() })
  }
  function patch(id: string, changes: Partial<BrowserTab>) {
    const tab = store.getState().tabs.get(id)
    if (!tab || lifetime.disposed) return
    store.setState({ tabs: new Map(store.getState().tabs).set(id, { ...tab, ...changes }) })
    wake()
    if ('url' in changes || 'failure' in changes || 'turnId' in changes || 'captureSurface' in changes) {
      syncGeometry()
    } else if (viewWatchers.size > 0 || viewMounts.has(id)) {
      refreshView()
    }
  }
  const owned = (sessionId: string, id: string) => { const tab = store.getState().tabs.get(id); return tab?.sessionId === sessionId ? tab : undefined }
  /**
   * 这个标签此刻正显示给用户。与工具层的 isTabShownInWindow 同一判据：落点为 visible，并且与窗口有交集
   * （进设置页时宿主整块移到窗口外）。画中画的 shownTabs、`browser_tabs` 的 shown、弹出新页跟不跟过去都用它。
   */
  function isShown(tab: BrowserTab, placeOf: (tab: BrowserTab) => BrowserEntryPlacement = placement) {
    const place = placeOf(tab)
    return place.mode === 'visible' && intersectsViewport(place.rect, { width: window.innerWidth, height: window.innerHeight })
  }
  function readPlacement(
    tab: BrowserTab,
    viewport: { width: number; height: number },
    state: ReturnType<typeof store.getState>,
    currentSessionId: string | null,
  ): { place: BrowserEntryPlacement; target: HTMLElement | null } {
    // 截图的 armed 与画中画取流各记各的：截图用 token 计数、Guest 重建时清掉；取流按 mount 计数，重建后要接着留在视口内重新取流。
    // 两边只要有一边在用就按 armed 放，谁先结束都不撤对方的落点。
    const armedNow = (armed.get(tab.id)?.size ?? 0) > 0 || (viewMounts.get(tab.id)?.size ?? 0) > 0
    const hiddenSize = lastVisible.get(tab.id) ?? null
    if (tab.captureSurface) {
      return {
        place: browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: armedNow, viewport, captureSurface: tab.captureSurface, hiddenSize }),
        target: null,
      }
    }
    if (layoutManaged) {
      const target = hosts.get(tab.id) ?? null
      if (!target || !target.isConnected || target.closest('[hidden],[inert]')) {
        return {
          place: browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: armedNow, viewport, hiddenSize }),
          target: null,
        }
      }
      const bounds = target.getBoundingClientRect()
      const rect = bounds.width > 0 && bounds.height > 0 ? { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height } : null
      return {
        place: browserEntryPlacement({ visible: true, hostRect: rect, armedForCapture: armedNow, viewport, hiddenSize }),
        target,
      }
    }
    const visible = shown && tab.sessionId === currentSessionId && state.panels.has(tab.sessionId) && state.active.get(tab.sessionId) === tab.id
    if (!visible) {
      return {
        place: browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: armedNow, viewport, hiddenSize }),
        target: null,
      }
    }
    const target = anchor
    if (!target || !target.isConnected || target.closest('[hidden],[inert]')) {
      return {
        place: browserEntryPlacement({ visible: false, hostRect: null, armedForCapture: armedNow, viewport, hiddenSize }),
        target: null,
      }
    }
    const bounds = target.getBoundingClientRect()
    const rect = bounds.width > 0 && bounds.height > 0 ? { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height } : null
    return {
      place: browserEntryPlacement({ visible: true, hostRect: rect, armedForCapture: armedNow, viewport, hiddenSize }),
      target,
    }
  }
  function placement(tab: BrowserTab): BrowserEntryPlacement {
    const state = store.getState()
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    return readPlacement(tab, viewport, state, layoutManaged ? null : host.currentSession()).place
  }
  function syncGeometry() {
    cancelSyncGeometry()
    // 刚算出的落点交给 refreshView 复用：写完样式后不再把全部落点重读一遍，免得每帧多一轮强制布局。
    const placed = new Map<string, BrowserEntryPlacement>()
    if (guests.size === 0) { refreshView(placed); return }
    const state = store.getState()
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const currentSessionId = layoutManaged ? null : host.currentSession()

    // 读阶段：跳过 parked / 不可见宿主，集中读取全部 visible 宿主的 rect 与单次 .app-shell-page-surface 几何/圆角。
    const plan: { id: string; tab: BrowserTab; guest: Guest; place: BrowserEntryPlacement; borderRadius: string; clipPath: string }[] = []
    const seen: string[] = []
    let pageSurface: HTMLElement | null | undefined
    let pageRect: DOMRect | undefined
    let pageRadii: CornerRadii | undefined
    for (const [id, guest] of guests) {
      const tab = state.tabs.get(id)
      if (!tab) continue
      const { place, target } = readPlacement(tab, viewport, state, currentSessionId)
      placed.set(id, place)
      // 正显示给用户的 agent 标签记为显示过，判据同 isShown，不论是谁让它显示的（用户展开右栏、切标签、点画中画，或模型要求）
      if (tab.openedBy === 'agent' && !tab.displayed && isShown(tab, () => place)) seen.push(id)
      // 记下这个标签在侧栏里显示时的尺寸，停稳了才算（整页截图撑大期间不记，那是临时撑大的尺寸）；不在侧栏里就作废等着的那次。
      if (place.mode === 'visible' && !tab.captureSurface) noteVisibleSize(id, { width: Math.round(place.rect.width), height: Math.round(place.rect.height) })
      else dropPendingVisible(id)
      let borderRadius = ''
      let clipPath = ''
      if (place.mode === 'visible' && target) {
        if (pageSurface === undefined) {
          pageSurface = target.closest<HTMLElement>('.app-shell-page-surface')
          if (pageSurface) {
            pageRect = pageSurface.getBoundingClientRect()
            const computed = getComputedStyle(pageSurface)
            pageRadii = {
              topLeft: computed.borderTopLeftRadius,
              topRight: computed.borderTopRightRadius,
              bottomRight: computed.borderBottomRightRadius,
              bottomLeft: computed.borderBottomLeftRadius,
            }
          }
        }
        if (pageSurface && pageRect && pageRadii) {
          const mask = resolveBrowserSurfaceMask(place.rect, pageRect, pageRadii)
          borderRadius = mask.borderRadius
          clipPath = mask.clipPath
        }
      }
      plan.push({ id, tab, guest, place, borderRadius, clipPath })
    }

    // 写阶段：按脏值比较批量写入样式与属性，无变化跳过写操作，避免读写交替强制回流。
    for (const { id, tab, guest, place, borderRadius, clipPath } of plan) {
      const hidden = place.mode !== 'visible' || !!tab.failure || tab.url === BROWSER_BLANK_URL
      const next: GuestGeometry = {
        left: `${place.rect.left}px`,
        top: `${place.rect.top}px`,
        width: `${place.rect.width}px`,
        height: `${place.rect.height}px`,
        opacity: place.mode === 'armed' || tab.failure || (tab.url === BROWSER_BLANK_URL && place.mode === 'visible') ? '0' : '1',
        borderRadius,
        clipPath,
        transform: (tab.failure || tab.url === BROWSER_BLANK_URL) ? 'translateX(-200vw)' : '',
        pointerEvents: hidden || interactionBlocked || modalTabs.has(id) ? 'none' : 'auto',
        hidden,
        agentControlled: !!tab.turnId,
      }
      const prev = guest.lastGeometry
      const containerStyle = guest.container.style
      if (!prev) containerStyle.position = 'fixed'
      if (prev?.left !== next.left) containerStyle.left = next.left
      if (prev?.top !== next.top) containerStyle.top = next.top
      if (prev?.width !== next.width) containerStyle.width = next.width
      if (prev?.height !== next.height) containerStyle.height = next.height
      if (prev?.opacity !== next.opacity) containerStyle.opacity = next.opacity
      if (prev?.borderRadius !== next.borderRadius) containerStyle.borderRadius = next.borderRadius
      // Guest 是独立合成层：只靠移出视口隐藏，display/visibility 会销毁或漏出页面。
      if (prev?.clipPath !== next.clipPath) containerStyle.clipPath = next.clipPath
      if (prev?.transform !== next.transform) guest.frame.style.transform = next.transform
      if (prev?.pointerEvents !== next.pointerEvents) {
        guest.frame.style.pointerEvents = next.pointerEvents
        containerStyle.pointerEvents = next.pointerEvents
      }
      if (prev?.hidden !== next.hidden) {
        guest.container.inert = next.hidden
        guest.container.setAttribute('aria-hidden', String(next.hidden))
      }
      if (prev?.agentControlled !== next.agentControlled) {
        guest.container.classList.toggle('is-agent-controlled', next.agentControlled)
      }
      // 这一轮结束只撤显示态、保留位置：光标按透明度淡出，下一轮从原位滑到新落点。
      if (!tab.turnId && (prev?.agentControlled !== false || guest.idleTimer !== undefined)) {
        guest.cursor.classList.remove('is-active', 'is-idle')
        clearTimeout(guest.idleTimer)
        guest.idleTimer = undefined
      }
      guest.lastGeometry = next
    }
    if (seen.length) markDisplayed(seen)
    refreshView(placed)
  }
  /** 记下这些 agent 标签显示给用户过（见 BrowserTab.displayed），一次写进 store。 */
  function markDisplayed(ids: readonly string[]) {
    if (lifetime.disposed) return
    const tabs = new Map(store.getState().tabs)
    for (const id of ids) { const tab = tabs.get(id); if (tab && !tab.displayed) tabs.set(id, { ...tab, displayed: true }) }
    store.setState({ tabs })
  }
  /** 页面跳转只有用户页且不在 Agent 控制/回声窗口内才生成授权站点；UI 的明确操作不受回声过滤。 */
  function markUserNavigation(id: string, page = false) {
    const tab = store.getState().tabs.get(id)
    if (!tab || tab.openedBy === 'agent' || page && (tab.turnId || isAgentInteractionEcho({ lastAgentActionAtMs: tab.lastAgentActionAtMs ?? null, nowMs: Date.now() }))) return
    patch(id, { userNavigationPending: true })
  }
  function detachDebugger(tab: BrowserTab) {
    if (tab.webContentsId) void services.agent.detach(tab.id, tab.webContentsId).catch(error => {
      if (!lifetime.disposed) logger.warn('[react:browser-runtime] detach failed', { tabId: tab.id, error })
    })
  }
  function removeGuest(id: string) {
    pendingCreates.delete(id)
    armed.delete(id)
    if (store.getState().tabs.get(id)?.captureSurface) patch(id, { captureSurface: undefined })
    const guest = guests.get(id)
    if (!guest) return
    guest.flushNavigation(); guests.delete(id); guest.cleanup()
    removeGuestContainer(guest.container, error => {
      // Electron 44 在 guest/宿主销毁后摘除 <webview> 时，WebViewElement.disconnectedCallback
      // 同步 IPC 返回 null 触发不可迭代异常，Blink 会直接派发 window error 事件而绕过 try/catch；
      // 仅降级为告警，不能中断后续恢复与清理流程。
      logger.warn('[react:browser-runtime] guest container remove failed', { tabId: id, error })
    })
  }
  function createGuest(tab: BrowserTab, releaseSlot?: () => void, history?: boolean) {
    if (lifetime.disposed || !partition || !layer || guests.has(tab.id)) { releaseSlot?.(); return }
    if (tab.fromSnapshot && !releaseSlot && history === undefined) {
      if (pendingCreates.has(tab.id)) return
      const token = {}; pendingCreates.set(tab.id, token)
      void createQueue.acquire(false).then(release => {
        // 关闭/重建或应用销毁后，旧排队请求只能归还槽位，不能重新创建标签。
        const current = store.getState().tabs.get(tab.id)
        if (lifetime.disposed || pendingCreates.get(tab.id) !== token || current?.generation !== tab.generation) { release(); return }
        pendingCreates.delete(tab.id); createGuest(current, release)
      })
      return
    }
    if (history === undefined && services.guest.hasNavigationHistory) {
      if (pendingCreates.has(tab.id)) { releaseSlot?.(); return }
      const token = {}; pendingCreates.set(tab.id, token)
      void services.guest.hasNavigationHistory(tab.id).catch(() => false).then(found => {
        const current = store.getState().tabs.get(tab.id)
        if (lifetime.disposed || pendingCreates.get(tab.id) !== token || current?.generation !== tab.generation) { releaseSlot?.(); return }
        pendingCreates.delete(tab.id); createGuest(current, releaseSlot, found)
      })
      return
    }
    const container = document.createElement('div'), frame = document.createElement('webview') as WebviewTag, cursor = document.createElement('div')
    container.className = 'react-browser-surface'; container.dataset.browserTabId = tab.id
    frame.setAttribute('partition', partition)
    frame.setAttribute('allowpopups', '')
    frame.setAttribute('webpreferences', buildBrowserGuestWebPreferences(tab.id, { restored: tab.fromSnapshot === true }))
    frame.setAttribute('title', tab.title)
    frame.style.cssText = 'display:flex;width:100%;height:100%;border:0'
    // 光晕、点击扩散与圆点分三层，圆点最后、白描边不被光晕盖住。
    cursor.className = 'react-browser-agent-cursor'; cursor.setAttribute('aria-hidden', 'true')
    for (const part of ['halo', 'burst', 'dot']) { const span = document.createElement('span'); span.className = `react-browser-agent-cursor-${part}`; cursor.append(span) }
    const glow = document.createElement('div'); glow.className = 'react-browser-agent-glow'; glow.setAttribute('aria-hidden', 'true')
    for (const [name, value] of Object.entries({ '--agent-glow-ring': `${AGENT_GLOW_STYLE.ringPx}px`, '--agent-glow-ring-percent': `${AGENT_GLOW_STYLE.ringPercent}%`, '--agent-glow-blur': `${AGENT_GLOW_STYLE.blurPx}px`, '--agent-glow-spread': `${AGENT_GLOW_STYLE.spreadPx}px`, '--agent-glow-percent': `${AGENT_GLOW_STYLE.blurPercent}%`, '--agent-glow-duration': `${AGENT_GLOW_STYLE.breatheMs}ms`, '--agent-glow-min-opacity': `${AGENT_GLOW_STYLE.minOpacity}` })) container.style.setProperty(name, value)
    cursor.style.setProperty('--agent-cursor-halo-percent', `${Math.round(AGENT_CURSOR_STYLE.haloOpacity * 100)}%`)
    cursor.style.setProperty('--agent-cursor-size', `${AGENT_CURSOR_STYLE.dotSizePx}px`)
    cursor.style.setProperty('--agent-cursor-halo', `${AGENT_CURSOR_STYLE.haloSizePx}px`)
    cursor.style.setProperty('--agent-cursor-travel', `${AGENT_CURSOR_STYLE.travelMs}ms`)
    cursor.style.setProperty('--agent-cursor-fade', `${AGENT_CURSOR_STYLE.fadeMs}ms`)
    cursor.style.setProperty('--agent-cursor-idle', `${AGENT_CURSOR_STYLE.idleOpacity}`)
    cursor.style.setProperty('--agent-cursor-burst', `${AGENT_CURSOR_STYLE.clickBurstMs}ms`)
    cursor.style.setProperty('--agent-cursor-border', `${AGENT_CURSOR_STYLE.dotBorderPx}px`)
    cursor.style.setProperty('--agent-cursor-burst-scale', `${AGENT_CURSOR_STYLE.clickBurstScale}`)
    container.append(frame, glow, cursor)
    const cleanups: (() => void)[] = []
    if (releaseSlot) cleanups.push(releaseSlot)
    const guest: Guest = { tabId: tab.id, generation: tab.generation, container, frame, cursor,
      nextVisit: tab.fromSnapshot ? null : 'link',
      committed: tab.url === BROWSER_BLANK_URL ? { url: BROWSER_BLANK_URL, title: '', faviconUrl: null } : null,
      navigationFailed: false,
      flushNavigation() {
        if (!guest.saveTimer) return
        clearTimeout(guest.saveTimer); guest.saveTimer = undefined
        const current = store.getState().tabs.get(tab.id)
        if (current?.webContentsId) void services.guest.saveNavigationHistory?.(tab.id, current.webContentsId).catch(() => {})
      },
      cleanup() { clearTimeout(guest.saveTimer); clearTimeout(guest.idleTimer); for (const cleanup of cleanups) cleanup() }
    }
    const navigationState = () => { try { patch(tab.id, { canGoBack: frame.canGoBack(), canGoForward: frame.canGoForward() }) } catch {} }
    const commit = (url: string, inPage = false) => {
      const current = store.getState().tabs.get(tab.id)
      // agent 标签与用户标签认同一组地址：agent 的导航策略放行 file:（本地产物预览，见 browser-url-policy），
      // 这里不认的话标签地址一直是空白页，webview 按空白页平移出容器，侧栏、标签列表与画中画都拿不到这个页面。
      // 网页自己发起的弹窗在解析 open-url 时、开新标签时（openTab）仍只认 http(s)。
      if (!live() || !current || !isAllowedBrowserTabUrl(url)) return
      const changed = current.url !== url
      guest.committed = {
        url,
        title: !inPage && changed ? '' : current.title,
        faviconUrl: !inPage && changed ? null : (current.faviconUrl ?? null),
      }
      deferredDownloadFinished.delete(tab.id)
      patch(tab.id, { url, ...(current.pendingDownloadId ? { pendingDownloadId: undefined } : {}), ...(current.userNavigationPending ? { userNavigationPending: false, userSiteOrigin: siteOriginOf(url) ?? undefined } : {}), ...(!inPage && changed ? { title: '', faviconUrl: null, find: undefined } : {}) })
      navigationState()
      if (url !== BROWSER_BLANK_URL) {
        clearTimeout(guest.saveTimer); guest.saveTimer = setTimeout(() => guest.flushNavigation(), 500)
        const transition = guest.nextVisit; guest.nextVisit = null
        if (!inPage && transition) void services.guest.recordVisit?.(url, transition).catch(() => {})
      }
    }
    const live = () => !lifetime.disposed && guests.get(tab.id) === guest && store.getState().tabs.get(tab.id)?.generation === guest.generation
    const listen = <T extends Event>(name: string, handler: (event: T) => void) => { const listener = handler as EventListener; frame.addEventListener(name, listener); cleanups.push(() => frame.removeEventListener(name, listener)) }
    // 主进程只允许网络地址或空白页 attach；本地产物先挂空白页，再由用户导航加载。
    // 不放宽主进程或网页自身发起导航的守卫。
    const deferredUrl = tab.url.startsWith('file:') ? tab.url : null
    guest.pendingUrl = deferredUrl && !history ? deferredUrl : undefined
    let ignoreBlankCommit = !!deferredUrl || !!history
    listen('dom-ready', () => {
      if (!live()) return
      try { const id = frame.getWebContentsId(); if (Number.isSafeInteger(id) && id > 0) bindGuest(guest, id) }
      catch (error) { logger.warn('[react:browser-runtime] guest id unavailable', { tabId: tab.id, error }) }
      loadPendingUrl(guest)
    })
    listen('will-navigate', () => { if (!live()) return; guest.nextVisit = 'link'; markUserNavigation(tab.id, true) })
    listen('did-start-loading', () => { if (live()) { guest.navigationFailed = false; patch(tab.id, { loading: true }) } })
    listen<DidNavigateEvent>('did-navigate', event => { if (ignoreBlankCommit && event.url === BROWSER_BLANK_URL) return; ignoreBlankCommit = false; commit(event.url) })
    listen<DidNavigateInPageEvent>('did-navigate-in-page', event => { if (event.isMainFrame !== false) commit(event.url, true) })
    listen<PageTitleUpdatedEvent>('page-title-updated', event => { if (live() && typeof event.title === 'string') { const title = event.title.slice(0, 4096); const currentUrl = store.getState().tabs.get(tab.id)!.url; if (guest.committed && guest.committed.url === currentUrl) guest.committed.title = title; patch(tab.id, { title }); void services.guest.annotateVisit?.({ url: currentUrl, title: event.title }).catch(() => {}) } })
    listen<DidFailLoadEvent>('did-fail-load', event => { if (live() && event.isMainFrame !== false && event.errorCode !== -3) { guest.navigationFailed = true; patch(tab.id, { loading: false, failure: { code: event.errorCode, description: String(event.errorDescription ?? ''), url: event.validatedURL } }); syncGeometry() } })
    listen('did-finish-load', () => { if (live()) { viewLoads.set(tab.id, (viewLoads.get(tab.id) ?? 0) + 1); if (viewMounts.has(tab.id)) refreshView() } releaseSlot?.(); if (live() && !guest.navigationFailed && store.getState().tabs.get(tab.id)?.failure?.description !== 'unsupported_protocol') { patch(tab.id, { failure: undefined }); navigationState(); syncGeometry() } })
    listen('did-stop-loading', () => { releaseSlot?.(); if (live()) { patch(tab.id, { loading: false }); navigationState() } })
    listen<CustomEvent>('page-favicon-updated', event => { if (live()) { const faviconUrl = selectBrowserFaviconUrl((event as unknown as { favicons: string[] }).favicons); const currentUrl = store.getState().tabs.get(tab.id)!.url; if (guest.committed && guest.committed.url === currentUrl) guest.committed.faviconUrl = faviconUrl; patch(tab.id, { faviconUrl }); void services.guest.annotateVisit?.({ url: currentUrl, faviconUrl }).catch(() => {}) } })
    listen('found-in-page', event => { const result = (event as unknown as { result: { requestId: number; matches: number; activeMatchOrdinal: number } }).result, find = store.getState().tabs.get(tab.id)?.find; if (live() && find && result.requestId >= find.requestId) patch(tab.id, { find: { ...find, requestId: result.requestId, matches: result.matches, ordinal: result.activeMatchOrdinal } }) })
    let destroyedTimer: ReturnType<typeof setTimeout> | undefined
    cleanups.push(() => { if (destroyedTimer !== undefined) { clearTimeout(destroyedTimer); destroyedTimer = undefined } })
    listen('close', () => { if (live()) closeTab(tab.id) })
    // 故障后保留最后句柄；服务用它取得 guest_unavailable 后进入显式 reload/recreate 路径。
    listen('render-process-gone', () => { if (live()) recoverGuest(tab.id, 'renderer_process_gone') })
    // Electron 的 `destroyed` 在 WebViewImpl 派发栈内触发，同步移除 DOM 会重入
    // WebViewElement.disconnectedCallback；退回下一宏任务后再执行恢复，避免重入与关窗瞬间的无效重建。
    listen('destroyed', () => {
      if (!live() || destroyedTimer !== undefined) return
      destroyedTimer = setTimeout(() => { destroyedTimer = undefined; if (live()) recoverGuest(tab.id, 'guest_destroyed') }, 0)
    })
    guests.set(tab.id, guest)
    layer.append(container); syncGeometry()
    frame.src = deferredUrl || history ? BROWSER_BLANK_URL : tab.url
    logger.info('[react:browser-runtime] guest created', { tabId: tab.id, sessionId: tab.sessionId, generation: tab.generation })
  }
  /** 登记 Guest 句柄；拿到句柄之前用户已经操作过的，补通知主进程解除恢复拦截。 */
  function bindGuest(guest: Guest, webContentsId: number) {
    patch(guest.tabId, { webContentsId, timedOut: false })
    if (guest.userActivated) void services.guest.markUserActivated?.(webContentsId).catch(() => {})
  }
  /** 加载拿到句柄之前就要去的地址（本地产物，或用户抢先在地址栏输入的网址）。 */
  function loadPendingUrl(guest: Guest) {
    const destination = guest.pendingUrl; guest.pendingUrl = undefined
    if (!destination) return
    try { void guest.frame.loadURL(destination).catch(() => {}) } catch (error) { logger.warn('[react:browser-runtime] pending navigation failed', { tabId: guest.tabId, error }) }
  }
  /** 意外退出最多在 30s 内恢复三次；持续挂起只显示错误页，不能无限自动拉起新进程。 */
  function recoverGuest(id: string, reason: string) {
    const tab = store.getState().tabs.get(id)
    if (!tab || lifetime.disposed || unloading) return
    const previous = recovery.get(id), now = Date.now(), record = previous && now - previous.since <= 30000 ? previous : { attempts: 0, since: now, timer: undefined as ReturnType<typeof setTimeout> | undefined }
    clearTimeout(record.timer); record.attempts++; recovery.set(id, record)
    // 等待重建期间标记恢复中并保持加载态；超过次数只留错误页。
    const retry = record.attempts <= 3
    removeGuest(id); patch(id, { loading: retry, recovering: retry, failure: { code: 'renderer', description: reason } })
    logger.warn('[react:browser-runtime] guest exited', { tabId: id, reason, attempts: record.attempts })
    if (!retry) return
    record.timer = setTimeout(() => { record.timer = undefined; const current = store.getState().tabs.get(id); if (current && !lifetime.disposed) { patch(id, { webContentsId: undefined, generation: current.generation + 1, recovering: false }); createGuest(store.getState().tabs.get(id)!) } }, Math.min(150 * record.attempts, 450))
  }
  async function waitForGuest(sessionId: string, id: string, stale?: number) {
    const read = () => { const tab = owned(sessionId, id); return tab?.webContentsId && tab.webContentsId !== stale ? { tabId: id, webContentsId: tab.webContentsId } : null }
    const initial = read()
    if (initial) return initial
    return new Promise<ReturnType<typeof read>>(resolve => {
      const finish = () => { clearTimeout(timer); waiters.delete(check); lifetime.signal.removeEventListener('abort', end) }
      const end = () => { finish(); resolve(null) }
      const check = () => { const value = read(); if (value || !owned(sessionId, id)) { finish(); resolve(value) } }
      const timer = setTimeout(end, 4000)
      waiters.add(check); lifetime.signal.addEventListener('abort', end, { once: true })
      if (lifetime.disposed) end(); else check()
    })
  }
  function showPanel(sessionId: string, open: boolean) {
    if (lifetime.disposed) return
    const panels = new Set(store.getState().panels)
    if (open) panels.add(sessionId); else panels.delete(sessionId)
    store.setState({ panels }); syncGeometry()
  }
  /** `id`：预先生成的编号（agent 开要等着显示的标签时先登记再建）；不给时新生成，从快照恢复时用快照的。 */
  function openTab(sessionId: string, turnId: string | undefined, url = BROWSER_BLANK_URL, activate = true, snapshot?: Partial<BrowserTab>, id?: string) {
    if ((!host.available(sessionId) && !(turnId === undefined && isFeatureKey(sessionId))) || lifetime.disposed || !(turnId ? isAllowedBrowserUrl(url) : isAllowedBrowserTabUrl(url))) return null
    // 初始标题为空：标签条在文档标题出来前按地址回退，空白页的名称由标签条按网址判断。
    const tab: BrowserTab = { id: id ?? snapshot?.id ?? genId('browser:'), sessionId, title: snapshot?.title ?? '', url, openedBy: snapshot?.openedBy ?? (turnId ? 'agent' : 'user'), turnId, generation: 0, timedOut: false,
      ...(turnId ? {} : { userSiteOrigin: siteOriginOf(url) ?? undefined }) }
    if (snapshot) { tab.userSiteOrigin = snapshot.userSiteOrigin; tab.faviconUrl = snapshot.faviconUrl; tab.fromSnapshot = snapshot.fromSnapshot; tab.openerId = snapshot.openerId }
    // 「留下」标记与「显示过」只对 agent 开的标签有意义（随快照恢复）；用户的标签轮末本来就不关
    if (snapshot?.keep && tab.openedBy === 'agent') tab.keep = snapshot.keep
    if (snapshot?.displayed && tab.openedBy === 'agent') tab.displayed = true
    const state = store.getState()
    if (state.tabs.has(tab.id)) return null
    if (turnId) markControlled(tab.id, sessionId, turnId)
    // 照 Codex：agent 开的标签（含 agent 控制中的标签里弹出的新页）只加进标签条，不成为当前标签、不展开侧栏、不抢焦点，
    // 用户正在看的标签不被换掉，画面在画中画里看；要给用户看由模型显式要求（browser_show / browser_open 的 visible）。
    // 两个例外：对话里还没有当前标签时，第一个算当前标签（用户之后展开右栏看到它，但这里不展开）；
    // 弹出它的标签正显示给用户时，新页跟过去成为当前标签，免得用户看着的页「点了没反应」。
    // 用户自己开的标签照旧成为当前标签并展开。隐藏了画中画也一样，不恢复旧行为。
    const opener = snapshot?.openerId ? state.tabs.get(snapshot.openerId) : undefined
    const current = activate && (!turnId || !state.active.has(sessionId) || (!!opener && isShown(opener)))
    const active = new Map(state.active)
    if (current) active.set(sessionId, tab.id)
    store.setState({ tabs: new Map(state.tabs).set(tab.id, tab), active })
    if (current && !turnId) showPanel(sessionId, true)
    createGuest(tab)
    return tab
  }
  function closeTab(id: string) {
    const tab = store.getState().tabs.get(id)
    if (!tab) return
    detachDebugger(tab); removeGuest(id); clearTimeout(recovery.get(id)?.timer); recovery.delete(id); modalTabs.delete(id); deferredDownloadFinished.delete(id); ui.delete(id)
    viewTabs.delete(id); viewLoads.delete(id); releaseViewMounts(id); lastVisible.delete(id); dropPendingVisible(id)
    if (pendingShows.get(tab.sessionId) === id) pendingShows.delete(tab.sessionId)
    awaitingShow.delete(id)
    const tabs = new Map(store.getState().tabs), active = new Map(store.getState().active)
    tabs.delete(id)
    if (active.get(tab.sessionId) === id) {
      const opener = tab.openerId ? tabs.get(tab.openerId) : undefined
      const remaining = [...tabs.values()].filter(value => value.sessionId === tab.sessionId)
      const next = opener && opener.sessionId === tab.sessionId ? opener : remaining[remaining.length - 1]
      if (next) active.set(tab.sessionId, next.id); else active.delete(tab.sessionId)
    }
    store.setState({ tabs, active }); wake(); syncGeometry()
    void services.guest.clearNavigationHistory(id).catch(error => logger.warn('[react:browser-runtime] history cleanup failed', { tabId: id, error }))
  }
  function endChrome(sessionId: string, turnId: string) {
    const turn = turnOfTurnId(turnId)
    if (turn !== undefined) ended.set(sessionId, Math.max(ended.get(sessionId) ?? -1, turn))
    if (usedChrome.get(sessionId) !== turnId) return
    usedChrome.delete(sessionId)
    void services.chrome.turnEnd({ conversationId: sessionId, title: host.title(sessionId) }).catch(error => {
      if (!lifetime.disposed) logger.warn('[react:browser-runtime] chrome turn end failed', { sessionId, turnId, error })
    })
  }
  /** 断开调试连接、清掉「正在操作」：标签留着，下一轮可以接着用。 */
  function releaseTab(tab: BrowserTab) { detachDebugger(tab); patch(tab.id, { turnId: undefined }) }
  /**
   * 一轮结束（不论原因，宿主只在用过浏览器的一轮推轮末；`completed` 是这一轮正常做完）：
   * - 照 Codex，这个对话在这一轮的画中画卡片立刻退场，不标完成、不显示对勾；下一轮再操作时以进行中重新出现。
   *   先撤卡片再改标签，紧跟着的那次推送里就没有它们，不会先推出一张完成态。Chrome 这一路的卡片同样立刻退场。
   * - 这一轮正常做完时，用过、agent 自己开、没显示给用户、又没标「留下」的标签关掉，其余被用过的只释放；没做完时只释放
   *   （规则见 planTurnEnd）。正显示在右栏的标签已记为显示过，不会在这里被关。
   */
  function finishTurn(sessionId: string, turnId: string, completed: boolean) {
    const tabs = [...store.getState().tabs.values()].filter(tab => tab.sessionId === sessionId)
    for (const tab of tabs) if (viewTabs.get(tab.id)?.turnId === turnId) viewTabs.delete(tab.id)
    // Chrome 卡片同样立刻退场、不打对勾（不论这一轮是不是正常做完）。记录去掉时 setChromeView 作废排着的补截与稍后补帧的计时，
    // 还在路上的补截回来时对不上编号，直接丢掉，所以轮末之后不会再发预览把分组变回进行中
    setChromeView(chromeViewWithout(chromeView, record => chromeViewEndedBy(record, sessionId, turnId)))
    const plan = planTurnEnd(tabs.map(tab => ({ tabId: tab.id, openedBy: tab.openedBy, turnId: tab.turnId, keep: tab.keep, displayed: tab.displayed })), turnId, completed)
    for (const id of plan.release) { const tab = store.getState().tabs.get(id); if (tab) releaseTab(tab) }
    for (const id of plan.close) closeTab(id)
    endChrome(sessionId, turnId); syncGeometry()
  }
  /**
   * 宿主重启或连接断开后重新连上：上一代的调用都已作废，按全部轮次没做完处理，只释放、不关标签——
   * 分不清那些轮次是不是真的结束了，宁可留下一个临时页，也不误关 agent 还要用的页。画中画卡片同样全部退场。
   */
  function reset() {
    viewTabs.clear()
    // Chrome 卡片同样全部清掉（setChromeView 随之作废排着的补截与稍后补帧的计时）；还在路上的补截回来时找不到记录，直接丢掉
    chromeTabInfo.clear()
    setChromeView(chromeViewWithout(chromeView, () => true))
    // 等着显示的记录属于已作废的调用，留着会让这些标签以后再也不出画中画卡片
    awaitingShow.clear()
    for (const tab of store.getState().tabs.values()) if (tab.turnId) releaseTab(tab)
    for (const [id, turn] of [...usedChrome]) endChrome(id, turn)
    // 已发到主进程的捕获仍需合成表面；等待它自己的 finally/null 归还，reset 不伪装成底层已经取消。
    syncGeometry()
  }
  /**
   * agent 要求把标签显示给用户或收起（照 Codex）。调用方已确认标签属于这个对话。
   * - 显示：用户停在这个对话时马上展开右栏并切到它（与用户点画中画转到标签同一条路）；停在别的对话时记下来，
   *   pending 为 true，切回时展开一次。
   * - 收起：取消这个标签的等待；右栏正显示它就收起（面板 store 判断「正显示」），否则什么都不变。
   */
  function presentTab(id: string, visible: boolean): { pending: boolean } {
    const tab = store.getState().tabs.get(id)
    if (!tab || lifetime.disposed) return { pending: false }
    const { sessionId } = tab
    if (visible) {
      if (!(host.isCurrent?.(sessionId) ?? true)) { pendingShows.set(sessionId, id); return { pending: true } }
      pendingShows.delete(sessionId)
      revealTab(id)
      return { pending: false }
    }
    if (pendingShows.get(sessionId) === id) pendingShows.delete(sessionId)
    const state = store.getState()
    // 浏览器自己的面板标记也撤掉，与右栏的开合保持一致（不由面板 store 托管落点时，它就是右栏开没开）
    if (state.active.get(sessionId) === id && state.panels.has(sessionId)) showPanel(sessionId, false)
    for (const listener of [...hideListeners]) listener(id)
    return { pending: false }
  }
  /** 用户切到了这个对话：等着显示的标签展开一次，之后不再展开。 */
  function showPending(sessionId: string | null) {
    if (!sessionId || lifetime.disposed) return
    const id = pendingShows.get(sessionId)
    if (id === undefined) return
    pendingShows.delete(sessionId)
    if (store.getState().tabs.get(id)?.sessionId === sessionId) revealTab(id)
  }
  function contexts(frame: BrowserCallFrame, signal: AbortSignal) {
    const { sessionId } = frame, turnId = chatTurnId(sessionId, frame.turn)
    const active = () => !lifetime.disposed && !signal.aborted && host.available(sessionId) && frame.turn > (ended.get(sessionId) ?? -1)
    const builtin: BrowserToolContext = {
      listTabs: () => [...store.getState().tabs.values()].filter(tab => tab.sessionId === sessionId).map(tab => ({ id: tab.id, title: tab.title, url: tab.url, handedOver: tab.openedBy !== 'agent', shown: isShown(tab) })),
      resolveTab: async id => {
        if (!owned(sessionId, id)) return { status: 'not_found' }
        if (!active()) return { status: 'unavailable' }
        markControlled(id, sessionId, turnId); patch(id, { turnId }); const target = await waitForGuest(sessionId, id)
        return active() && target ? { status: 'ok', target } : { status: 'unavailable' }
      },
      openTab: async (options?: { awaitShow?: boolean }) => {
        if (!active()) return null
        // 等着显示的标签先登记再建：编号预先生成，免得建好的那一刻先推出一张卡片、紧接着又撤掉
        const id = options?.awaitShow ? genId('browser:') : undefined
        if (id) awaitingShow.add(id)
        const tab = openTab(sessionId, turnId, BROWSER_BLANK_URL, true, undefined, id)
        const target = tab ? await waitForGuest(sessionId, tab.id) : null
        if (active() && target) return target
        // 没开成（网页没挂上、调用已作废）：调用方拿到空就不会再显示它，等待到此为止，标签还在时卡片照常出现
        if (id && awaitingShow.delete(id)) pushCards()
        return null
      },
      cancelAwaitShow: id => { if (owned(sessionId, id) && awaitingShow.delete(id)) pushCards() },
      closeTab: id => { const tab = owned(sessionId, id); if (!tab) return 'not_found'; if (tab.openedBy !== 'agent') return 'not_closable'; if (!active()) return 'not_found'; closeTab(id); return 'closed' },
      // 显示与收起都算这一轮用过这个标签（轮末据此决定关不关），但不碰页面：不挂调试、不出画中画卡片。
      // 要求显示的 agent 标签马上记为显示过，不等几何同步认出（见 syncGeometry）：用户停在别的对话、要等切回才展开时
      // 也算，免得切回之前这一轮就结束、标签先被关掉。
      showTab: (id, visible) => {
        const tab = owned(sessionId, id)
        if (!tab) return null
        // 不论这次能不能显示，等待都到此为止：调用已作废时也要撤掉，否则这个标签以后再也不出画中画卡片
        const waited = awaitingShow.delete(id)
        if (!active()) { if (waited) pushCards(); return null }
        patch(id, { turnId, ...(visible && tab.openedBy === 'agent' ? { displayed: true as const } : {}) })
        return presentTab(id, visible)
      },
      keepTab: (id, purpose: BrowserTabKeepPurpose) => {
        const tab = owned(sessionId, id)
        if (!tab || !active()) return false
        // 标记只管这一轮、以最后一次为准：直接覆盖，带上这一轮，交接靠它区分「这一轮标的」与「上一轮标的」
        if (tab.openedBy === 'agent') patch(id, { keep: { purpose, turnId } })
        return true
      },
      noteAgentAction: id => { if (owned(sessionId, id)) { touchControlled(id); patch(id, { lastAgentActionAtMs: Date.now(), userNavigationPending: false }) } },
      userSiteOrigin: id => owned(sessionId, id)?.userSiteOrigin ?? null,
      requestPermission: ask => active() ? services.permission(frame.callId, { ...ask, browser: 'builtin' }) : Promise.resolve({ result: 'declined', decision: 'cancel' }),
      invoke: (contract, payload) => {
        if (!active()) return Promise.resolve({ ok: false, error: { code: 'browser_agent_unavailable', message: 'browser_agent_unavailable' } })
        const tab = owned(sessionId, payload.tabId), place = tab ? placement(tab) : null
        // 捕获上下文持有真正的落点；主进程按 armed 尺寸等 Guest 合成表面就绪。
        const command = place?.mode === 'armed' ? { ...payload, armed: { width: place.rect.width, height: place.rect.height } } : payload
        return services.execution.invoke(contract, command)
      },
      withTabArmedForCapture: async (id, run) => {
        if (!active() || !owned(sessionId, id)) throw new Error('browser_call_cancelled')
        const token = {}, tokens = armed.get(id) ?? new Set<object>()
        tokens.add(token); armed.set(id, tokens); syncGeometry()
        try { return await run() } finally {
          // Guest 重建/关闭后可有新代捕获；旧调用只能归还自己的 token，不能清掉新代的落点。
          const current = armed.get(id)
          if (current?.delete(token) && current.size === 0) armed.delete(id)
          syncGeometry()
        }
      },
      agentCommandTimedOut: id => owned(sessionId, id)?.timedOut === true,
      markAgentCommandTimedOut: (id, timedOut) => { if (owned(sessionId, id)) patch(id, { timedOut }) },
      recreateGuest: async (id, stale) => {
        clearTimeout(recovery.get(id)?.timer); recovery.delete(id)
        const tab = owned(sessionId, id)
        if (!active() || !tab) return null
        // agent 明确要求刷新，重建出来的不再算恢复的标签，否则它要的下载会被恢复拦截挡掉（普通刷新见 BrowserAgentController.navigate）。
        removeGuest(id); patch(id, { webContentsId: undefined, generation: tab.generation + 1, failure: undefined, recovering: false, fromSnapshot: undefined }); createGuest(store.getState().tabs.get(id)!)
        const target = await waitForGuest(sessionId, id, stale)
        return active() ? target?.webContentsId ?? null : null
      },
    }
    const using = () => { if (active()) usedChrome.set(sessionId, turnId) }
    const chrome: ChromeToolContext | null = !services.chromeEnabled ? null : {
      conversationId: sessionId, title: host.title(sessionId), isControlCancelled: () => cancelled.has(sessionId), isTurnEnded: () => !active(),
      requestPermission: ask => active() ? services.permission(frame.callId, { ...ask, browser: 'chrome' }) : Promise.resolve({ result: 'declined', decision: 'cancel' }),
      // 列分组、关页、动作原样交回服务的结果（模型拿到的不变），只在旁边记下画中画要用的：标签的网址与标题、
      // 标签不在了、动作之后补截（立刻一张、稍后再补一张，见 actOnChrome）
      browser: {
        status: () => services.chrome.status(),
        groupList: async params => {
          using()
          const result = await services.chrome.groupList(params)
          if (result.ok && Array.isArray(result.data?.tabs) && !lifetime.disposed) rememberChromeTabs(sessionId, result.data.tabs)
          return result
        },
        openTab: params => { using(); return services.chrome.openTab(params) }, readTab: params => { using(); return services.chrome.readTab(params) },
        closeTab: async params => {
          using()
          const result = await services.chrome.closeTab(params)
          // 关掉或移出分组（用户拖进来的页只移出、不关）：标签都不在这个对话里了，卡片消失
          if (result.ok && !lifetime.disposed) dropChromeTab(params.tabId)
          return result
        },
        act: params => { using(); return actOnChrome(params, sessionId, turnId, active) },
        turnEnd: params => services.chrome.turnEnd(params),
      },
    }
    return { builtin, chrome }
  }
  const executor: BrowserToolExecutor = {
    async execute(frame, signal) {
      executions.set(frame.sessionId, (executions.get(frame.sessionId) ?? 0) + 1)
      try { return await services.execution.run(frame.tool, frame.arguments, contexts(frame, signal)) }
      finally { const remaining = (executions.get(frame.sessionId) ?? 1) - 1; if (remaining) executions.set(frame.sessionId, remaining); else executions.delete(frame.sessionId) }
    }, finishTurn, reset,
  }
  function refreshReady() {
    const ready = !lifetime.disposed && !!partition && !!layer
    if (ready && !attached) attached = onReady?.(executor)
    store.setState({ ready })
  }
  let onReady: ((executor: BrowserToolExecutor) => () => void) | undefined

  /**
   * 画中画：标签被 agent 操作了。无人值守的一轮（本轮由定时任务发起）不出卡片；
   * 只改内存记录不推送，由紧接着的标签更新（patch / setState）统一推一次，免得先推一张过期的 done。
   */
  function markControlled(id: string, sessionId: string, turnId: string) {
    if (host.unattended?.(sessionId, turnId)) return
    const previous = viewTabs.get(id)
    // 新一轮从没有光标开始，pulse 一直累加，界面据它的增加播放点击反馈。
    viewTabs.set(id, { turnId, activeAt: Date.now(), cursor: previous?.turnId === turnId ? previous.cursor : null, pulse: previous?.pulse ?? 0 })
  }
  function touchControlled(id: string) {
    const record = viewTabs.get(id), tab = store.getState().tabs.get(id)
    if (record && tab?.turnId === record.turnId) record.activeAt = Date.now()
  }
  /** agent-pointer 给的是 Guest 视口的 CSS 像素，Guest 视口就是 webview 此刻的落点；换成 0～1 的比例，越界的夹进去。 */
  function pointView(tab: BrowserTab, x: number, y: number, click: boolean) {
    const record = viewTabs.get(tab.id)
    if (!record || record.turnId !== tab.turnId) return
    const { width, height } = placement(tab).rect
    const ratio = (value: number, size: number) => size > 0 && Number.isFinite(value) ? Math.min(1, Math.max(0, value / size)) : 0
    record.cursor = { x: ratio(x, width), y: ratio(y, height) }
    if (click) record.pulse++
    pushCards()
  }
  /** 卡片是否已是完成态：标签已不归记录里的那一轮（会话被接替）。轮末与重连时记录直接删掉，卡片退场而不是完成。 */
  function viewDone(id: string) {
    const tab = store.getState().tabs.get(id), record = viewTabs.get(id)
    return !tab || !record || tab.turnId === undefined || tab.turnId !== record.turnId
  }
  /** `placeOf` 给 refreshView 复用同一次刷新里已经算过的落点；单独调用时现算。 */
  function viewCards(sessionId: string, placeOf: (tab: BrowserTab) => BrowserEntryPlacement = placement): AgentViewCard[] {
    const cards: AgentViewCard[] = []
    for (const tab of store.getState().tabs.values()) {
      const record = viewTabs.get(tab.id)
      // 等着显示的标签（开出来就要展开右栏）显示之前不给卡片：右栏一展开卡片就会被压掉，先给出只会闪一下
      if (tab.sessionId !== sessionId || !record || awaitingShow.has(tab.id)) continue
      const { width, height } = placeOf(tab).rect
      const done = viewDone(tab.id), id = tab.id
      cards.push({
        id, label: chromeViewLabel(tab.url, tab.title), icon: tab.faviconUrl ?? undefined, aspect: width > 0 && height > 0 ? width / height : null,
        activeAt: record.activeAt, done, cursor: done || !record.cursor ? null : { ...record.cursor, pulse: record.pulse },
        mount: (container, onPicture) => mountView(id, container, onPicture),
        focus: () => revealTab(id),
      })
    }
    return cards
  }
  const signatureOf = (cards: readonly AgentViewCard[]) => cards.map(card => [card.id, card.label, card.icon, card.aspect, card.activeAt, card.done, card.cursor?.x, card.cursor?.y, card.cursor?.pulse].join('|')).join('\n')
  function pushCards(placeOf: (tab: BrowserTab) => BrowserEntryPlacement = placement) {
    for (const [sessionId, listeners] of [...viewWatchers]) {
      const cards = viewCards(sessionId, placeOf), signature = signatureOf(cards)
      if (viewSignatures.get(sessionId) === signature) continue
      viewSignatures.set(sessionId, signature)
      for (const listener of [...listeners]) listener(cards)
    }
  }
  function shownTabs(placeOf: (tab: BrowserTab) => BrowserEntryPlacement = placement): ReadonlySet<string> {
    const shown = new Set<string>(), tabs = store.getState().tabs
    for (const tab of tabs.values()) if (isShown(tab, placeOf)) shown.add(tab.id)
    return shown
  }
  /** 有标签显示着的对话的全部标签（见 `suppressedTabs` 的接口说明）。显示着的标签自己也在里面。 */
  function suppressedOf(shown: ReadonlySet<string>): ReadonlySet<string> {
    if (!shown.size) return shown
    const tabs = store.getState().tabs, sessions = new Set<string>(), suppressed = new Set<string>()
    for (const id of shown) { const tab = tabs.get(id); if (tab) sessions.add(tab.sessionId) }
    for (const tab of tabs.values()) if (sessions.has(tab.sessionId)) suppressed.add(tab.id)
    return suppressed
  }
  /**
   * 通知用的签名：显示着的标签与该压掉的标签两份都算进去。只看显示着的不够——右栏显示着标签 A 时，A 里的网页在后台
   * 新开了标签 B（`open-url` 带 `activate: false`，不切过去），显示着的没变，B 那张卡片也得压掉。
   */
  function shownSignatureOf(placeOf?: (tab: BrowserTab) => BrowserEntryPlacement): string {
    const shown = shownTabs(placeOf)
    return [...shown].sort().join('\n') + '\n|\n' + [...suppressedOf(shown)].sort().join('\n')
  }
  /**
   * 浏览器 store 每变一次都要刷新卡片与 shownTabs，但标题、图标、加载状态在一帧里可能连着变好几次。
   * 按帧合并：store 变化只排一帧，帧里刷新一次；同步刷新（落点同步、页面加载完成）会覆盖这一帧，
   * 所以同步刷新时取消排着的帧，销毁时也取消，不留悬空的帧。
   */
  function scheduleRefresh() {
    if (refreshFrame !== undefined || lifetime.disposed) return
    refreshFrame = requestAnimationFrame(() => { refreshFrame = undefined; refreshView() })
  }
  function cancelRefresh() {
    if (refreshFrame === undefined) return
    cancelAnimationFrame(refreshFrame); refreshFrame = undefined
  }
  /**
   * 标签或落点变了：先按新句柄调整各路取流，再推卡片，最后看显示着的标签有没有变。
   * 同一次刷新里每个标签的落点只算一次：`placed` 是 syncGeometry 刚算出的，其余的现算后记下，卡片宽高比与 shownTabs 共用。
   */
  function refreshView(placed?: ReadonlyMap<string, BrowserEntryPlacement>) {
    cancelRefresh()
    if (lifetime.disposed) return
    const placements = new Map(placed)
    const placeOf = (tab: BrowserTab) => {
      let place = placements.get(tab.id)
      if (!place) placements.set(tab.id, place = placement(tab))
      return place
    }
    for (const mounts of viewMounts.values()) for (const mount of mounts) reconcileMount(mount)
    if (viewWatchers.size) pushCards(placeOf)
    if (!shownListeners.size) return
    const signature = shownSignatureOf(placeOf)
    if (signature === shownSignature) return
    shownSignature = signature
    for (const listener of [...shownListeners]) listener()
  }

  /**
   * 取流的生命周期：一路 mount 对应一个画中画容器。流跟着 Guest 走——网页进程崩溃、标签重建后句柄会换，
   * 旧流按旧句柄取的，只能释放，等新 Guest 加载完（故障态清掉）再按新句柄重新取；期间这一路没有画面（画中画不显示它）。
   * 这一轮两次都失败、放弃之后（failedFor），同一个句柄、同一次页面加载内不再取，页面再加载完成就是新的一轮，重新去取。
   */
  function reconcileMount(mount: ViewMount) {
    const tab = store.getState().tabs.get(mount.tabId)
    if (!tab || mount.stopped) return
    const target = tab.webContentsId && !tab.failure && tab.url !== BROWSER_BLANK_URL && guests.has(tab.id) ? tab.webContentsId : undefined
    if (mount.webContentsId !== undefined && mount.webContentsId !== target) releaseMount(mount)
    const loads = viewLoads.get(mount.tabId) ?? 0
    if (target === undefined || mount.webContentsId !== undefined || (mount.failedFor === target && mount.failedLoad === loads)) return
    mount.failedFor = undefined
    const open = services.guest.openStream
    // 没有取流服务时不会因为重取或重新加载而变好，直接放弃，之后也不再取。
    if (!open) { mount.failedFor = target; mount.failedLoad = Number.POSITIVE_INFINITY; logger.warn('[react:browser-runtime] agent view stream service missing', { tabId: mount.tabId }); return }
    openViewStream(mount, target, open)
  }

  /**
   * 取一次画面：取流、挂上视频并主动播放、等第一帧，都成了这一次才算成。任何一步失败，以及之后画面中途断了，
   * 都交给 viewAttemptFailed 决定立刻重取还是放弃。取流是旁路能力：失败只记警告、最多这一路没有画面，
   * 不抛错，不影响这一轮的工具调用。
   */
  function openViewStream(mount: ViewMount, target: number, open: (webContentsId: number) => Promise<MediaStream | null>) {
    const attempt = {}, startLoad = viewLoads.get(mount.tabId) ?? 0
    mount.attempt = attempt; mount.webContentsId = target
    // 这一路停了、换了下一次尝试或被释放，这次的结果与回调就都作废。
    const current = () => !mount.stopped && !lifetime.disposed && mount.attempt === attempt
    const failed = (message: string, detail?: Record<string, unknown>) => { if (current()) viewAttemptFailed(mount, target, startLoad, message, detail) }
    void (async () => open(target))().catch(() => null).then(stream => {
      if (!current()) { stopTracks(stream); return }
      if (!stream) { failed('[react:browser-runtime] agent view stream unavailable'); return }
      // 取流期间页面又加载完成了，这时才拿到画面：这样的一路实测一直不播、不出帧（iana.org 一类每轮都是，
      // 网页从空白页跳到目标站点时正好在取流），不再等 5 秒第一帧超时，放掉这一路、立刻重取，不占这一轮的额度。
      // 重取的那一次按此刻的加载次数开始，所以在途期间加载完成几次都只多取一次；没有新的加载就保留，不会循环。
      // 拿到画面之后、第一帧之前才加载完成的不在这条规则里，仍走第一帧计时。预期内的情况，只记 info。
      if ((viewLoads.get(mount.tabId) ?? 0) !== startLoad) {
        stopTracks(stream); releaseMount(mount)
        logger.info('[react:browser-runtime] agent view stream outdated by page load, reopening', { tabId: mount.tabId, webContentsId: target })
        reconcileMount(mount); return
      }
      const video = document.createElement('video')
      video.autoplay = true; video.muted = true; video.playsInline = true
      video.setAttribute('aria-hidden', 'true')
      // 帧固定是 1280×720（见取流服务），网页按原比例放在中间、四周补黑边：网页沿用了竖长的侧栏尺寸时两边是大段黑边，
      // 窗口放不下 1280×720 时是一两像素的边。卡片的宽高比就是网页落点的宽高比，用 cover 正好把黑边裁掉，不留黑条。
      video.style.cssText = 'display:block;width:100%;height:100%;object-fit:cover;pointer-events:none'
      video.srcObject = stream
      mount.stream = stream; mount.video = video
      mount.container.append(video)
      // 流中途被 Chromium 结束（网页导航、换进程等；自己 stop 不会触发 ended）。这次尝试早已结束，
      // 按此刻的加载次数算是哪一轮，用这一轮的立刻重取额度，不适用「尝试期间又加载完了」的竞态规则。
      for (const track of stream.getTracks()) track.addEventListener('ended', () => {
        if (current()) viewAttemptFailed(mount, target, viewLoads.get(mount.tabId) ?? 0, '[react:browser-runtime] agent view stream ended')
      })
      // 第一帧：以 loadeddata 或 readyState ≥ HAVE_CURRENT_DATA 为准。到点时再看一眼 readyState，防止事件漏掉。
      // 出了第一帧才把这个 video 交给画中画（画面源的约定：挂上时算没有画面）。
      const painted = () => {
        if (!current() || mount.painted) return
        mount.painted = true
        mount.onPicture(video)
      }
      const timer = setTimeout(() => {
        if (mount.firstFrameTimer === timer) mount.firstFrameTimer = undefined
        if (!current()) return
        if (video.readyState >= HAVE_CURRENT_DATA) { painted(); return }
        // 本轮已结束（卡片进了完成态、等着退场）时画中画不再需要这路画面，不重取、不记警告。
        // 切走、收起、关掉标签会直接释放这一路、清掉计时，走不到这里。
        if (viewDone(mount.tabId)) return
        failed('[react:browser-runtime] agent view first frame timeout', { timeoutMs: AGENT_VIEW_FIRST_FRAME_TIMEOUT_MS })
      }, AGENT_VIEW_FIRST_FRAME_TIMEOUT_MS)
      mount.firstFrameTimer = timer
      video.addEventListener('loadeddata', () => {
        clearTimeout(timer)
        if (mount.firstFrameTimer === timer) mount.firstFrameTimer = undefined
        painted()
      }, { once: true })
      // 主动播放一次：只设 autoplay 时，实测 24 轮里有 10 轮视频停在暂停（readyState 0），拿到了流却一帧不出。
      // 主动播放也不能全兜住：页面加载完成之前开始取、加载完成之后才拿到的那一路，play() 一直没有结果、也不出帧
      // （实测 iana.org 13 轮都是这样），所以那一路在上面拿到时就放掉重取，不走到这里。
      // 被拒绝（返回的 Promise 拒绝，或同步抛错）按失败处理。
      let playing: Promise<void>
      try { playing = video.play() } catch (error) { playing = Promise.reject(error) }
      void playing.catch((error: unknown) => failed('[react:browser-runtime] agent view play rejected', { error }))
    })
  }

  /**
   * 一次尝试失败：取流失败、主动播放被拒、5 秒内没有第一帧、画面中途断了，四种统一处理。
   * 先释放这一路（停掉旧流、撤下视频，容器里不会留下两个视频），再看这一轮的额度：
   * - 一轮：画中画开始取这一路（第一次出现，或收起再展开、切走再切回后重新 mount），以及每次页面加载完成，各开始新的一轮。
   *   每轮可以立刻重取一次。
   * - 竞态：这次尝试开始之后又有页面加载完成（实测常见于刚从空白页跳到目标站点时取流），随后失败，就当作那次加载的新一轮重新开始，
   *   这一次重取不用额度。所以尝试挂起期间不管加载完成几次，都只按最后一次加载多取一轮。
   * - 额度用掉了：放弃，这一路没有画面，同一次页面加载内不再取，等下一次加载完成（reconcileMount）。
   * 失败原因由取流服务按步骤记日志；这里补一条带标签 id 和是否立刻重取的，排查时能对上是哪张卡片、走了哪条路。
   */
  function viewAttemptFailed(mount: ViewMount, target: number, startLoad: number, message: string, detail: Record<string, unknown> = {}) {
    releaseMount(mount)
    const loads = viewLoads.get(mount.tabId) ?? 0
    const renewed = startLoad !== loads, retry = renewed || mount.retriedLoad !== loads
    logger.warn(message, { tabId: mount.tabId, webContentsId: target, retry, ...detail })
    if (!retry) { mount.failedFor = target; mount.failedLoad = loads; return }
    if (!renewed) mount.retriedLoad = loads
    reconcileMount(mount)
  }
  function stopTracks(stream: MediaStream | null | undefined) {
    for (const track of stream?.getTracks() ?? []) { try { track.stop() } catch {} }
  }
  /**
   * 释放这一路的流与视频。交出过画面、这一路又没停（失败、换句柄）时告诉画中画画面没了，放在最后：
   * 画中画收到后会同步重算，这时这一路已经是释放完的样子。停掉的不用告诉。
   */
  function releaseMount(mount: ViewMount) {
    const hadPicture = mount.painted && !mount.stopped
    clearTimeout(mount.firstFrameTimer)
    stopTracks(mount.stream)
    if (mount.video) { mount.video.srcObject = null; mount.video.remove() }
    mount.stream = undefined; mount.video = undefined; mount.webContentsId = undefined; mount.attempt = undefined; mount.firstFrameTimer = undefined; mount.painted = false
    if (hadPicture) mount.onPicture(null)
  }
  function releaseViewMounts(id: string) {
    for (const mount of viewMounts.get(id) ?? []) { mount.stopped = true; releaseMount(mount) }
    viewMounts.delete(id)
  }
  function mountView(id: string, container: HTMLElement, onPicture: ViewMount['onPicture']): () => void {
    if (lifetime.disposed || !store.getState().tabs.has(id)) return () => {}
    const mount: ViewMount = { tabId: id, container, onPicture, stopped: false }
    let mounts = viewMounts.get(id)
    if (!mounts) viewMounts.set(id, mounts = new Set())
    mounts.add(mount)
    // 进 armed 落点（留在视口内、透明度 0、不接鼠标）：Chromium 只为落在视口内的 Guest 合成画面。
    syncGeometry()
    return () => {
      if (mount.stopped) return
      mount.stopped = true; releaseMount(mount)
      const current = viewMounts.get(id)
      if (current?.delete(mount) && current.size === 0) viewMounts.delete(id)
      // 最后一路停了就退回移出视口。
      syncGeometry()
    }
  }
  function selectTab(id: string) { const tab = store.getState().tabs.get(id); if (!tab || lifetime.disposed) return; store.setState({ active: new Map(store.getState().active).set(tab.sessionId, id) }); showPanel(tab.sessionId, true) }
  /**
   * 用户点画中画转到被控标签：选中它，再请右栏展开到它。右栏的订阅只在面板标记从关变开、或当前标签变了时展开，
   * 而顶栏收起右栏不清这个标记；收起过一次之后再点，两者都不变，单靠选中右栏不会展开（走查发现）。
   */
  function revealTab(id: string) {
    if (!store.getState().tabs.has(id) || lifetime.disposed) return
    selectTab(id)
    for (const listener of [...revealListeners]) listener(id)
  }
  const viewSource: BrowserAgentViewSource = {
    watch(sessionId, listener) {
      let listeners = viewWatchers.get(sessionId)
      if (!listeners) viewWatchers.set(sessionId, listeners = new Set())
      listeners.add(listener)
      // 订阅时同步推一次当前整组；第一位订阅者顺带记下签名，之后没变就不再推。
      const cards = viewCards(sessionId)
      if (!viewSignatures.has(sessionId)) viewSignatures.set(sessionId, signatureOf(cards))
      listener(cards)
      return () => {
        const current = viewWatchers.get(sessionId)
        if (!current?.delete(listener) || current.size) return
        viewWatchers.delete(sessionId); viewSignatures.delete(sessionId)
      }
    },
    shownTabs,
    suppressedTabs: () => suppressedOf(shownTabs()),
    onShownChange(listener) {
      if (!shownListeners.size) shownSignature = shownSignatureOf()
      shownListeners.add(listener)
      return () => { shownListeners.delete(listener) }
    },
  }
  /**
   * Chrome 的一个动作：放进这个标签的补截队列里跑（与补截互斥，免得光晕进模型的截图），成功后更新画中画记录、请求补截。
   * 交回的就是动作层的原结果，模型拿到的不因补截改变；补截排在结果交回之后，不拖慢模型。
   *
   * 轮次在队列放行之后再核对一次：工具入口查过「本轮已结束」之后，动作可能还在这里等同一标签的补截做完，
   * 放行时这一轮可能已经结束。这时再发出去，主进程与扩展会按新的一轮执行（分组变回进行中、重挂调试器），
   * 而这一轮不会再有收尾来撤；所以不发，按与入口相同的口径以 `turn_stopped` 失败。
   */
  async function actOnChrome(params: Record<string, unknown>, sessionId: string, turnId: string, active: () => boolean) {
    const tabId = typeof params.tabId === 'string' ? params.tabId : undefined
    if (!tabId) return await services.chrome.act(params)
    const result = await previewQueue.run(tabId, (): ReturnType<typeof services.chrome.act> => active()
      ? services.chrome.act(params)
      : Promise.resolve({ ok: false, error: { code: 'turn_stopped', message: 'turn_stopped' } }))
    if (result.ok && !lifetime.disposed) {
      // 画中画是旁路：这里出了意外只记日志，不影响模型拿到的结果
      try { noteChromeAction(sessionId, turnId, tabId, params.kind, result.data, active()) } catch (error) { logger.warn('[react:browser-runtime] chrome view update failed', { tabId, error }) }
    }
    return result
  }
  /**
   * 动作成功之后：关页成功的卡片消失（被「离开此网站？」拦下、没关掉时保留）；会改页面的动作更新或新建记录，再请求补截
   * （立刻一张，过 CHROME_PREVIEW_SETTLE_MS 再补一张，见 createChromePreviewQueue）。
   * 只在动过的标签上补截：只开网页、读正文、列标签不经过这里，不为补截新挂调试器，只读过的标签也就不出卡片。
   */
  function noteChromeAction(sessionId: string, turnId: string, tabId: string, kind: unknown, data: unknown, stillActive: boolean) {
    const record = isRecord(data) ? data : {}
    if (kind === 'close') { if (record.closed === true) dropChromeTab(tabId); return }
    if (typeof kind !== 'string' || !CHROME_PAGE_ACTIONS.has(kind)) return
    // 调用已作废（轮末、停止之后才回来）、用户点过横幅上的「取消」、无人值守的一轮（定时任务发起）：不出卡片、不补截
    if (!stillActive || cancelled.has(sessionId) || host.unattended?.(sessionId, turnId)) return
    const tabs = chromeTabInfo.get(sessionId)
    if (CHROME_NAVIGATIONS.has(kind) && typeof record.url === 'string') {
      const info = { url: record.url, title: typeof record.title === 'string' ? record.title : '' }
      if (tabs) tabs.set(tabId, info); else chromeTabInfo.set(sessionId, new Map([[tabId, info]]))
    }
    const info = chromeTabInfo.get(sessionId)?.get(tabId)
    setChromeView(chromeViewActed(chromeView, { tabId, sessionId, turnId, label: info ? chromeViewLabel(info.url, info.title) : '', now: Date.now(), serial: ++chromeSerial }))
    // 立刻补一张，并重新计时、稍后再补一张：页面常在 load 之后才渲染完，紧跟动作的那张可能只截到骨架
    if (services.chrome.preview) previewQueue.request(sessionId, tabId)
  }
  function rememberChromeTabs(sessionId: string, tabs: readonly ExternalGroupTab[]) {
    chromeTabInfo.set(sessionId, new Map(tabs.map(tab => [tab.id, { url: String(tab.url ?? ''), title: String(tab.title ?? '') }])))
  }
  function dropChromeTab(tabId: string) {
    for (const tabs of chromeTabInfo.values()) tabs.delete(tabId)
    setChromeView(chromeViewWithout(chromeView, (_record, id) => id === tabId))
  }
  /**
   * 补截一张，由补截队列在这个标签上没有模型动作时调用（立刻的那张与稍后的那张都走这里）。
   * 记录已经没了（轮末、关页、取消、重连）就不补：去掉记录时排着的与计时中的已经作废（见 setChromeView），
   * 这里兜住已经出队、还没开始的那一张。结果回来时记录换过了（编号对不上）就丢掉。
   * 标签不在 → 卡片消失；其他失败 → 保留上一帧，还没有帧就仍不出卡片。
   * 预览按发出请求的那个对话取：主进程按对话记着本轮动过哪些标签。
   */
  async function captureChrome(job: { sessionId: string; tabId: string }) {
    const preview = services.chrome.preview, record = chromeView.get(job.tabId)
    if (!preview || !record || lifetime.disposed) return
    const result = await preview({ conversationId: job.sessionId, tabId: job.tabId })
    if (lifetime.disposed) return
    if (result.ok) {
      if (!isPreviewFrame(result.data)) { logger.warn('[react:browser-runtime] chrome preview invalid', { tabId: job.tabId }); return }
      const next = chromeViewFramed(chromeView, job.tabId, record.serial, result.data)
      if (next === chromeView) return
      setChromeView(next)
      for (const mount of chromeMounts.get(job.tabId) ?? []) paintChrome(mount)
      return
    }
    const { code } = result.error
    if (CHROME_TAB_GONE.has(code)) {
      for (const tabs of chromeTabInfo.values()) tabs.delete(job.tabId)
      setChromeView(chromeViewWithout(chromeView, (current, id) => id === job.tabId && current.serial === record.serial))
      return
    }
    // 轮次已结束是预期内的（轮末之后才轮到的补截），不记；其余失败（超时、通道出错）只记一条，保留上一帧
    if (code !== 'preview_unavailable') logger.warn('[react:browser-runtime] chrome preview failed', { tabId: job.tabId, code })
  }
  function isPreviewFrame(value: unknown): value is ExternalPreviewFrame {
    return isRecord(value) && typeof value.dataUrl === 'string' && value.dataUrl.startsWith('data:image/')
      && typeof value.width === 'number' && value.width > 0 && typeof value.height === 'number' && value.height > 0
  }
  function setChromeView(next: ChromeViewState) {
    if (next === chromeView) return
    const previous = chromeView
    chromeView = next
    // 卡片被去掉（轮末、宿主重连、关页或移出分组、预览报标签不在、横幅上点「取消」）时，作废这个标签排着的补截与
    // 稍后补帧的计时，保证卡片没了之后不再补截。统一在这里比对新旧两份，以后新增去掉卡片的地方也不会漏。
    // 只看标签还在不在：新的一轮在同一标签上换了记录、会话接替把记录跟到新会话，标签都还在，不算去掉
    for (const tabId of previous.keys()) if (!next.has(tabId)) previewQueue.cancel(tabId)
    pushChromeCards()
  }
  /** 一个会话的 Chrome 卡片：只给有帧的记录（能显示才给卡片）。 */
  function chromeCards(sessionId: string): AgentViewCard[] {
    const cards: AgentViewCard[] = []
    for (const [id, record] of chromeView) {
      const frame = record.frame
      if (record.sessionId !== sessionId || !frame) continue
      cards.push({
        // 扩展不回传站点图标（也不为此联网取），不给 icon；截图前扩展会藏光标、落点也不回传，不画虚拟光标
        id, label: record.label, aspect: frame.width > 0 && frame.height > 0 ? frame.width / frame.height : null,
        activeAt: record.activeAt, done: record.done, cursor: null,
        mount: (container, onPicture) => mountChromeView(id, container, onPicture),
        focus: () => focusChrome(),
      })
    }
    return cards
  }
  const chromeSignatureOf = (cards: readonly AgentViewCard[]) => cards.map(card => [card.id, card.label, card.aspect, card.activeAt, card.done].join('|')).join('\n')
  function pushChromeCards() {
    for (const [sessionId, listeners] of [...chromeWatchers]) {
      const cards = chromeCards(sessionId), signature = chromeSignatureOf(cards)
      if (chromeSignatures.get(sessionId) === signature) continue
      chromeSignatures.set(sessionId, signature)
      for (const listener of [...listeners]) listener(cards)
    }
  }
  /**
   * 点 Chrome 卡片（或顶栏「操控中」）：把 Chrome 整个调到前台。扩展没有切换标签的命令，切不到被操作的那个标签。
   * 失败只记日志：画中画没有地方显示这个错误。
   */
  function focusChrome() {
    const focus = services.chrome.focusChrome
    if (!focus || lifetime.disposed) return
    void focus().then(
      result => { if (!result.ok) logger.warn('[react:browser-runtime] chrome focus failed', { code: result.error.code }) },
      error => logger.warn('[react:browser-runtime] chrome focus failed', { error }),
    )
  }
  /** 把这个标签的画面挂进画中画给的容器：建一块画布，有帧就画上；返回停止函数。 */
  function mountChromeView(tabId: string, container: HTMLElement, onPicture: ChromeViewMount['onPicture']): () => void {
    if (lifetime.disposed || !chromeView.has(tabId)) return () => {}
    const canvas = document.createElement('canvas')
    canvas.setAttribute('aria-hidden', 'true')
    // 与内置浏览器的视频一样铺满容器、按 cover 裁；卡片的宽高比就是帧的宽高比，正好铺满
    canvas.style.cssText = 'display:block;width:100%;height:100%;object-fit:cover;pointer-events:none'
    container.append(canvas)
    const mount: ChromeViewMount = { tabId, canvas, onPicture, stopped: false, painted: false }
    let mounts = chromeMounts.get(tabId)
    if (!mounts) chromeMounts.set(tabId, mounts = new Set())
    mounts.add(mount)
    paintChrome(mount)
    return () => stopChromeMount(mount)
  }
  function stopChromeMount(mount: ChromeViewMount) {
    if (mount.stopped) return
    mount.stopped = true; mount.drawing = undefined; mount.canvas.remove()
    const mounts = chromeMounts.get(mount.tabId)
    if (mounts?.delete(mount) && mounts.size === 0) chromeMounts.delete(mount.tabId)
  }
  /**
   * 把这个标签最新的一帧画到这一路的画布上：JPEG 先解码再画，第一次画好把画布交给画中画，之后新帧重画同一块画布。
   * 解码是异步的：解码期间又来了新帧、或这一路停了，旧的解码结果丢掉。解不出只记日志，画布保持上一帧。
   */
  function paintChrome(mount: ChromeViewMount) {
    const frame = chromeView.get(mount.tabId)?.frame
    if (mount.stopped || !frame || frame === mount.drawn) return
    const drawing = {}
    mount.drawing = drawing
    const image = new Image()
    image.onload = () => {
      if (mount.stopped || mount.drawing !== drawing) return
      mount.drawing = undefined
      const width = image.naturalWidth || frame.width, height = image.naturalHeight || frame.height
      mount.canvas.width = width; mount.canvas.height = height
      const context = mount.canvas.getContext('2d')
      if (!context) return
      context.drawImage(image, 0, 0, width, height)
      mount.drawn = frame
      if (!mount.painted) { mount.painted = true; mount.onPicture(mount.canvas) }
    }
    image.onerror = () => {
      if (mount.stopped || mount.drawing !== drawing) return
      mount.drawing = undefined
      logger.warn('[react:browser-runtime] chrome preview decode failed', { tabId: mount.tabId })
    }
    image.src = frame.dataUrl
  }
  /**
   * 画中画的 Chrome 画面源：本轮经调试器做过会改页面的动作、拿到过帧的 Chrome 标签，每个一张卡片。
   * 订阅时同步推一次当前整组，之后有变化整组推；卡片不受内置浏览器面板的压掉规则影响（不实现 suppressedTabs）。
   */
  const chromeViewSource: AgentViewSource = {
    watch(sessionId, listener) {
      let listeners = chromeWatchers.get(sessionId)
      if (!listeners) chromeWatchers.set(sessionId, listeners = new Set())
      listeners.add(listener)
      const cards = chromeCards(sessionId)
      if (!chromeSignatures.has(sessionId)) chromeSignatures.set(sessionId, chromeSignatureOf(cards))
      listener(cards)
      return () => {
        const current = chromeWatchers.get(sessionId)
        if (!current?.delete(listener) || current.size) return
        chromeWatchers.delete(sessionId); chromeSignatures.delete(sessionId)
      }
    },
  }
  lifetime.add(store.subscribe(() => scheduleRefresh()))
  lifetime.add(() => cancelRefresh())
  lifetime.add(() => cancelSyncGeometry())
  function canMoveSession(oldId: string, newId: string) { return !lifetime.disposed && !executions.has(oldId) && !executions.has(newId) }
  function markUserActivated(id: string) {
    const tab = store.getState().tabs.get(id), guest = guests.get(id)
    if (guest) guest.userActivated = true
    if (tab?.fromSnapshot) patch(id, { fromSnapshot: undefined })
    if (tab?.webContentsId) void services.guest.markUserActivated?.(tab.webContentsId).catch(() => {})
  }
  return {
    store, closeTab, showPanel, syncGeometry, scheduleSyncGeometry, viewSource, chromeViewSource,
    attachUI(id: string, handler: (action: string) => void) { ui.set(id, handler); return () => { if (ui.get(id) === handler) ui.delete(id) } },
    blockTab(id: string, blocked: boolean) {
      if (blocked) modalTabs.add(id); else modalTabs.delete(id)
      syncGeometry()
      if (!blocked && deferredDownloadFinished.delete(id) && store.getState().tabs.get(id)?.pendingDownloadId) closeTab(id)
    },
    flushNavigation() { for (const guest of guests.values()) guest.flushNavigation() },
    focus(id: string) { try { guests.get(id)?.frame.focus() } catch {} },
    navigate(id: string, url: string) {
      const tab = store.getState().tabs.get(id)
      if (!tab || !isAllowedBrowserTabUrl(url) || lifetime.disposed) return false
      deferredDownloadFinished.delete(id)
      markUserActivated(id)
      markUserNavigation(id); patch(id, { url, fromSnapshot: undefined, pendingDownloadId: undefined, ...(tab.failure?.description === 'unsupported_protocol' ? { failure: undefined } : {}), ...(url !== tab.url ? { title: '', faviconUrl: null } : {}) })
      const guest = guests.get(id)
      if (guest) { guest.nextVisit = 'typed'; if (!tab.webContentsId) guest.pendingUrl = url; else { try { void guest.frame.loadURL(url).catch(() => {}) } catch { patch(id, { failure: { code: 'renderer', description: 'guest_unavailable' } }) } } } else createGuest(store.getState().tabs.get(id)!)
      return true
    },
    failAddress(id: string, url: string) { patch(id, { failure: { code: 'setup', description: 'unsupported_protocol', url } }) },
    action(id: string, action: 'back' | 'forward' | 'stop' | 'reloadIgnoringCache') {
      const guest = guests.get(id); if (!guest) return
      try { if (action !== 'stop') markUserActivated(id); markUserNavigation(id); if (action === 'back' && guest.frame.canGoBack()) guest.frame.goBack(); else if (action === 'forward' && guest.frame.canGoForward()) guest.frame.goForward(); else if (action === 'stop') guest.frame.stop(); else if (action === 'reloadIgnoringCache') { guest.nextVisit = 'reload'; guest.frame.reloadIgnoringCache() } } catch { patch(id, { failure: { code: 'renderer', description: 'guest_unavailable' } }) }
    },
    find(id: string, query: string | null, advance = false, forward = true) {
      const guest = guests.get(id); if (!guest) return
      const previous = store.getState().tabs.get(id)?.find
      patch(id, { find: query === null ? undefined : { query, matches: 0, ordinal: 0, requestId: 0 } })
      try { if (!query) guest.frame.stopFindInPage('clearSelection'); else { const requestId = guest.frame.findInPage(query, { findNext: !advance || previous?.query !== query, forward }); const find = store.getState().tabs.get(id)?.find; if (find) patch(id, { find: { ...find, requestId: Math.max(requestId, find.requestId) } }) } } catch {}
    },
    openUserTab(sessionId: string, url = BROWSER_BLANK_URL, snapshot?: Partial<BrowserTab>) { return openTab(sessionId, undefined, url, true, snapshot) },
    attachShortcuts(handler: NonNullable<typeof shortcut>) { shortcut = handler; return () => { if (shortcut === handler) shortcut = undefined } },
    /** 双面板只登记每个标签的落点；Guest 始终留在原资源层，不能 reparent。 */
    registerHost(id: string, element: HTMLElement) {
      hosts.set(id, element); syncGeometry()
      return () => { if (hosts.get(id) === element) { hosts.delete(id); syncGeometry() } }
    },
    manageLayout(managed: boolean) { layoutManaged = managed; syncGeometry() },
    blockInteraction(blocked: boolean) { interactionBlocked = blocked; syncGeometry() },
    reload(id: string) { clearTimeout(recovery.get(id)?.timer); recovery.delete(id); markUserActivated(id); markUserNavigation(id); const guest = guests.get(id); if (guest) guest.nextVisit = 'reload'; const tab = store.getState().tabs.get(id); if (!tab) return; if (guest && !tab.failure) guest.frame.reload(); else { removeGuest(id); patch(id, { webContentsId: undefined, generation: tab.generation + 1, failure: undefined, recovering: false, fromSnapshot: undefined }); createGuest(store.getState().tabs.get(id)!) } },
    canMoveSession,
    moveSession(oldId: string, newId: string) {
      if (lifetime.disposed || oldId === newId) return
      // 取消只丢结果，已发出的命令仍会执行；必须等实际 settle 才能改 Guest 所有权。
      if (!canMoveSession(oldId, newId)) throw new Error('browser_execution_in_progress')
      const state = store.getState(), tabs = new Map(state.tabs), active = new Map(state.active), panels = new Set(state.panels)
      for (const tab of tabs.values()) if (tab.sessionId === oldId) {
        // 保留 Guest/标签身份，但旧轮次的调试控制不能越过会话接替边界。
        detachDebugger(tab)
        tabs.set(tab.id, { ...tab, sessionId: newId, turnId: undefined })
      }
      if (active.has(oldId)) { active.set(newId, active.get(oldId)!); active.delete(oldId) }
      if (panels.delete(oldId)) panels.add(newId)
      if (cancelled.has(oldId)) cancelled.add(newId)
      // Chrome 卡片跟到新会话（照内置浏览器）
      const chromeTabs = chromeTabInfo.get(oldId)
      if (chromeTabs) { chromeTabInfo.delete(oldId); chromeTabInfo.set(newId, chromeTabs) }
      setChromeView(chromeViewMoved(chromeView, oldId, newId))
      const pending = pendingShows.get(oldId)
      if (pending !== undefined) { pendingShows.delete(oldId); pendingShows.set(newId, pending) }
      store.setState({ tabs, active, panels }); wake(); syncGeometry()
    },
    closeAgentTabs(sessionId: string) {
      if (lifetime.disposed) return
      for (const tab of [...store.getState().tabs.values()]) if (tab.sessionId === sessionId && tab.openedBy === 'agent') closeTab(tab.id)
    },
    // 只有用户此刻提交的新输入才解除横幅取消；App 代发与宿主取队列不能解除。
    clearCancelled(sessionId: string) {
      if (lifetime.disposed || !cancelled.delete(sessionId)) return
      // 新输入解除 FtAi 侧闸门后，同步清掉扩展本轮的取消标记；自动续轮和工具重试不走这里。
      void services.chrome.resumeControl?.({ conversationId: sessionId }).catch(error => logger.warn('[react:browser-runtime] chrome resume failed', { sessionId, error }))
    },
    select: selectTab,
    /** 用户点画中画要转到某个标签时通知（右栏据此展开），返回取消订阅。agent 要求显示时也走这里。 */
    onRevealRequest(listener: (tabId: string) => void) { revealListeners.add(listener); return () => { revealListeners.delete(listener) } },
    /** agent 要求收起某个标签时通知（右栏正显示它就收起），返回取消订阅。 */
    onHideRequest(listener: (tabId: string) => void) { hideListeners.add(listener); return () => { hideListeners.delete(listener) } },
    showPending,
    setLayer(element: HTMLElement) { if (lifetime.disposed || layer === element) return; if (layer) throw new Error('browser_layer_reparent_rejected'); layer = element; refreshReady(); for (const tab of store.getState().tabs.values()) createGuest(tab) },
    setHost(element: HTMLElement | null, visible: boolean) { anchor = element; shown = visible; syncGeometry() },
    async syncLabels() { if (!lifetime.disposed) { await services.guest.setContextMenuLabels(browserContextMenuLabels(host.t)); await services.guest.setDialogLabels(browserDialogLabels(host.t)) } },
    connect(attach: (executor: BrowserToolExecutor) => () => void) {
      if (connected || lifetime.disposed) return
      connected = true; onReady = attach
      lifetime.add(services.chrome.onControlCancelled(({ conversationId }) => {
        if (lifetime.disposed) return
        cancelled.add(conversationId)
        // 用户在 Chrome 调试横幅上点了「取消」：这个对话的 Chrome 卡片立刻消失
        setChromeView(chromeViewWithout(chromeView, record => record.sessionId === conversationId))
      }))
      if (services.guest.onDownloadEvent) {
        lifetime.add(services.guest.onDownloadEvent(raw => {
          const event = parseBrowserDownloadEvent(raw)
          if (!event || lifetime.disposed) return
          const { downloadId, status } = event.download
          if (status !== 'completed' && status !== 'cancelled' && status !== 'failed') return
          for (const tab of [...store.getState().tabs.values()]) {
            if (tab.pendingDownloadId !== downloadId) continue
            if (modalTabs.has(tab.id)) deferredDownloadFinished.add(tab.id); else closeTab(tab.id)
          }
        }))
      }
      lifetime.add(services.guest.onGuestEvent(raw => {
        const event = parseBrowserGuestEvent(raw)
        if (!event || lifetime.disposed) return
        let tab = [...store.getState().tabs.values()].find(tab => tab.webContentsId === event.guestWebContentsId)
        if (!tab && event.type === 'download-navigation' && event.tabId) {
          const candidate = store.getState().tabs.get(event.tabId)
          // 首次导航直接转下载时 dom-ready 不会触发，允许按 tabId 兜底命中尚未拿到 webContentsId 的当前代 Guest。
          if (candidate && (!candidate.webContentsId || candidate.webContentsId === event.guestWebContentsId)) tab = candidate
        }
        const guest = tab ? guests.get(tab.id) : undefined
        if (!tab || !guest) return
        if (event.type === 'download-navigation') {
          // 同样在等下载结束的占位标签随时会关，不能指望用户从它那里看下载列表，不算。
          const hasOtherBrowserTab = [...store.getState().tabs.values()].some(other => other.id !== tab.id && other.sessionId === tab.sessionId && !other.pendingDownloadId)
          const outcome = resolveBrowserDownloadNavigation({
            tabUrl: tab.url,
            downloadUrl: event.downloadUrl,
            committedUrl: event.committedUrl,
            committedTitle: event.committedTitle,
            previousCommitted: guest.committed,
            activeDownloadId: event.activeDownloadId,
            hasOtherBrowserTab,
          })
          if (outcome.action === 'close') { closeTab(tab.id); return }
          // 首次导航就变成下载时不会有 dom-ready，在这里登记句柄：标签还留着，之后在地址栏输入的网址要能加载。
          if (!tab.webContentsId) bindGuest(guest, event.guestWebContentsId)
          // 变成下载的不是标签此刻要去的地址：用户已经改输了别的网址，接着去那里。
          if (outcome.action === 'keep' && !outcome.matchedNavigation) { loadPendingUrl(guest); return }
          // 标签要去的地址就是这次下载，等待中的同一地址不再加载，否则会再下一遍。
          guest.pendingUrl = undefined; guest.nextVisit = null
          if (outcome.action === 'defer-close') patch(tab.id, { pendingDownloadId: outcome.downloadId, loading: false, userNavigationPending: false })
          else if (outcome.action === 'restore') {
            deferredDownloadFinished.delete(tab.id)
            patch(tab.id, {
              url: outcome.url,
              title: outcome.title,
              faviconUrl: outcome.faviconUrl,
              loading: false,
              userNavigationPending: false,
              pendingDownloadId: undefined,
            })
          } else if (tab.userNavigationPending) patch(tab.id, { userNavigationPending: false })
        }
        else if (event.type === 'agent-capture-surface') patch(tab.id, { captureSurface: event.size ?? undefined })
        else if (event.type === 'shortcut') { if (['focus-address', 'find', 'find-next', 'find-previous', 'escape', 'back', 'forward', 'reload-ignoring-cache', 'stop'].includes(event.action)) ui.get(tab.id)?.(event.action); else shortcut?.(event.action as TabShortcut | 'reload', tab.id) }
        else if (event.type === 'page-unresponsive') { patch(tab.id, { failure: { code: 'renderer', description: 'renderer_unresponsive' } }); removeGuest(tab.id) }
        else if (event.type === 'open-url') openTab(tab.sessionId, tab.turnId, event.url, event.activate, { openerId: tab.id, openedBy: tab.openedBy, userSiteOrigin: tab.openedBy === 'agent' ? undefined : siteOriginOf(event.url) ?? undefined })
        else if (event.type === 'agent-pointer' && tab.turnId) { pointView(tab, event.x, event.y, event.phase === 'click'); const cursor = guest.cursor; cursor.style.transform = `translate(${event.x}px,${event.y}px)`; cursor.classList.remove('is-idle'); cursor.classList.add('is-active'); if (event.phase === 'click') { cursor.classList.remove('is-click'); void cursor.offsetWidth; cursor.classList.add('is-click') }; clearTimeout(guest.idleTimer); guest.idleTimer = setTimeout(() => { if (store.getState().tabs.get(tab.id)?.turnId && cursor.classList.contains('is-active')) cursor.classList.replace('is-active', 'is-idle') }, AGENT_CURSOR_STYLE.idleAfterMs) }
      }))
      void (async () => {
        const labels = await services.guest.setContextMenuLabels(browserContextMenuLabels(host.t))
        if (lifetime.disposed) return
        if (!labels) throw new Error('browser_context_menu_labels_invalid')
        await services.guest.setDialogLabels(browserDialogLabels(host.t))
        if (lifetime.disposed) return
        const config = await services.guest.getGuestConfig()
        if (lifetime.disposed) return
        if (!config.partition.startsWith('persist:ftai-browser-')) throw new Error('browser_partition_invalid')
        partition = config.partition; refreshReady()
        for (const tab of store.getState().tabs.values()) createGuest(tab)
      })().catch(error => { if (!lifetime.disposed) logger.warn('[react:browser-runtime] initialization failed', error) })
    },
    reconcile() {
      for (const [id, turn] of [...usedChrome]) if (!host.available(id)) endChrome(id, turn)
      // 归档仅阻断新执行；撤销窗口结束由会话操作关闭 Agent 标签，用户标签继续保留。
      for (const tab of [...store.getState().tabs.values()]) if (!isFeatureKey(tab.sessionId) && !host.retained(tab.sessionId)) closeTab(tab.id)
    },
    dispose() {
      if (lifetime.disposed) return
      attached?.(); attached = undefined; reset(); lifetime.dispose()
      for (const id of [...viewMounts.keys()]) releaseViewMounts(id)
      for (const mounts of [...chromeMounts.values()]) for (const mount of [...mounts]) stopChromeMount(mount)
      chromeWatchers.clear(); chromeSignatures.clear()
      viewTabs.clear(); viewWatchers.clear(); viewSignatures.clear(); shownListeners.clear(); lastVisible.clear(); pendingShows.clear(); awaitingShow.clear(); hideListeners.clear()
      for (const pending of pendingVisible.values()) clearTimeout(pending.timer); pendingVisible.clear()
      for (const tab of store.getState().tabs.values()) removeGuest(tab.id)
      for (const item of recovery.values()) clearTimeout(item.timer); recovery.clear();
      waiters.clear(); executions.clear(); hosts.clear(); ui.clear(); modalTabs.clear(); deferredDownloadFinished.clear(); pendingCreates.clear(); anchor = layer = null; partition = undefined
      store.setState({ ready: false, tabs: new Map(), active: new Map(), panels: new Set() })
    },
  }
}
export type ReactBrowser = ReturnType<typeof createBrowser>
