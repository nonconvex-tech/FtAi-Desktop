/**
 * 主动助理页，布局同已安排页：左栏是一个工单列表（不分组），主列是选中工单的会话。会话就是首页侧栏里那条普通对话，
 * 两边看的是同一份状态（输入、运行、已读），在哪边回复都一样。建议还没有会话：主列给评估写的打算与「执行」「不用了」。
 * 没选工单时主列是首页：总开关、模式、今天的统计、回看卡片与来源。都按宿主推来的状态画；功能关着时由应用画关闭的样子。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, FeaturePage, Notice, openExternal, SearchInput, SegmentedControl, SettingsGroup, StatusDot, Switch,
  Tooltip, TooltipContent, TooltipTrigger, useFeatureActions, useMessages, useOpenInApp, useShellNotice,
} from '@ftai/plugin-sdk/app'
import { SessionChat, SessionStatusMark } from '@ftai/plugin-sdk-internal/app'
import { IconCheck, IconChevronDown, IconSearch, IconSettings } from '@tabler/icons-react'
import type { Mode, SetupView, TicketAction, TicketView } from '../../types.ts'
import { FEATURE_ID, SettingsLoadState, SourcesGroup, useSettingsEditor } from './Settings.tsx'
import { groupOf, RemoteFailure, selectedTicket, sidebarList, sourceLabel, visibleTickets, type HostPort, type Runtime } from './runtime.ts'

const MODES: readonly Mode[] = ['observe', 'auto']
/**
 * 工单行，几何与配色同首页侧栏的会话行（侧栏行的 hover / 选中两档 scrim，见应用的 sidebar 变体）；聚焦用软环。
 * 行高与圆角不写在这里：行带 `data-size="sm"`，由应用样式表里主侧栏的行规则统一给（30px、10px 圆角）。
 */
const ROW_CLASS = 'sidebar-menu-button-motion focus-ring flex w-full items-center gap-2 overflow-hidden rounded-md px-2 text-left text-base leading-5 hover:bg-sidebar-row-fill hover:text-sidebar-accent-foreground active:bg-sidebar-row-fill-strong data-[active=true]:bg-sidebar-row-fill-strong data-[active=true]:text-sidebar-accent-foreground data-[active=true]:hover:bg-sidebar-row-fill-strong'
/**
 * 正文里的「来自」一行。
 * Git：评论或待办，与 Issue / MR 的链接（`项目#iid` / `项目!iid`），点了在内置浏览器打开；打不开时（当前视图没有右栏可用）交给系统浏览器。
 * 其他来源：来源名、会话名 · 发送人（私聊的会话名就是对方，只写人），有链接时同样能打开。
 */
function OriginSource({ origin, setup, messages }: { origin: NonNullable<TicketView['origin']>; setup: SetupView | undefined; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t } = m
  const openInApp = useOpenInApp()
  const chat = origin.title && origin.author && origin.title !== origin.author ? `${origin.title} · ${origin.author}` : origin.author || origin.title
  const { git, url } = origin
  const open = (href: string) => { void openInApp(href).catch(() => openExternal(href)) }
  if (origin.source !== 'git') return <p className="text-sm text-muted-foreground">
    {t('ticket.fromFeed', { source: sourceLabel(origin.source, setup, m), chat })}
    {url && <> <Button variant="link" size="xs" onClick={() => open(url)}>{t('ticket.openOriginal')}</Button></>}
  </p>
  return <p className="text-sm text-muted-foreground">
    {t('ticket.fromGit', { kind: t(`ticket.gitKinds.${git?.kind ?? 'todo'}`) })}
    {git && (url
      ? <Button variant="link" size="xs" onClick={() => open(url)}>{t(`ticket.gitTargets.${git.target}`)} {git.ref}</Button>
      : <span className="text-foreground">{t(`ticket.gitTargets.${git.target}`)} {git.ref}</span>)}
  </p>
}

