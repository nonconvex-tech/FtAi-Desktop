/**
 * 主动助理页：中间始终是主对话，右侧面板是「活动」与「自定义」（Panel.tsx），由顶栏的按钮开合。打开一个事项时，它的会话画在主对话下半部分的小窗里，
 * 面板换成这件事的进度与起因；小窗可以铺满。应用左栏照常是导航与会话。
 * 事项的会话就是首页侧栏里那条普通对话，两边看的是同一份状态（输入、运行、已读）：开头一张开场白卡片，等用户处理时输入框上方是「处理结果」，
 * 回复选项跟在最后一条回复下面。提议还没有会话：开场白卡片列出「我会这样做」，底部给「执行」「忽略」。
 * 都按宿主推来的状态画；状态还没到时画读取中的样子。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FeatureMarkdownBlock, MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, EmptyState, Notice, SegmentedControl, Skeleton, Spinner, Tooltip, TooltipContent, TooltipTrigger, useFeatureActions, useMessages, useShellNotice,
} from '@ftai/plugin-sdk/app'
import { IconButton as AppIconButton, SessionChat, useFillComposer } from '@ftai/plugin-sdk-internal/app'
import { IconArrowsDiagonal, IconArrowsDiagonalMinimize2, IconCheck, IconChevronDown, IconChevronRight, IconCircleCheck, IconListDetails, IconRadar, IconX } from '@tabler/icons-react'
import type { Mode, SetupView, TicketAction, TicketView } from '../../types.ts'
import { IconButton } from './IconButton.tsx'
import { Panel } from './Panel.tsx'
import { FEATURE_ID, SourcesGroup, useSettingsEditor } from './Settings.tsx'
import { panelShown, RemoteFailure, selectedTicket, sourceLabel, ticketSession, type Bindings, type HostPort, type Runtime } from './runtime.ts'

const MODES: readonly Mode[] = ['observe', 'auto']
/** 面板能与对话并排的最小页宽：面板 320px，对话列至少 560px（同应用的摘要卡片）。 */
const WIDE = 880
/** 输入框上方状态卡里的一行，几何与字号照应用的状态行（28px、12px 字）。 */
const STATUS_ROW = 'flex h-7 shrink-0 items-center gap-2 px-3'

