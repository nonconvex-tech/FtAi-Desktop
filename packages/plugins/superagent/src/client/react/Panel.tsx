/**
 * 右侧面板：平时是「活动」（正在处理的与等用户决定的事项，底部折着「已处理」）与「自定义」（模式、来源与说明）两个标签；
 * 打开一个事项时换成它的进度、来源与项目。
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { Button, ChatSummaryRow, ChatSummarySection, ColResizeHandle, EmptyState, Notice, openExternal, preferences, SearchInput, SegmentedControl, Spinner, StatusDot, Textarea, Tooltip, TooltipContent, TooltipTrigger, useColResize, useFeatureActions, useMessages, useShellNotice } from '@ftai/plugin-sdk/app'
import { SidebarRow, SidebarSectionButton, useMessageFeedOffers } from '@ftai/plugin-sdk-internal/app'
import { IconArrowLeft, IconArrowsDiagonalMinimize2, IconChevronRight, IconFolder, IconSearch, IconSettings } from '@tabler/icons-react'
import type { SetupView, TicketView } from '../../types.ts'
import { IconButton } from './IconButton.tsx'
import { ModeSwitch } from './ModeSwitch.tsx'
import { FEATURE_ID, sourceIcon, SourcesGroup, useSettingsEditor } from './Settings.tsx'
import { activity, CHAT_RESERVE, firstOf, PANEL_MIN, panelDrag, RemoteFailure, sourceLabel, sourcePlace, type Bindings, type DayGroup, type HostPort, type Runtime, type Tab, yearOf } from './runtime.ts'

const TABS: readonly Tab[] = ['activity', 'custom']
/** 说明的长度上限，同宿主一半的 MEMORY_MAX。 */
const INSTRUCTIONS_MAX = 10_000

type Scope = ReturnType<typeof useMessages>

/** 悬停时显示补充信息。触发区域只有文字那么宽，提示才会正对文字，不会落到行尾的空白处。 */
function Hint({ text, children }: { text: string; children: ReactNode }) {
  return <Tooltip><TooltipTrigger asChild><span className="block w-fit max-w-full">{children}</span></TooltipTrigger><TooltipContent side="top" className="whitespace-pre-line">{text}</TooltipContent></Tooltip>
}

/** 副标题：在做时是正在做的一步，排队时写排队中，停下时是助理写的一句现状；都没有时按状态写。 */
function subtitle(ticket: TicketView, t: Scope['t']): string {
  if (ticket.status === 'running') return ticket.step ?? t('status.running')
  if (ticket.status === 'queued') return t('status.queued')
  return ticket.interrupted ? t('status.interrupted') : ticket.subtitle ?? t(`status.${ticket.status}`)
}

/** 日期标题：今天、昨天，再早的写月日。 */
function dayLabel(day: number, { t, d }: Scope): string {
  const today = new Date().setHours(0, 0, 0, 0)
  if (day === today) return t('panel.today')
  if (day === new Date(new Date(today).setDate(new Date(today).getDate() - 1)).getTime()) return t('panel.yesterday')
  return d(day, { ...yearOf(day), month: 'long', day: 'numeric' })
}

/** 按日期列出的事项：标题、小一号的副标题，在做时行尾转圈；时间在悬停时显示。 */
function Days({ groups, runtime, m }: { groups: DayGroup[]; runtime: Runtime; m: Scope }) {
  return <>{groups.map(({ day, tickets }) => <section key={day}>
    <h3 className="px-2.5 pb-1 pt-4 text-xs text-tertiary">{dayLabel(day, m)}</h3>
    <div className="flex flex-col gap-px">{tickets.map(ticket => <SidebarRow key={ticket.id} multiline overflow="none" onClick={() => runtime.select(ticket.id)}>
      <span className="min-w-0 flex-1">
        <Hint text={m.d(ticket.activeAt, { dateStyle: 'medium', timeStyle: 'short' })}><span className="block truncate">{ticket.title}</span></Hint>
        <span className="block truncate text-xs text-tertiary">{subtitle(ticket, m.t)}</span>
      </span>
      {ticket.status === 'running' && <Spinner size="sm" className="mt-1 text-tertiary" />}
    </SidebarRow>)}</div>
  </section>)}</>
}