/** 工单的操作；行、建议面板与已结束的横条共用。结束不再确认：结束了也能恢复，分支上没应用的提交照旧保留。 */
function useTicketActions(ticket: TicketView, host: HostPort, messages: MessageScope) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [busy, setBusy] = useState(false)
  async function run(action: TicketAction) {
    setBusy(true)
    try {
      await host.ticketAction(ticket.id, action)
    } catch (error) {
      showNotice('error', t(error instanceof RemoteFailure && error.details?.reason === 'paused' ? 'ticket.pauseHint' : 'ticket.actionFailed'))
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

/** 「来源 · 在哪 · 谁」：左栏行的悬停提示；私聊的会话名就是对方，只写人。 */
function originLine(ticket: TicketView, setup: SetupView | undefined, m: ReturnType<typeof useMessages>): string {
  const origin = ticket.origin
  if (!origin) return ''
  const where = origin.git?.ref ?? (origin.title !== origin.author ? origin.title : '')
  return [sourceLabel(origin.source, setup, m), where, origin.author].filter(Boolean).join(' · ')
}

/**
 * 左栏的一行：只有标题，点了选中。行尾是带颜色的圆点（悬停读出状态名）：建议绿、等你处理（要你回答、已就绪、卡住了）蓝、
 * 排队与暂停灰；执行中沿用侧栏会话行的标记（转圈、待审批等），已结束的不画。
 * 悬停给「来源 · 在哪 · 谁」；开着的右键能「结束」。
 */
function TicketRow({ ticket, active, select, host, setup, messages }: { ticket: TicketView; active: boolean; select: () => void; host: HostPort; setup: SetupView; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t } = m
  const { busy, run } = useTicketActions(ticket, host, messages)
  const group = groupOf(ticket.status)
  const dot = (tone: 'info' | 'success' | 'neutral', label: string) =>
    <span className="flex size-4 shrink-0 items-center justify-center"><StatusDot tone={tone} label={label} /></span>
  const mark = ticket.status === 'queued' ? dot('neutral', t(setup.active ? 'status.queued' : 'ticket.paused'))
    : group === 'suggested' ? dot('success', t('status.suggested'))
    : group === 'needsMe' ? dot('info', t(`status.${ticket.status}`))
    : group === 'running' && ticket.sessionId ? <SessionStatusMark sessionId={ticket.sessionId} />
    : null
  const button = <TooltipTrigger asChild>
    <button type="button" data-sidebar="menu-button" data-size="sm" data-active={active} aria-current={active || undefined} className={ROW_CLASS} onClick={select}>
      <span className="min-w-0 flex-1 truncate">{ticket.title}</span>
      {mark}
    </button>
  </TooltipTrigger>
  const tip = <TooltipContent side="right" className="max-w-72">{originLine(ticket, setup, m) || ticket.title}</TooltipContent>
  if (group === 'ended') return <Tooltip>{button}{tip}</Tooltip>
  return <Tooltip>
    <ContextMenu>
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-32">
        <ContextMenuItem variant="destructive" disabled={busy} onSelect={() => { void run('terminate') }}>{t('ticket.terminate')}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {tip}
  </Tooltip>
}

/** 左栏头部的一个图标按钮：带 tooltip 与可访问名称。 */
function HeaderButton({ label, children, ...props }: { label: string; children: ReactNode } & ComponentPropsWithoutRef<'button'>) {
  return <Tooltip><TooltipTrigger asChild>
    <Button variant="ghost" size="icon-sm" className="window-no-drag" aria-label={label} {...props}>{children}</Button>
  </TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
}

/**
 * 页面的左栏（`view.context`）：头部是搜索与设置；下面一个列表（排序见 {@link sidebarList}），「已结束 N」折叠在最底下。
 * 空的时候只一行：总开关关着写「还没开启」，开着写「还没有要你处理的事」。
 */
export function createContextPane(runtime: Runtime, messages: MessageScope) {
  return function SuperagentContext() {
    const { t, n } = useMessages(messages)
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const { host, snapshot, endedOpen, search } = state
    const selected = selectedTicket(state)
    const actions = useFeatureActions(FEATURE_ID)
    const [searchOpen, setSearchOpen] = useState(!!search)
    const all = host && snapshot ? snapshot.tickets : []
    const { open, ended } = sidebarList(visibleTickets(all, search))
    const showEnded = endedOpen || !!search.trim()
    const renderRow = (ticket: TicketView) => host && snapshot && <TicketRow key={ticket.id} ticket={ticket} active={selected?.id === ticket.id} select={() => runtime.select(ticket.id)} host={host} setup={snapshot.setup} messages={messages} />
    return <aside className="window-drag-region flex h-full min-h-0 flex-col px-1 pb-1 text-sidebar-foreground" aria-label={t('page.title')}>
      <div className="px-1 pb-1">
        <div className="app-shell-context-header">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t('page.title')}</h2>
          <HeaderButton label={t('search.label')} aria-expanded={searchOpen} onClick={() => {
            // 收起搜索框时清掉搜索词，列表回到全部
            if (searchOpen) runtime.setSearch('')
            setSearchOpen(!searchOpen)
          }}><IconSearch /></HeaderButton>
          <HeaderButton label={t('actions.settings')} onClick={() => { actions.openSettings() }}><IconSettings /></HeaderButton>
        </div>
        {searchOpen && <SearchInput autoFocus variant="surface" size="sm" containerClassName="window-no-drag mb-1" aria-label={t('search.label')} placeholder={t('search.placeholder')} value={search} onValueChange={runtime.setSearch} />}
      </div>
      <div className="window-no-drag min-h-0 flex-1 overflow-y-auto px-1">
        {host && snapshot && !all.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">{t(snapshot.setup.active ? 'list.empty' : 'list.off')}</p>}
        {all.length > 0 && search.trim() && !open.length && !ended.length && <p className="px-2 py-2 text-xs text-muted-foreground">{t('search.empty')}</p>}
        <div className="flex flex-col gap-px">{open.map(renderRow)}</div>
        {ended.length > 0 && <section className="pt-2">
          {/* 整行是折叠按钮，折叠时箭头转向右（同主侧栏的分组标题）。搜索时强制展开 */}
          <button type="button" className="app-shell-context-section-title focus-ring flex w-full items-center gap-1 rounded-md px-2 text-left text-base font-medium leading-5 text-tertiary" aria-expanded={showEnded} onClick={() => { if (!search.trim()) runtime.toggleEnded() }}>
            <span className="min-w-0 truncate">{t('list.ended')}</span>
            <IconChevronDown className={`size-3.5 shrink-0 ${showEnded ? '' : '-rotate-90'}`} aria-hidden />
          </button>
          {showEnded && <div className="flex flex-col gap-px pt-1">{ended.map(renderRow)}</div>}
        </section>}
      </div>
    </aside>
  }
}

/**
 * 已结束的工单在最后画一条分隔线，中间写「<原因> · <时间> · 恢复」：表示对话到这里结束。恢复后回到列表，不自动开工。
 */
function EndedDivider({ ticket, host, messages }: { ticket: TicketView; host: HostPort; messages: MessageScope }) {
  const { t, d } = useMessages(messages)
  const { busy, run } = useTicketActions(ticket, host, messages)
  const at = ticket.endedAt ?? ticket.updatedAt
  return <div className="mt-7 mb-2 flex items-center gap-3 text-sm text-muted-foreground">
    <span aria-hidden="true" className="h-px flex-1 bg-border" />
    <span>{t('ticket.endedLine', { reason: t(`ticket.endReasons.${ticket.status}`), time: d(at, { dateStyle: 'short', timeStyle: 'short' }) })}</span>
    <span aria-hidden="true">·</span>
    <button type="button" className="font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50" disabled={busy} onClick={() => { void run('restore') }}>{t('ticket.restore')}</button>
    <span aria-hidden="true" className="h-px flex-1 bg-border" />
  </div>
}

/** 起因正文超过这么多行或字时先折叠。 */
const ORIGIN_FOLD_LINES = 4
const ORIGIN_FOLD_CHARS = 240

/**
 * 对话开头的工单摘要：评估写的打算（会做什么、为什么），下面引出起因消息（谁 · 来源 · 在哪 · 时间，与正文）。
 * 工单说明是发给模型的，对话里不显示；没有它，用户只能凭标题猜这是什么事。正文长的先折叠，有链接的给「查看原文」。
 */
function TicketSummary({ ticket, setup, messages }: { ticket: TicketView; setup: SetupView | undefined; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t, d } = m
  const openInApp = useOpenInApp()
  const [open, setOpen] = useState(false)
  const origin = ticket.origin
  const text = origin?.text.trim() ?? ''
  const long = text.length > ORIGIN_FOLD_CHARS || text.split('\n').length > ORIGIN_FOLD_LINES
  const meta = origin ? [origin.author, sourceLabel(origin.source, setup, m), origin.git?.ref ?? (origin.title !== origin.author ? origin.title : ''), d(origin.at, { dateStyle: 'short', timeStyle: 'short' })].filter(Boolean).join(' · ') : ''
  const url = origin?.url
  return <div className="space-y-3 pb-6 pt-2">
    {ticket.judgment && <p className="whitespace-pre-wrap text-chat">{ticket.judgment}</p>}
    {origin && <blockquote className="border-l border-border pl-3 text-chat text-muted-foreground">
      <div className="mb-0.5 text-xs">{meta}</div>
      {text && <p className={'whitespace-pre-wrap break-words'+(long && !open ? ' line-clamp-4' : '')}>{text}</p>}
      {(long || url) && <div className="flex gap-3 text-xs">
        {long && <button type="button" className="text-primary hover:underline" onClick={() => setOpen(!open)}>{t(open ? 'ticket.collapse' : 'ticket.expand')}</button>}
        {url && <button type="button" className="text-primary hover:underline" onClick={() => { void openInApp(url).catch(() => openExternal(url)) }}>{t('ticket.openOriginal')}</button>}
      </div>}
    </blockquote>}
  </div>
}

/**
 * 回复下面的选项（模型交回状态时给的，推荐的在前）：点一行选中，同一行右边出现「确认」，确认后当作用户发了这一条，
 * 卡片随选项清掉而消失。也可以不点，直接在输入框里回复。换了一组选项时选中清空。
 */
function ReplyOptions({ ticket, host, messages }: { ticket: TicketView; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const options = ticket.options ?? []
  const [picked, setPicked] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const key = options.join('\n')
  useEffect(() => { setPicked(null) }, [key])
  async function confirm(index: number) {
    setBusy(true)
    try {
      await host.ticketAnswer(ticket.id, index)
    } catch {
      showNotice('error', t('ticket.actionFailed'))
    } finally {
      setBusy(false)
    }
  }
  return <div role="radiogroup" aria-label={t('ticket.optionsLabel')} className="mt-3 max-w-lg overflow-hidden rounded-xl border border-border bg-card text-sm">
    {options.map((option, index) => {
      const on = picked === index
      return <div key={option} className={'flex min-h-10 items-center gap-2.5 px-3.5 py-1.5'+(index ? ' border-t border-border' : '')+(on ? ' bg-primary/5' : '')}>
        <button type="button" role="radio" aria-checked={on} className="flex min-w-0 flex-1 items-center gap-2.5 py-0.5 text-left" onClick={() => setPicked(index)}>
          <span aria-hidden="true" className={'flex size-4.5 flex-none items-center justify-center rounded-full text-xs tabular-nums '+(on ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground')}>
            {on ? <IconCheck className="size-3" /> : index + 1}
          </span>
          <span className={'min-w-0 flex-1 break-words'+(on ? ' font-medium' : '')}>{option}</span>
        </button>
        {on ? <Button size="xs" disabled={busy} onClick={() => { void confirm(index) }}>{t('ticket.confirm')}</Button>
          : index === 0 && <span className="text-xs text-muted-foreground">{t('ticket.recommended')}</span>}
      </div>
    })}
  </div>
}

/**
 * 中断标记后面的「继续」：上一轮没交回状态就停了（应用退出、被停止）的工单才有，点了给会话发一条继续消息。暂停时灰掉。
 */
function ResumeLink({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { busy, run } = useTicketActions(ticket, host, messages)
  const paused = !setup?.active
  return <button type="button" className="font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50" disabled={busy || paused}
    title={paused ? t('ticket.pauseHint') : undefined} onClick={() => { void run('resume') }}>{t('ticket.resume')}</button>
}

/**
 * 工单会话：应用画的会话（`view.session` 托管的那条）。出处不另起一行：开头的工单摘要里有（谁 · 来源 · 在哪 · 时间与正文）。
 * 中断了的在最后的中断标记后面给「继续」；交回状态时给了选项的，画在最后一条回复下面；已结束的在最后画结束分隔线。
 */
function TicketChat({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const resumable = !!ticket.interrupted && (ticket.status === 'blocked' || ticket.status === 'waiting' || ticket.status === 'ready')
  return <div className="flex h-full min-h-0 flex-col">
    <div className="min-h-0 flex-1"><SessionChat header={<TicketSummary ticket={ticket} setup={setup} messages={messages} />}
      interruptedAction={resumable ? <ResumeLink ticket={ticket} host={host} setup={setup} messages={messages} /> : undefined}
      replyFooter={ticket.options?.length && groupOf(ticket.status) === 'needsMe' ? <ReplyOptions ticket={ticket} host={host} messages={messages} /> : undefined}
      footer={groupOf(ticket.status) === 'ended' ? <EndedDivider ticket={ticket} host={host} messages={messages} /> : undefined} /></div>
  </div>
}

/**
 * 选中的工单还没有会话时的主列：建议（只观察模式下评估记下的）给评估写的打算与「执行」「不用了」，用户只凭这一句和标题决定；
 * 点了「执行」，会话建好后主列自己换成对话。结束了的建议在最后画结束分隔线，可以恢复。
 */
function TicketPane({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const { t, d } = useMessages(messages)
  const { busy, run } = useTicketActions(ticket, host, messages)
  const suggested = ticket.status === 'suggested'
  const queued = ticket.status === 'queued'
  const paused = !setup?.active
  return <div className="flex h-full min-h-0 flex-col">
    <div className="min-h-0 flex-1">
      <FeaturePage title={ticket.title} description={ticket.origin ? d(ticket.origin.at, { dateStyle: 'short', timeStyle: 'short' }) : undefined}>
        <div className="space-y-4">
          {ticket.origin && <OriginSource origin={ticket.origin} setup={setup} messages={messages} />}
          {ticket.judgment && <p className="whitespace-pre-wrap text-sm">{ticket.judgment}</p>}
          {(queued || (suggested && paused)) && <p role="status" className="text-sm text-muted-foreground">
            {t(paused ? 'ticket.pauseHint' : 'status.queued')}
          </p>}
          {suggested && <div className="flex flex-wrap gap-2 pt-1">
            <Button disabled={busy || paused} onClick={() => { void run('accept') }}>{t('ticket.accept')}</Button>
            <Button variant="outline" disabled={busy} onClick={() => { void run('dismiss') }}>{t('ticket.dismiss')}</Button>
          </div>}
          {groupOf(ticket.status) === 'ended' && <EndedDivider ticket={ticket} host={host} messages={messages} />}
        </div>
      </FeaturePage>
    </div>
  </div>
}

/**
 * 首页（没选工单时的主列）：标题右边是总开关（默认关，关着什么都不读）；开着且今天读到过消息时多一行统计；模式两段切换，
 * 旁边一句话跟着选中的变；回看卡片；来源列表。模式与来源在总开关关着时照样能调。
 * 回看卡片只在总开关开着、列表里没有没结束的事、并且宿主说该问（打开时已有 24 小时以上没读过来源）时出现，点哪个按钮都消失。
 */
function Home({ runtime, host, messages }: { runtime: Runtime; host: HostPort; messages: MessageScope }) {
  const { t, n } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const editor = useSettingsEditor(runtime, messages)
  const { snapshot } = editor
  const setup = snapshot?.setup
  const call = (work: Promise<unknown>) => { work.catch(() => { showNotice('error', t('settings.saveFailed')) }) }
  // 状态还没推来：页头照常，来源卡片位置画骨架（失败时卡片里给「重试」）
  if (!setup) return <main className="h-full min-h-0 overflow-y-auto"><div className="mx-auto w-full max-w-2xl space-y-6 px-6 py-10">
    <div className="space-y-1"><h1 className="text-xl font-semibold">{t('page.title')}</h1><p className="text-sm text-muted-foreground">{t('main.description')}</p></div>
    <SettingsGroup><SettingsLoadState editor={editor} label={t('settings.sourcesLoadFailed')} messages={messages} /></SettingsGroup>
  </div></main>
  const pending = snapshot.tickets.some(ticket => groupOf(ticket.status) !== 'ended')
  return <main className="h-full min-h-0 overflow-y-auto">
    <div className="mx-auto w-full max-w-2xl space-y-6 px-6 py-10">
      <div className="space-y-1">
        <div className="flex items-center gap-3">
          <h1 className="min-w-0 flex-1 text-xl font-semibold">{t('page.title')}</h1>
          <Switch checked={setup.active} aria-label={t('home.switch')} onCheckedChange={on => call(host.setActive(on))} />
        </div>
        <p className="text-sm text-muted-foreground">{t('main.description')}</p>
        {setup.active && setup.today.read > 0 && <p className="text-sm text-muted-foreground">{t('home.stats', { read: n(setup.today.read), picked: n(setup.today.picked) }, setup.today.picked)}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl label={t('settings.mode')} value={setup.mode} equalWidth options={MODES.map(mode => ({ value: mode, label: t(`settings.modes.${mode}`) }))}
          onValueChange={mode => call(host.setMode(mode))} />
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t(`home.modeHints.${setup.mode}`)}</p>
      </div>
      {setup.active && setup.lookback && !pending && <Notice tone="info" title={t('home.lookbackTitle')} action={<div className="flex gap-2">
        <Button size="sm" onClick={() => call(host.lookback(true))}>{t('home.lookbackGo')}</Button>
        <Button size="sm" variant="outline" onClick={() => call(host.lookback(false))}>{t('home.lookbackSkip')}</Button>
      </div>} />}
      <SourcesGroup editor={editor} title={t('home.sources')} messages={messages} />
    </div>
  </main>
}

/** 页面的主列：选中工单的会话；还没有会话的工单给它的说明；没选时是首页。 */
export function createView(runtime: Runtime, messages: MessageScope) {
  return function SuperagentView() {
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    useEffect(() => runtime.mountView(), [])
    const { host, snapshot } = state
    const ticket = host && snapshot ? selectedTicket(state) : null
    if (host && ticket?.sessionId && ticket.status !== 'queued') return <TicketChat key={ticket.id} ticket={ticket} host={host} setup={snapshot?.setup} messages={messages} />
    if (host && ticket) return <TicketPane key={ticket.id} ticket={ticket} host={host} setup={snapshot?.setup} messages={messages} />
    return host ? <Home runtime={runtime} host={host} messages={messages} /> : null
  }
}

/**
 * 系统通知：挂在全局浮层里，页面没开也在。汇报时间比上一份状态新、且工单进了「待我处理」时通知一次；进展不通知。
 * 应用启动后的第一份状态只记下、不通知（之前的已经通知过或用户已经看过）。应用没开时不通知。点通知打开页面并选中这一件。
 */
export function createNotifier(runtime: Runtime, messages: MessageScope) {
  return function SuperagentNotifier() {
    const { t } = useMessages(messages)
    const actions = useFeatureActions(FEATURE_ID)
    const { snapshot } = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const seen = useRef<Map<string, number> | null>(null)
    useEffect(() => {
      if (!snapshot) return
      const known = seen.current, next = new Map<string, number>()
      for (const ticket of snapshot.tickets) {
        const at = ticket.reportedAt ?? 0
        next.set(ticket.id, at)
        if (known && at > (known.get(ticket.id) ?? 0) && groupOf(ticket.status) === 'needsMe') {
          void actions.notify({ title: t(`notify.${ticket.status}`), body: ticket.title, onClick: () => { actions.openView(); runtime.select(ticket.id, true) } })
        }
      }
      seen.current = next
    }, [snapshot, actions, t])
    return null
  }
}
