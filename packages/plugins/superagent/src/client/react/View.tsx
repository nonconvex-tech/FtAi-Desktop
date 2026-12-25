/**
 * 主动助理页：主面板分两列，左列是工单列表（按「新进展 / 处理中 / 已完成」分段），右列是选中工单的详情；没选时右列是首页
 * （模式、来源卡片、回看卡片与日志）。应用左栏照常是导航与会话，不放工单。
 * 有会话的工单，详情就是首页侧栏里那条普通对话，两边看的是同一份状态（输入、运行、已读）：对话开头一张开场白卡片，输入框上方的状态卡里
 * 在做时是执行模型的待办清单，等用户处理时是「处理结果」，回复选项跟在最后一条回复下面。建议还没有会话：开场白卡片列出「我会这样做」，底部给「执行」「忽略」。
 * 都按宿主推来的状态画；状态还没到时画读取中的样子。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Notice, SearchInput, SegmentedControl,
  StatusDot, Tooltip, TooltipContent, TooltipTrigger, useFeatureActions, useMessages, useShellNotice, useWindowFocus, useWorkspace,
} from '@ftai/plugin-sdk/app'
import { SessionChat, SessionStatusMark, SidebarRow, SidebarSectionButton } from '@ftai/plugin-sdk-internal/app'
import { IconCheck, IconChevronDown, IconCircleCheck, IconDots, IconSettings, IconX } from '@tabler/icons-react'
import type { Mode, SetupView, TicketAction, TicketView } from '../../types.ts'
import { FEATURE_ID, SourcesGroup, useSettingsEditor } from './Settings.tsx'
import { activityLog, groupOf, localize, RemoteFailure, SECTIONS, selectedTicket, sourceLabel, ticketSections, visibleTickets, type Bindings, type HostPort, type LogEntry, type Runtime } from './runtime.ts'

const MODES: readonly Mode[] = ['observe', 'auto']
/** 输入框上方状态卡里的一行，几何与字号照应用的状态行（28px、12px 字）。 */
const STATUS_ROW = 'flex h-7 shrink-0 items-center gap-2 px-3'

/** 工单的操作；行、详情的「⋯」、建议底部与结束分隔线共用。有没合并的改动时宿主不直接结束，
 * 弹确认说明会一并删除，确认后连改动一起结束。`dialog` 要画在菜单外面：菜单选完就卸载。 */
function useTicketActions(ticket: TicketView, host: HostPort, messages: MessageScope) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  async function run(action: TicketAction) {
    setBusy(true)
    try {
      await host.ticketAction(ticket.id, action)
      setConfirming(false)
    } catch (error) {
      if (error instanceof RemoteFailure && error.details?.reason === 'unapplied') { setConfirming(true); return }
      showNotice('error', t(error instanceof RemoteFailure && error.details?.reason === 'paused' ? 'ticket.pauseHint' : 'ticket.actionFailed'))
    } finally {
      setBusy(false)
    }
  }
  const dialog = <Dialog open={confirming} onOpenChange={open => { if (!open && !busy) setConfirming(false) }}>
    <DialogContent size="sm">
      <DialogHeader>
        <DialogTitle>{t('ticket.discardTitle', { title: ticket.title })}</DialogTitle>
        <DialogDescription>{t('ticket.discardHint')}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={() => setConfirming(false)}>{t('actions.cancel')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { void run('discard') }}>{t('ticket.terminate')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  return { busy, run, dialog }
}

/** 「来源 · 在哪 · 谁」：列表行的悬停提示；私聊的会话名就是对方，只写人。 */
function originLine(ticket: TicketView, setup: SetupView | undefined, m: ReturnType<typeof useMessages>): string {
  const origin = ticket.origin
  if (!origin) return ''
  const where = origin.git?.ref ?? (origin.title !== origin.author ? origin.title : '')
  return [sourceLabel(origin.source, setup, m), where, origin.author].filter(Boolean).join(' · ')
}