/** 列表一次画多少件（产品约束）。 */
const PAGE = 50

const total = (groups: readonly DayGroup[]): number => groups.reduce((sum, group) => sum + group.tickets.length, 0)

/** 分批画的事项：先画最近的 {@link PAGE} 件，滑到底部附近接着画下一批。一次画几千行要等大半秒。 */
function Paged({ groups, runtime, m, scroller }: { groups: DayGroup[]; runtime: Runtime; m: Scope; scroller: RefObject<HTMLElement | null> }) {
  const [count, setCount] = useState(PAGE)
  const end = useRef<HTMLDivElement>(null)
  const more = total(groups) > count
  // 每画一批重新观察一次：还没铺满时底部一直可见，不会再触发
  useEffect(() => {
    if (!more || !end.current) return
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setCount(count + PAGE) }, { root: scroller.current, rootMargin: '240px 0px' })
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [more, count, scroller])
  return <>
    <Days groups={firstOf(groups, count)} runtime={runtime} m={m} />
    {more && <div ref={end} aria-hidden="true" className="h-px" />}
  </>
}

/** 「活动」：按最后一次互动的日期排；「已处理」收在底部，点开后在原位按日期列出，搜索时直接展开。 */
function Activity({ state, search, runtime, messages, scroller }: { state: Bindings; search: string; runtime: Runtime; messages: MessageScope; scroller: RefObject<HTMLElement | null> }) {
  const m = useMessages(messages)
  const { t, n } = m
  const [unfolded, setUnfolded] = useState(false)
  // 换了搜索词从头看起
  useEffect(() => { scroller.current?.scrollTo(0, 0) }, [search, scroller])
  const { snapshot } = state
  if (!snapshot) return null
  const searching = !!search.trim()
  const { open, handled } = activity(snapshot.tickets, search, Date.now())
  if (searching && !open.length && !handled.length) return <EmptyState title={t('search.empty')} />
  const expanded = searching || unfolded, count = total(handled)
  return <>
    {open.length > 0 ? <Paged key={search} groups={open} runtime={runtime} m={m} scroller={scroller} /> : !searching && <p className="py-8 text-center text-sm text-muted-foreground">{t('panel.empty')}</p>}
    {handled.length > 0 && <div className="pt-4">
      {!searching && <SidebarSectionButton aria-expanded={expanded} onClick={() => setUnfolded(!unfolded)}>
        <span className="text-xs font-normal">{t('panel.handled', { count: n(count) }, count)}</span>
        <IconChevronRight className={`size-3.5 shrink-0 ${expanded ? 'rotate-90' : ''}`} aria-hidden="true" />
      </SidebarSectionButton>}
      {expanded && <Paged key={search} groups={handled} runtime={runtime} m={m} scroller={scroller} />}
    </div>}
  </>
}

/**
 * 说明：一份纯文本，点进去直接改，点到别处保存。编辑期间告诉宿主，助理不会同时改；没在编辑时跟着推来的内容走。
 * 保存失败时草稿留着，再点进去、离开就重试。
 */
function Instructions({ value, host, messages }: { value: string; host: HostPort; messages: MessageScope }) {
  const { t, n } = useMessages(messages)
  const { showNotice } = useShellNotice()
  // null 是没在改
  const [draft, setDraft] = useState<string | null>(null)
  const latest = useRef({ draft, value, told: 0 })
  latest.current.draft = draft
  latest.current.value = value
  const tell = () => { latest.current.told = Date.now(); host.editingInstructions(true).catch(() => {}) }
  async function finish(text: string | null) {
    try {
      if (text !== null && text !== latest.current.value) await host.saveInstructions(text)
      // 存着时用户又点进来接着改了的，不丢他的字
      setDraft(current => current === text ? null : current)
    } catch (error) {
      showNotice('error', error instanceof RemoteFailure && error.details?.reason === 'too-long' ? t('panel.tooLong', { max: n(INSTRUCTIONS_MAX) }) : t('settings.saveFailed'))
    } finally {
      host.editingInstructions(false).catch(() => {})
    }
  }
  // 编辑中直接离开页面时收不到失焦，卸下时补存
  const finishRef = useRef(finish)
  finishRef.current = finish
  useEffect(() => () => { if (latest.current.draft !== null) void finishRef.current(latest.current.draft) }, [])
  return <Textarea className="field-sizing-content min-h-24 resize-none" aria-label={t('panel.instructions')} placeholder={t('panel.instructionsPlaceholder')} value={draft ?? value}
    onFocus={() => { setDraft(current => current ?? value); tell() }}
    onChange={event => { setDraft(event.target.value); if (Date.now() - latest.current.told > 30_000) tell() }}
    onBlur={() => { void finish(latest.current.draft) }} />
}