/** 事项的操作：执行、忽略与继续。 */
function useTicketAction(ticket: TicketView, host: HostPort, messages: MessageScope) {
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

/**
 * 开场白卡片：评估用助理口吻写的一两句（谁、在哪、什么事与打算），最后一行灰字「来源 · 时间」。不放原文与链接：各来源能拿到的原文形态不一。
 * `steps` 时列出评估写的「我会这样做」（提议、排队还没开工的）。对话长了随对话滚出画面，当前状态看输入框上方的状态卡。
 */
function OpeningCard({ ticket, setup, steps, messages }: { ticket: TicketView; setup: SetupView | undefined; steps: boolean; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t, d } = m
  const origin = ticket.origin
  // 用户在主对话里交代的没有来源：写「你交代的」与交代的时间
  const from = origin ? { label: sourceLabel(origin.source, setup, m), at: origin.at } : ticket.byUser ? { label: t('ticket.byUser'), at: ticket.createdAt } : null
  const meta = from ? [from.label, d(from.at, { dateStyle: 'short', timeStyle: 'short' })].join(' · ') : ''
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
 * 回复下面的选项，工单与主对话共用（模型给的，推荐的在前）：点一行选中，同一行右边出现「确认」，确认后当作用户发了这一条，
 * 卡片随选项清掉而消失。也可以不点，直接在输入框里回复。换了一组选项时选中清空。
 */
function ReplyOptions({ options, answer, messages }: { options: readonly string[]; answer: (index: number) => Promise<void>; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [picked, setPicked] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const key = options.join('\n')
  useEffect(() => { setPicked(null) }, [key])
  async function confirm(index: number) {
    setBusy(true)
    try {
      await answer(index)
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
  const { busy, run } = useTicketAction(ticket, host, messages)
  const paused = !setup?.running && !ticket.byUser
  return <button type="button" className="font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50" disabled={busy || paused}
    title={paused ? t('ticket.pauseHint') : undefined} onClick={() => { void run('resume') }}>{t('ticket.resume')}</button>
}

/**
 * 事项的会话：应用画的对话，开头是开场白卡片。在做时输入框上方是执行模型的待办清单（应用画）；等用户处理时换成「处理结果」，
 * 回复选项跟在最后一条回复下面。中断了的在最后的中断标记后面给「继续」。收进「已处理」的照样能回复，回复就接着做。
 */
function TicketChat({ ticket, sessionId, host, setup, messages }: { ticket: TicketView; sessionId: string; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const stopped = ticket.status === 'blocked' || ticket.status === 'waiting' || ticket.status === 'ready'
  return <div className="min-h-0 flex-1"><SessionChat sessionId={sessionId} summary={false} header={<div className="pb-6 pt-2"><OpeningCard ticket={ticket} setup={setup} steps={false} messages={messages} /></div>}
    interruptedAction={stopped && ticket.interrupted ? <ResumeLink ticket={ticket} host={host} setup={setup} messages={messages} /> : undefined}
    status={stopped && ticket.done?.length ? <DoneStatus ticket={ticket} messages={messages} /> : undefined}
    replyFooter={stopped && ticket.options?.length ? <ReplyOptions options={ticket.options} answer={index => host.ticketAnswer(ticket.id, index)} messages={messages} /> : undefined} /></div>
}

/**
 * 还没有会话的事项：提议与排队中的。开场白卡片列出「我会这样做」，用户只凭它和标题决定；底部在输入框的位置给「执行」「忽略」
 * （排队的写排队中）。点了「执行」，会话建好后自己换成对话。忽略过的照样能执行。
 */
function TicketPane({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { busy, run } = useTicketAction(ticket, host, messages)
  const queued = ticket.status === 'queued'
  const paused = !setup?.running && !ticket.byUser
  // react-chat-workspace 给出对话列宽变量，卡片与底栏和有会话的事项对齐
  return <div className="react-chat-workspace flex min-h-0 flex-1 flex-col">
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="react-chat-content pb-6 pt-2">
      <OpeningCard ticket={ticket} setup={setup} steps messages={messages} />
    </div></div>
    <div className="react-chat-content shrink-0 py-3">
      <div className="flex min-h-14 flex-wrap items-center gap-2 rounded-2xl border border-border bg-card px-4 py-2.5">
        {!queued && <Button disabled={busy || paused} onClick={() => { void run('accept') }}>{t('ticket.accept')}</Button>}
        {ticket.status === 'suggested' && <Button variant="outline" disabled={busy} onClick={() => { void run('dismiss') }}>{t('ticket.dismiss')}</Button>}
        {(queued || paused) && <p role="status" className="text-sm text-muted-foreground">{t(paused ? 'ticket.pauseHint' : 'status.queued')}</p>}
      </div>
    </div>
  </div>
}

/**
 * 事项的小窗：盖在主对话的下半部分，点放大铺满，再点缩回；点窗外或「✕」关上。每次打开都从小窗开始。
 * 对话底部的渐隐按页面底色画，这里把它换成小窗的底色，深色下才不会露出一块更黑的。
 */
function TicketWindow({ ticket, runtime, state, host, messages }: { ticket: TicketView; runtime: Runtime; state: Bindings; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { enlarged } = state, setup = state.snapshot?.setup, sessionId = ticketSession(ticket)
  return <>
    <div className="absolute inset-0 z-30 bg-background/70" aria-hidden="true" onClick={() => runtime.select(null)} />
    <section role="dialog" aria-label={ticket.title} className={`popover-card absolute inset-x-3 bottom-3 z-30 [--background:var(--popover)] flex flex-col overflow-hidden rounded-2xl ${enlarged ? 'top-3' : 'h-[62%] min-h-80 max-h-[calc(100%-1.5rem)]'}`}>
      <header className="flex h-11 shrink-0 items-center gap-1 ps-4 pe-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{ticket.title}</h2>
        <IconButton label={t(enlarged ? 'ticket.shrink' : 'ticket.enlarge')} onClick={() => runtime.enlarge(!enlarged)}>{enlarged ? <IconArrowsDiagonalMinimize2 /> : <IconArrowsDiagonal />}</IconButton>
        <IconButton label={t('ticket.close')} onClick={() => runtime.select(null)}><IconX /></IconButton>
      </header>
      {sessionId ? <TicketChat ticket={ticket} sessionId={sessionId} host={host} setup={setup} messages={messages} />
        : <TicketPane ticket={ticket} host={host} setup={setup} messages={messages} />}
    </section>
  </>
}

/** 第一次使用：主对话中间请用户选来源，模式切换与来源卡片都在这里；输入框照常可用。 */
function ChooseSources({ runtime, host, setup, messages }: { runtime: Runtime; host: HostPort; setup: SetupView; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const editor = useSettingsEditor(runtime, messages)
  return <div className="space-y-5 pb-6 pt-[8vh]">
    <div className="space-y-1.5 text-center">
      <h2 className="text-xl font-semibold">{t('chat.choose')}</h2>
      <p className="text-sm text-muted-foreground">{t('chat.chooseHint')}</p>
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <SegmentedControl label={t('settings.mode')} value={setup.mode} equalWidth options={MODES.map(mode => ({ value: mode, label: t(`settings.modes.${mode}`) }))}
        onValueChange={mode => { host.setMode(mode).catch(() => { showNotice('error', t('settings.saveFailed')) }) }} />
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t(`modeHints.${setup.mode}`)}</p>
    </div>
    <SourcesGroup runtime={runtime} editor={editor} cards messages={messages} />
  </div>
}

/** 来源开着、还没聊过：先问要不要回看，回看时写正在做，看完没有事项也写明，其余时候说明在关注新消息。 */
function Welcome({ setup, host, messages }: { setup: SetupView; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { lookback, review } = setup, running = !lookback && review?.state === 'running'
  // 几种状态版式相同，换的时候图标与标题不跳动
  return <div role="status"><EmptyState tone="intro" className="justify-start pt-[20vh]"
    icon={running ? <Spinner size="md" className="size-7" /> : <IconRadar />}
    title={lookback ? t(`chat.lookback.${lookback}`) : review ? t(`chat.review.${review.state}.${review.kind}`) : t('chat.watching')}
    description={lookback ? t('chat.lookbackHint') : running ? undefined : review ? t('chat.watching') : t('chat.watchingHint')}
    action={lookback && <div className="flex gap-2"><LookbackButtons host={host} messages={messages} /></div>} /></div>
}

/** 回看提示的两个按钮；点哪个提示都消失。 */
function LookbackButtons({ host, messages }: { host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const answer = (go: boolean) => { host.lookback(go).catch(() => { showNotice('error', t('settings.saveFailed')) }) }
  return <>
    <Button size="sm" variant="outline" onClick={() => answer(false)}>{t('chat.lookbackSkip')}</Button>
    <Button size="sm" onClick={() => answer(true)}>{t('chat.lookbackGo')}</Button>
  </>
}

/** 聊过之后的回看提示、进展与结果，在输入框上方；没有要写的时为 null。 */
function lookbackStatus(setup: SetupView, host: HostPort, messages: MessageScope) {
  return setup.running && (setup.lookback || setup.review) ? <Lookback setup={setup} host={host} messages={messages} /> : undefined
}

function Lookback({ setup: { lookback, review }, host, messages }: { setup: SetupView; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const running = !lookback && review?.state === 'running'
  return <div role="status" className="flex min-h-10 flex-wrap items-center gap-2 py-1.5 ps-3.5 pe-2 text-sm">
    {running && <Spinner size="sm" className="text-tertiary" />}
    <span className="min-w-0 flex-1">{lookback ? t(`chat.lookback.${lookback}`) : review && t(`chat.review.${review.state}.${review.kind}`)}</span>
    {lookback ? <LookbackButtons host={host} messages={messages} />
      : !running && <Button size="sm" variant="outline" onClick={() => { host.lookback(false).catch(() => {}) }}>{t('chat.reviewDismiss')}</Button>}
  </div>
}

/**
 * 主对话：应用画的会话，始终只有一段。请宿主打开，工具挂好、会话 id 推来之前画骨架，所以输入框出现时一定能用。
 * 换了账户时 id 先变 null、再换成新账户的，这里随之重新打开。
 */
function MainChat({ runtime, host, state, messages }: { runtime: Runtime; host: HostPort; state: Bindings; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const chat = state.snapshot?.chat, setup = state.snapshot?.setup
  const ready = !!chat, sessionId = chat?.sessionId ?? null
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!ready || sessionId) return
    let current = true
    setFailed(false)
    host.openChat().catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [host, ready, sessionId, attempt])
  // 用户可能连着开几个来源：开了第一个不马上换掉选择来源的画面，离开页面再回来（重新挂载）或发出消息后才换
  const [chose, setChose] = useState<boolean | null>(null)
  if (setup && chose === null) setChose(!setup.running)
  const choosing = !!chat && !!setup && !chat.used && (!!chose || !setup.running)
  useEffect(() => { runtime.setChoosing(choosing) }, [runtime, choosing])
  // 会话 id 推来时应用的会话目录可能还没有它：填不进就隔一会儿再试
  const fill = useFillComposer(), { prefill } = state
  useEffect(() => {
    if (!sessionId || !prefill) return
    const attempt = () => {
      // 开发版会重放挂载的 effect，这时手里的是已经填过的：再填一遍，附件会报重复
      if (runtime.getSnapshot().prefill !== prefill) { clearInterval(timer); return }
      if (fill(sessionId, prefill.text, prefill.paths)) { clearInterval(timer); runtime.prefilled() }
    }
    const timer = setInterval(attempt, 200)
    attempt()
    return () => clearInterval(timer)
  }, [sessionId, prefill, fill, runtime])
  if (!chat || !setup || !sessionId) return <div className="react-chat-workspace min-h-0 flex-1"><div className="react-chat-content pt-2">
    {failed && chat ? <Notice tone="danger" title={t('chat.openFailed')} action={<Button size="sm" variant="ghost" onClick={() => setAttempt(value => value + 1)}>{t('actions.retry')}</Button>} />
      : state.retryWatch ? <Notice tone="danger" title={t('chat.openFailed')} action={<Button size="sm" variant="ghost" onClick={state.retryWatch}>{t('actions.retry')}</Button>} />
      : <div role="status" aria-label={t('chat.opening')} className="space-y-3"><Skeleton className="h-4 w-56" /><Skeleton className="h-4 w-80" /></div>}
  </div></div>
  return <div className="min-h-0 flex-1"><SessionChat key={sessionId} sessionId={sessionId} summary={false} timestamps
    header={choosing ? <ChooseSources runtime={runtime} host={host} setup={setup} messages={messages} /> : chat.used ? undefined : <Welcome setup={setup} host={host} messages={messages} />}
    status={chat.used ? lookbackStatus(setup, host, messages) : undefined}
    replyFooter={chat.options?.length ? <ReplyOptions options={chat.options} answer={index => host.chatAnswer(index)} messages={messages} /> : undefined} /></div>
}

/** 页面：主对话、打开着的事项的小窗与右侧面板。窄的时候面板盖在对话上。 */
export function createView(runtime: Runtime, messages: MessageScope) {
  return function SuperagentView() {
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const root = useRef<HTMLDivElement>(null)
    const { host, snapshot } = state
    useEffect(() => runtime.mountView(), [])
    useEffect(() => {
      const node = root.current
      if (!node) return
      // 隐藏时宽度是 0，不算窄
      const observer = new ResizeObserver(() => { if (node.offsetWidth > 0) runtime.setWide(node.offsetWidth >= WIDE) })
      observer.observe(node)
      return () => observer.disconnect()
    }, [host])
    const ticket = snapshot ? selectedTicket(state) : null, viewing = ticket?.id ?? null
    // 开着的事项有进展时不在主对话里重复，归档了的在看着期间放回来
    useEffect(() => {
      if (!host || !viewing) return
      runtime.watch(viewing)
      return () => runtime.watch(null)
    }, [host, viewing])
    if (!host) return null
    return <div ref={root} className="relative flex h-full min-h-0 overflow-hidden">
      {/* 面板铺满时对话只是被盖住，小窗里没发出的内容还在 */}
      <div className="relative flex min-w-0 flex-1 flex-col" {...state.full ? { inert: '' } : {}}>
        <div className="flex min-h-0 flex-1 flex-col" {...ticket ? { inert: '' } : {}}><MainChat runtime={runtime} host={host} state={state} messages={messages} /></div>
        {/* 按事项重挂：换一件时各处的局部状态（展开、选中的选项、忙）都从头来 */}
        {ticket && <TicketWindow key={ticket.id} ticket={ticket} runtime={runtime} state={state} host={host} messages={messages} />}
      </div>
      {panelShown(state) && <Panel runtime={runtime} state={state} host={host} ticket={ticket} messages={messages} />}
    </div>
  }
}

/** 顶栏右侧开合右侧面板的按钮，图标同普通对话的摘要开关。 */
export function createPanelToggle(runtime: Runtime, messages: MessageScope) {
  return function SuperagentPanelToggle() {
    const { t } = useMessages(messages)
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const shown = panelShown(state), label = t(shown ? 'panel.hide' : 'panel.show')
    if (!state.host) return null
    return <Tooltip><TooltipTrigger asChild>
      <AppIconButton aria-label={label} aria-pressed={shown} onClick={runtime.togglePanel}><IconListDetails /></AppIconButton>
    </TooltipTrigger><TooltipContent side="bottom">{label}</TooltipContent></Tooltip>
  }
}

/**
 * 助理在对话里提到一个事项时的链接（代码块语言名同宿主一半的 TICKET_BLOCK，内容是事项的 id），点了打开它；历史消息里也一直能点。
 */
export function createTicketBlock(runtime: Runtime, messages: MessageScope): FeatureMarkdownBlock<string> {
  function TicketLink({ data: id }: { data: string }) {
    const { t } = useMessages(messages)
    const actions = useFeatureActions(FEATURE_ID)
    const { snapshot } = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    if (!snapshot) return null
    const ticket = snapshot.tickets.find(item => item.id === id)
    if (!ticket) return <p className="text-sm text-muted-foreground">{t('ticket.gone')}</p>
    return <button type="button" className="focus-ring my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-left text-sm hover:bg-accent" onClick={() => { actions.openView(); runtime.select(id) }}>
      <span className="min-w-0 truncate">{ticket.title}</span><IconChevronRight className="size-3.5 shrink-0 text-tertiary" aria-hidden="true" />
    </button>
  }
  return {
    lang: 'superagent-ticket',
    parse: content => /^[\w-]{1,64}$/.test(content.trim()) ? content.trim() : null,
    component: TicketLink,
    plainText: id => runtime.getSnapshot().snapshot?.tickets.find(item => item.id === id)?.title ?? '',
  }
}