/**
 * 列表的一行：只有标题和一个标记，点了选中。有会话的沿用侧栏会话行的标记（在做时转圈、有新进展没看时蓝点、待审批、出错），
 * 其余不画：状态已经写在段标题上。悬停给「来源 · 在哪 · 谁」；开着的右键能「结束」。
 */
function TicketRow({ ticket, active, select, host, setup, messages }: { ticket: TicketView; active: boolean; select: () => void; host: HostPort; setup: SetupView; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t } = m
  const { busy, run, dialog } = useTicketActions(ticket, host, messages)
  const button = <TooltipTrigger asChild>
    <SidebarRow active={active} overflow="none" onClick={select}>
      <span className="min-w-0 flex-1 truncate">{ticket.title}</span>
      {ticket.sessionId && <SessionStatusMark sessionId={ticket.sessionId} />}
    </SidebarRow>
  </TooltipTrigger>
  const tip = <TooltipContent side="right" className="max-w-72">{originLine(ticket, setup, m) || ticket.title}</TooltipContent>
  if (groupOf(ticket.status) === 'ended') return <Tooltip>{button}{tip}</Tooltip>
  return <><Tooltip>
    <ContextMenu>
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-32">
        <ContextMenuItem variant="destructive" disabled={busy} onSelect={() => { void run('terminate') }}>{t('ticket.terminate')}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {tip}
  </Tooltip>{dialog}</>
}

/** 一个图标按钮：带 tooltip 与可访问名称。 */
function IconButton({ label, children, ...props }: { label: string; children: ReactNode } & ComponentPropsWithoutRef<'button'>) {
  return <Tooltip><TooltipTrigger asChild>
    <Button variant="ghost" size="icon-sm" aria-label={label} {...props}>{children}</Button>
  </TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
}

/**
 * 左列：头部是搜索与设置（标题在应用顶栏里）；下面按段列出，段标题能点着折叠，收着时后面写件数，「已完成」默认收着（只列最近 50 件）。
 * 没有内容的段不画；搜索时各段强制展开。一件都没有时只一行「暂无事项」。
 */
function TicketList({ runtime, state, messages }: { runtime: Runtime; state: Bindings; messages: MessageScope }) {
  const { t, n } = useMessages(messages)
  const actions = useFeatureActions(FEATURE_ID)
  const { host, snapshot, closed, search } = state
  const selected = selectedTicket(state)
  const all = host && snapshot ? snapshot.tickets : []
  const sections = ticketSections(visibleTickets(all, search))
  const searching = !!search.trim()
  return <nav className="flex h-full w-72 shrink-0 flex-col border-e border-border" aria-label={t('page.title')}>
    <div className="flex items-center gap-1 px-3 pt-3 pb-2">
      <SearchInput variant="surface" size="sm" containerClassName="min-w-0 flex-1" aria-label={t('search.label')} placeholder={t('search.placeholder')} value={search} onValueChange={runtime.setSearch} />
      <IconButton label={t('actions.settings')} onClick={() => { actions.openSettings() }}><IconSettings /></IconButton>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
      {host && snapshot && !all.length && <p className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('list.empty')}</p>}
      {all.length > 0 && searching && SECTIONS.every(section => !sections[section].length) && <p className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('search.empty')}</p>}
      {host && snapshot && SECTIONS.map(section => {
        const items = sections[section]
        if (!items.length) return null
        const open = searching || !closed[section]
        return <section key={section} className="pt-1">
          {/* 整行是折叠按钮，收着时箭头转向右（同侧栏的分组标题）；搜索时强制展开 */}
          <SidebarSectionButton aria-expanded={open} onClick={() => { if (!searching) runtime.toggleSection(section) }}>
            <span className="min-w-0 truncate">{t(`list.sections.${section}`)}</span>
            {!open && <span className="tabular-nums">{n(items.length)}</span>}
            <IconChevronDown className={`size-3.5 shrink-0 ${open ? '' : '-rotate-90'}`} aria-hidden />
          </SidebarSectionButton>
          {open && <div className="flex flex-col gap-px">{items.map(ticket => <TicketRow key={ticket.id} ticket={ticket} active={selected?.id === ticket.id} select={() => runtime.select(ticket.id)} host={host} setup={snapshot.setup} messages={messages} />)}</div>}
        </section>
      })}
    </div>
  </nav>
}