/** 「自定义」：模式、来源与说明；和设置页改的是同一份。 */
function Custom({ runtime, host, state, messages }: { runtime: Runtime; host: HostPort; state: Bindings; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const editor = useSettingsEditor(runtime, messages)
  const setup = state.snapshot?.setup, chat = state.snapshot?.chat
  return <div className="space-y-6 px-1 pt-4">
    {setup && <section className="space-y-2">
      <h3 className="text-sm font-medium">{t('settings.mode')}</h3>
      <ModeSwitch mode={setup.mode} host={host} messages={messages} />
      <p className="text-xs text-muted-foreground">{t(`modeHints.${setup.mode}`)}</p>
    </section>}
    <SourcesGroup runtime={runtime} editor={editor} title={t('settings.sourcesGroup')} messages={messages} />
    {chat && <section className="space-y-2">
      <h3 className="text-sm font-medium">{t('panel.instructions')}</h3>
      {chat.memory === null ? <Notice tone="warning" title={t('chat.damaged')}><span className="break-all">{t('chat.damagedHint', { path: chat.damaged ?? '' })}</span></Notice>
        : <><Instructions value={chat.memory} host={host} messages={messages} /><p className="text-xs text-muted-foreground">{t('panel.instructionsHint')}</p></>}
    </section>}
  </div>
}

/** 一个事项的进度、来源与项目，来源有链接时可以点开。 */
function Details({ ticket, setup, messages }: { ticket: TicketView; setup: SetupView | undefined; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t, d } = m
  const time = (at: number) => d(at, { ...yearOf(at), month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const offers = useMessageFeedOffers()
  const { origin } = ticket, url = origin?.url
  // 还没停下时最后一行是正在做的一步，没有时间
  const steps: { key: string; text: string; at: number | null }[] = [
    ...(ticket.progress ?? []).map((item, index) => ({ key: String(index), ...item })),
    ...ticket.status === 'running' || ticket.status === 'queued' ? [{ key: 'now', text: subtitle(ticket, t), at: null }] : [],
  ]
  const name = origin ? sourceLabel(origin.source, setup, m) : t('ticket.byUser')
  return <>
    {steps.length > 0 && <ChatSummarySection title={t('panel.progress')}>
      <ol className="px-2 pt-1">{steps.map((step, index) => <li key={step.key} className="flex gap-2.5">
        <span aria-hidden="true" className="flex shrink-0 flex-col items-center pt-1.5"><StatusDot tone="neutral" />{index < steps.length - 1 && <span className="mt-1 w-px flex-1 bg-border" />}</span>
        <span className="min-w-0 pb-3 text-sm"><span className="block break-words">{step.text}</span>{step.at !== null && <time className="block text-xs text-tertiary" dateTime={new Date(step.at).toISOString()}>{time(step.at)}</time>}</span>
      </li>)}</ol>
    </ChatSummarySection>}
    {(origin || ticket.byUser) && <ChatSummarySection title={t('panel.origin')}>
      {origin ? <Hint text={url ? `${name}\n${url}` : name}><ChatSummaryRow icon={sourceIcon(origin.source, offers)} label={sourcePlace(origin, name)} onClick={url ? () => { void openExternal(url) } : undefined} /></Hint>
        : <p className="truncate px-2 py-1 text-sm">{name}</p>}
    </ChatSummarySection>}
    {ticket.repo && <ChatSummarySection title={t('panel.project')}><Hint text={ticket.repo}><ChatSummaryRow icon={IconFolder} label={ticket.repo.split(/[\\/]/).filter(Boolean).at(-1) ?? ticket.repo} /></Hint></ChatSummarySection>}
  </>
}

/** 面板宽度在偏好里的键。 */
export const PANEL_WIDTH_KEY = 'panel-width'

export function Panel({ runtime, state, host, ticket, messages }: { runtime: Runtime; state: Bindings; host: HostPort; ticket: TicketView | null; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { tab, wide } = state
  const actions = useFeatureActions(FEATURE_ID)
  // null 是没在搜索
  const [search, setSearch] = useState<string | null>(null)
  const aside = useRef<HTMLElement>(null), scroller = useRef<HTMLDivElement>(null)
  // 拖动中的样子只重画面板，松手才写进页面状态。拖到收起时也不卸下面板：手柄还接着指针，拖回来能重新展开
  const dragged = useRef<ReturnType<typeof panelDrag> | null>(null)
  const [drag, setDrag] = useState<ReturnType<typeof panelDrag> | null>(null)
  const page = () => aside.current?.parentElement?.clientWidth ?? 0
  const { startResize, resize, finishResize } = useColResize({
    width: () => aside.current?.offsetWidth ?? state.panelWidth,
    min: () => 0,
    max: page,
    onResize: width => { dragged.current = panelDrag(width, page()); setDrag(dragged.current) },
    onFinish: () => {
      const result = dragged.current
      if (result === null) return
      dragged.current = null
      setDrag(null)
      // 收起与铺满都不改记住的宽度，再打开或退出时回到原来的宽度
      if (result === 'closed') runtime.togglePanel()
      else if (result === 'full') runtime.setFull(true)
      else {
        runtime.setPanelWidth(result)
        preferences(FEATURE_ID).set(PANEL_WIDTH_KEY, result).catch(() => {})
      }
    },
  })
  const closed = drag === 'closed', full = drag === null ? state.full : drag === 'full'
  const style = full ? undefined : closed ? { width: 0 } : { width: typeof drag === 'number' ? drag : state.panelWidth, maxWidth: `min(100%, max(${PANEL_MIN}px, 100% - ${CHAT_RESERVE}px))` }
  return <aside ref={aside} aria-label={t('panel.label')} style={style}
    className={`flex shrink-0 flex-col border-border bg-background ${full ? 'absolute inset-0 z-40' : wide ? 'relative border-s' : 'absolute inset-y-0 end-0 z-40 border-s shadow-popover'}`}>
    {!state.full && <ColResizeHandle className="-left-px" tooltip={t('panel.resize')} onPointerDown={startResize} onPointerMove={resize} onPointerUp={finishResize} onPointerCancel={finishResize} />}
    <div className={closed ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
    <div className="flex h-11 shrink-0 items-center gap-1 px-3">
      {ticket ? <>
        <IconButton label={t('ticket.back')} onClick={() => runtime.select(null)}><IconArrowLeft /></IconButton>
        <h2 className="text-sm font-medium">{t('panel.details')}</h2>
      </> : <>
        <SegmentedControl label={t('panel.label')} role="tablist" value={tab} onValueChange={runtime.setTab} options={TABS.map(value => ({ value, label: t(`panel.${value}`) }))} />
        <span className="ms-auto flex items-center gap-1">
          {tab === 'activity' && <IconButton label={t('search.label')} aria-pressed={search !== null} onClick={() => setSearch(search === null ? '' : null)}><IconSearch /></IconButton>}
          <IconButton label={t('page.settings')} onClick={() => { actions.openSettings() }}><IconSettings /></IconButton>
        </span>
      </>}
      {state.full && <span className={ticket ? 'ms-auto' : ''}><IconButton label={t('panel.exitFull')} onClick={() => runtime.setFull(false)}><IconArrowsDiagonalMinimize2 /></IconButton></span>}
    </div>
    {!ticket && tab === 'activity' && search !== null && <div className="shrink-0 px-3 pb-1 pt-1">
      <SearchInput variant="surface" size="sm" autoFocus aria-label={t('search.label')} placeholder={t('search.placeholder')} value={search} onValueChange={setSearch} />
    </div>}
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
      {ticket ? <Details ticket={ticket} setup={state.snapshot?.setup} messages={messages} />
        : tab === 'activity' ? <Activity state={state} search={search ?? ''} runtime={runtime} messages={messages} scroller={scroller} />
        : <Custom runtime={runtime} host={host} state={state} messages={messages} />}
    </div>
    </div>
  </aside>
}