/** 详情的头部：标题，「⋯」里是结束（开着的）或恢复（已结束的），「✕」回到首页。 */
function DetailHeader({ ticket, runtime, host, messages }: { ticket: TicketView; runtime: Runtime; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { busy, run, dialog } = useTicketActions(ticket, host, messages)
  const ended = groupOf(ticket.status) === 'ended'
  return <div className="flex h-11 shrink-0 items-center gap-1 px-4">
    <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{ticket.title}</h2>
    <DropdownMenu>
      <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={t('ticket.more')}><IconDots /></Button>
      </DropdownMenuTrigger></TooltipTrigger><TooltipContent>{t('ticket.more')}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end" className="min-w-32">
        {ended
          ? <DropdownMenuItem disabled={busy} onSelect={() => { void run('restore') }}>{t('ticket.restore')}</DropdownMenuItem>
          : <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => { void run('terminate') }}>{t('ticket.terminate')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    <IconButton label={t('ticket.back')} onClick={() => runtime.select(null)}><IconX /></IconButton>
    {dialog}
  </div>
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

/**
 * 开场白卡片：评估用助理口吻写的一两句（谁、在哪、什么事与打算），最后一行灰字「来源 · 时间」。不放原文与链接：各来源能拿到的原文形态不一。
 * `steps` 时列出评估写的「我会这样做」（建议、排队还没开工的）。对话长了随对话滚出画面，当前状态看输入框上方的状态卡。
 */
function OpeningCard({ ticket, setup, steps, messages }: { ticket: TicketView; setup: SetupView | undefined; steps: boolean; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t, d } = m
  const origin = ticket.origin
  const meta = origin ? [sourceLabel(origin.source, setup, m), d(origin.at, { dateStyle: 'short', timeStyle: 'short' })].join(' · ') : ''
  const plan = steps ? ticket.steps ?? [] : []
  return <div className="rounded-xl border border-border px-4 py-3">
    {ticket.judgment && <p className="whitespace-pre-wrap break-words text-chat">{ticket.judgment}</p>}
    {plan.length > 0 && <div className="mt-3">
      <p className="text-xs font-medium text-muted-foreground">{t('ticket.steps')}</p>
      <ol className="mt-1 list-decimal space-y-0.5 ps-5 text-chat">{plan.map(step => <li key={step}>{step}</li>)}</ol>
    </div>}
    {meta && <p className="mt-2 text-xs text-tertiary">{meta}</p>}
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
 * 等用户处理时输入框上方状态卡里的内容：一行「✓ 处理结果：第一条」，点开逐条列出。代替这一轮留下的待办清单。
 * 没有「处理结果」时调用方不传，状态卡照常显示待办。
 */
function DoneStatus({ ticket, messages }: { ticket: TicketView; messages: MessageScope }) {
  const { t, n } = useMessages(messages)
  const [expanded, setExpanded] = useState(false)
  const done = ticket.done ?? []
  return <section aria-label={t('ticket.doneTitle')} className="flex min-h-0 flex-col overflow-y-auto overscroll-contain">
    <button type="button" className={`${STATUS_ROW} focus-ring w-full rounded-md text-left`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <IconCircleCheck className="size-3.5 shrink-0 text-success" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="shrink-0 text-xs font-medium text-muted-foreground">{t('ticket.doneTitle')}</span>
        {!expanded && <span className="min-w-0 flex-1 truncate text-xs text-tertiary">{done[0]}</span>}
      </span>
      {done.length > 1 && <span className="shrink-0 text-xs tabular-nums text-tertiary">{n(done.length)}</span>}
      <IconChevronDown className={`size-3.5 shrink-0 text-tertiary ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
    </button>
    {expanded && <ul className="space-y-1 px-3 pb-2 text-xs text-muted-foreground">
      {done.map(item => <li key={item} className="flex gap-2"><IconCheck className="mt-0.5 size-3 shrink-0 text-success" aria-hidden="true" /><span className="min-w-0 break-words">{item}</span></li>)}
    </ul>}
  </section>
}

/**
 * 中断标记后面的「继续」：上一轮没交回状态就停了（应用退出、被停止）的工单才有，点了给会话发一条继续消息。暂停时灰掉。
 */
function ResumeLink({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { busy, run } = useTicketActions(ticket, host, messages)
  const paused = !setup?.running
  return <button type="button" className="font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50" disabled={busy || paused}
    title={paused ? t('ticket.pauseHint') : undefined} onClick={() => { void run('resume') }}>{t('ticket.resume')}</button>
}

/**
 * 工单会话：应用画的会话（`view.session` 托管的那条），开头是开场白卡片。在做时输入框上方是执行模型的待办清单（应用画）；
 * 等用户处理时换成「处理结果」，回复选项跟在最后一条回复下面。中断了的在最后的中断标记后面给「继续」；已结束的在最后画结束分隔线。
 */
function TicketChat({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const resumable = !!ticket.interrupted && (ticket.status === 'blocked' || ticket.status === 'waiting' || ticket.status === 'ready')
  const needsMe = groupOf(ticket.status) === 'needsMe'
  return <div className="min-h-0 flex-1"><SessionChat header={<div className="pb-6 pt-2"><OpeningCard ticket={ticket} setup={setup} steps={false} messages={messages} /></div>}
    interruptedAction={resumable ? <ResumeLink ticket={ticket} host={host} setup={setup} messages={messages} /> : undefined}
    status={needsMe && ticket.done?.length ? <DoneStatus ticket={ticket} messages={messages} /> : undefined}
    replyFooter={needsMe && ticket.options?.length ? <ReplyOptions ticket={ticket} host={host} messages={messages} /> : undefined}
    footer={groupOf(ticket.status) === 'ended' ? <EndedDivider ticket={ticket} host={host} messages={messages} /> : undefined} /></div>
}

/**
 * 还没有会话的工单：建议（只观察模式下评估记下的）与排队中的。开场白卡片列出「我会这样做」，用户只凭它和标题决定；
 * 底部在输入框的位置给「执行」「忽略」（排队的写排队中或已暂停）。点了「执行」，会话建好后自己换成对话。结束了的建议在卡片下画结束分隔线。
 */
function TicketPane({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { busy, run } = useTicketActions(ticket, host, messages)
  const suggested = ticket.status === 'suggested'
  const queued = ticket.status === 'queued'
  const paused = !setup?.running
  // react-chat-workspace 给出对话列宽变量，卡片与底栏和有会话的工单对齐
  return <div className="react-chat-workspace flex min-h-0 flex-1 flex-col">
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="react-chat-content pb-6 pt-2">
      <OpeningCard ticket={ticket} setup={setup} steps messages={messages} />
      {groupOf(ticket.status) === 'ended' && <EndedDivider ticket={ticket} host={host} messages={messages} />}
    </div></div>
    {(suggested || queued) && <div className="react-chat-content shrink-0 py-3">
      <div className="flex min-h-14 flex-wrap items-center gap-2 rounded-2xl border border-border bg-card px-4 py-2.5">
        {suggested && <>
          <Button disabled={busy || paused} onClick={() => { void run('accept') }}>{t('ticket.accept')}</Button>
          <Button variant="outline" disabled={busy} onClick={() => { void run('dismiss') }}>{t('ticket.dismiss')}</Button>
        </>}
        {(queued || paused) && <p role="status" className="text-sm text-muted-foreground">{t(paused ? 'ticket.pauseHint' : 'status.queued')}</p>}
      </div>
    </div>}
  </div>
}

/** 日志的一行：时间、圆点（上下连成线）与一句话；事能点，点了选中它。 */
function LogRow({ entry, today, first, last, runtime, messages }: { entry: LogEntry; today: boolean; first: boolean; last: boolean; runtime: Runtime; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t, n, d } = m
  const line = (hidden: boolean) => <span className={`w-px flex-1 bg-border ${hidden ? 'invisible' : ''}`} />
  const body = <>
    <time className="w-12 shrink-0 text-xs tabular-nums text-tertiary" dateTime={new Date(entry.at).toISOString()}>{d(entry.at, today ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric' })}</time>
    <span aria-hidden="true" className="flex shrink-0 flex-col items-center gap-1 self-stretch">{line(first)}<StatusDot tone={entry.kind === 'ticket' ? 'success' : 'neutral'} />{line(last)}</span>
  </>
  const row = 'flex h-9 w-full items-center gap-3 text-base'
  if (entry.kind === 'ticket') return <li><button type="button" className={`focus-ring group rounded-md text-left ${row}`} onClick={() => runtime.select(entry.id, true)}>
    {body}<span className="min-w-0 truncate group-hover:text-primary">{entry.text}</span>
  </button></li>
  const text = entry.kind === 'started' ? t('home.log.started', { name: entry.feed.id === 'git' ? t('settings.git') : localize(entry.feed.name, m.locale()) })
    : entry.picked > 0 ? t('home.log.readPicked', { read: n(entry.read), picked: n(entry.picked) }, entry.picked) : t('home.log.read', { read: n(entry.read) }, entry.read)
  return <li className={row}>{body}<span className="min-w-0 truncate text-muted-foreground">{text}</span></li>
}

/** 首页下半的日志：做过什么，分「今天」「之前」；一条都没有时只写「暂无消息」。眼下没有要处理的时，最上面写一行，没有时间：它是现在的状态，不是记录。没有按钮，要用户处理的在左列里。 */
function ActivityLog({ tickets, setup, runtime, messages }: { tickets: readonly TicketView[]; setup: SetupView; runtime: Runtime; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const entries = activityLog(tickets, setup, Date.now())
  const midnight = new Date().setHours(0, 0, 0, 0)
  const groups = [
    { key: 'today', items: entries.filter(entry => entry.at >= midnight) },
    { key: 'earlier', items: entries.filter(entry => entry.at < midnight) },
  ].filter(group => group.items.length)
  return <div className="space-y-5 pt-2">
    {setup.idle && <p className="flex h-9 items-center text-base text-muted-foreground">{t('home.log.idle')}</p>}
    {!setup.idle && !groups.length && <section><h2 className="text-xs text-tertiary">{t('home.log.today')}</h2><p className="flex h-9 items-center text-sm text-muted-foreground">{t('home.log.empty')}</p></section>}
    {groups.map(({ key, items }) => <section key={key}>
      <h2 className="pb-1 text-xs text-tertiary">{t(`home.log.${key}`)}</h2>
      <ol>{items.map((entry, index) => <LogRow key={entry.kind === 'ticket' ? entry.id : entry.kind === 'started' ? `started:${entry.feed.id}` : 'read'}
        entry={entry} today={key === 'today'} first={index === 0} last={index === items.length - 1} runtime={runtime} messages={messages} />)}</ol>
    </section>)}
  </div>
}

/**
 * 首页（没选工单时的主列）：标题、模式、来源卡片、回看卡片与日志，第一次打开与平常是同一套。标题只说有没有在留意，
 * 不写有几件事要处理：那些在左列里，首页不重复、不催。
 * 回看卡片在开着来源、宿主说该问（第一次使用，或应用关了一段时间）时出现，点哪个按钮都消失。
 */
function Home({ runtime, host, messages }: { runtime: Runtime; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const editor = useSettingsEditor(runtime, messages)
  const { snapshot } = editor
  const setup = snapshot?.setup
  const call = (work: Promise<unknown>) => { work.catch(() => { showNotice('error', t('settings.saveFailed')) }) }
  return <main className="h-full min-h-0 overflow-y-auto">
    <div className="mx-auto w-full max-w-2xl space-y-6 px-6 py-12">
      {/* 状态还没推来时不知道开没开来源，模式先空着、标题写功能名，来源位置画骨架（失败时给「重试」） */}
      <h1 className="text-2xl font-semibold">{setup ? t(setup.running ? 'home.watching' : 'home.choose') : t('page.title')}</h1>
      {setup && <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl label={t('settings.mode')} value={setup.mode} equalWidth options={MODES.map(mode => ({ value: mode, label: t(`settings.modes.${mode}`) }))}
          onValueChange={mode => call(host.setMode(mode))} />
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t(`home.modeHints.${setup.mode}`)}</p>
      </div>}
      <SourcesGroup editor={editor} cards messages={messages} />
      {setup?.running && setup.lookback && <Notice tone="info" title={t(`home.lookbackTitle.${setup.lookback}`)} action={<div className="flex gap-2">
        <Button size="sm" onClick={() => call(host.lookback(true))}>{t('home.lookbackGo')}</Button>
        <Button size="sm" variant="outline" onClick={() => call(host.lookback(false))}>{t('home.lookbackSkip')}</Button>
      </div>} />}
      {setup && <ActivityLog tickets={snapshot.tickets} setup={setup} runtime={runtime} messages={messages} />}
    </div>
  </main>
}

/** 页面：左列工单列表，右列是选中工单的详情（头部 + 会话或建议），没选时是首页。 */
export function createView(runtime: Runtime, messages: MessageScope) {
  return function SuperagentView() {
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    useEffect(() => runtime.mountView(), [])
    const { host, snapshot } = state
    if (!host) return null
    const ticket = snapshot ? selectedTicket(state) : null
    // 按工单重挂：换一件时各处的局部状态（展开、选中的选项、忙）都从头来
    const detail = ticket && <div key={ticket.id} className="flex min-h-0 flex-1 flex-col">
      <DetailHeader ticket={ticket} runtime={runtime} host={host} messages={messages} />
      {ticket.sessionId && ticket.status !== 'queued'
        ? <TicketChat ticket={ticket} host={host} setup={snapshot?.setup} messages={messages} />
        : <TicketPane ticket={ticket} host={host} setup={snapshot?.setup} messages={messages} />}
    </div>
    return <div className="flex h-full min-h-0">
      <TicketList runtime={runtime} state={state} messages={messages} />
      <div className="flex min-w-0 flex-1 flex-col">{detail || <Home runtime={runtime} host={host} messages={messages} />}</div>
    </div>
  }
}

/**
 * 系统通知：挂在全局浮层里，页面没开也在。工单的进展一律不通知，只在列表里显示；只有添加来源、等用户填令牌时提醒。
 */
export function createNotifier(runtime: Runtime, messages: MessageScope) {
  return function SuperagentNotifier() {
    const { t } = useMessages(messages)
    const actions = useFeatureActions(FEATURE_ID)
    const { snapshot } = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    // 令牌弹框只在发起的对话里显示：用户此刻不在看那个对话时提醒一次，点开就到
    const { sessionId } = useWorkspace()
    const focused = useWindowFocus()
    const asked = useRef(new Set<string>())
    useEffect(() => {
      for (const request of snapshot?.tokenRequests ?? []) {
        if (asked.current.has(request.id)) continue
        asked.current.add(request.id)
        if (!focused || sessionId !== request.sessionId) void actions.notify({ title: t('notify.token'), body: request.name, onClick: () => { void actions.openSession(request.sessionId) } })
      }
    }, [snapshot, actions, t, sessionId, focused])
    return null
  }
}
