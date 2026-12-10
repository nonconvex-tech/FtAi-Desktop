/**
 * 主动助理页，布局同已安排页：左栏是工单栏（按「在等谁」分组），主列是选中工单的会话。会话就是首页侧栏里那条普通对话，
 * 两边看的是同一份状态（输入、运行、已读），在哪边回复都一样。建议还没有会话：主列给评估写的打算与「执行」「忽略」。
 * 没选工单时主列只给一句空态；配置出问题时左栏顶部出一行提示。都按宿主推来的状态画；功能关着时由应用画关闭的样子。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, FeaturePage, Input, openExternal, Tooltip, TooltipContent, TooltipTrigger, useFeatureActions, useMessages, useOpenInApp, useShellNotice,
} from '@ftai/plugin-sdk/app'
import { SessionChat, SessionStatusMark } from '@ftai/plugin-sdk-internal/app'
import { IconAlertCircle, IconChevronDown, IconFilter, IconFilterFilled, IconRadar, IconSearch, IconSettings } from '@tabler/icons-react'
import type { Mode, SetupView, TicketAction, TicketView, UnappliedChanges } from '../../types.ts'
import { FEATURE_ID } from './Settings.tsx'
import { describeSetup, feedOn, groupOf, localize, selectedTicket, sourceFilters, sourceLabel, sourceReady, visibleTickets, type HostPort, type Runtime, type TicketFilter, type TicketGroup } from './runtime.ts'

const buttonClass = 'h-8 shrink-0 gap-2 px-3'
const MODES: readonly Mode[] = ['observe', 'auto']
/** 左栏分组的先后：待我处理、进行中、建议、已结束。 */
const GROUPS: readonly TicketGroup[] = ['needsMe', 'running', 'suggested', 'ended']
/**
 * 工单行，几何与配色同首页侧栏的会话行（侧栏行的 hover / 选中两档 scrim，见应用的 sidebar 变体）；聚焦用软环。
 * 行高与圆角不写在这里：行带 `data-size="sm"`，由应用样式表里主侧栏的行规则统一给（30px、10px 圆角）。
 * 商业插件的源码不在应用 Tailwind 的扫描范围内，只能用应用自己也用到的类，任意值类（如 `py-[5px]`）不会生成。
 */
const ROW_CLASS = 'sidebar-menu-button-motion soft-ring flex w-full items-center gap-2 overflow-hidden rounded-md px-2 text-left text-nav leading-5 outline-none hover:bg-sidebar-row-fill hover:text-sidebar-accent-foreground focus-visible:soft-ring-active active:bg-sidebar-row-fill-strong data-[active=true]:bg-sidebar-row-fill-strong data-[active=true]:text-sidebar-accent-foreground data-[active=true]:hover:bg-sidebar-row-fill-strong'

/** 卡片副标题：只有时间；来源、会话、人与 Issue / MR 在正文的「来自」一行。 */
function useOriginLine(ticket: TicketView, messages: MessageScope): string | null {
  const { t, d } = useMessages(messages)
  const { origin } = ticket
  if (!origin) return null
  return d(origin.at, { dateStyle: 'short', timeStyle: 'short' })
}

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
    {url && <> <button type="button" className="soft-ring rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:soft-ring-active" onClick={() => open(url)}>{t('ticket.openOriginal')}</button></>}
  </p>
  return <p className="text-sm text-muted-foreground">
    {t('ticket.fromGit', { kind: t(`ticket.gitKinds.${git?.kind ?? 'todo'}`) })}
    {git && (url
      ? <button type="button" className="soft-ring rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:soft-ring-active" onClick={() => open(url)}>{t(`ticket.gitTargets.${git.target}`)} {git.ref}</button>
      : <span className="text-foreground">{t(`ticket.gitTargets.${git.target}`)} {git.ref}</span>)}
  </p>
}

/** 工单的操作（执行、忽略、终止）与终止前的确认；行与建议面板共用。 */
function useTicketActions(ticket: TicketView, host: HostPort, messages: MessageScope) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<UnappliedChanges | null>(null)
  async function run(action: TicketAction) {
    setBusy(true)
    try {
      await host.ticketAction(ticket.id, action)
    } catch {
      showNotice('error', t('ticket.actionFailed'))
    } finally {
      setBusy(false)
    }
  }
  /** 终止会结束工单、删掉 worktree：工单分支上有没应用的提交或没提交的改动时先确认（分支会保留）。 */
  async function terminate() {
    const changes = await host.unappliedChanges(ticket.id).catch(() => null)
    if (changes && (changes.commits || changes.uncommitted)) setConfirm(changes)
    else await run('terminate')
  }
  return { busy, confirm, setConfirm, run, terminate }
}

function TerminateDialog({ confirm, busy, close, terminate, messages }: { confirm: UnappliedChanges | null; busy: boolean; close: () => void; terminate: () => void; messages: MessageScope }) {
  const { t, n } = useMessages(messages)
  const count = confirm ? confirm.commits + (confirm.uncommitted ? 1 : 0) : 0
  return <Dialog open={confirm !== null} onOpenChange={value => { if (!value) close() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t('ticket.terminateTitle')}</DialogTitle>
        {confirm && <DialogDescription>{t('ticket.terminateUnapplied', { branch: confirm.branch, count: n(count) }, count)}</DialogDescription>}
      </DialogHeader>
      <DialogFooter>
        <Button variant="ghost" onClick={close}>{t('actions.cancel')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { close(); terminate() }}>{t('ticket.terminate')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/**
 * 左栏的一行：点了选中，主列换成它的会话。行尾的状态标与首页侧栏这条会话的一致（运行中、待输入、未读等）。
 * 结束工单只有右键「终止」；已结束的没有菜单。
 */
function TicketRow({ ticket, active, select, host, setup, messages }: { ticket: TicketView; active: boolean; select: () => void; host: HostPort; setup: SetupView; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t } = m
  const { busy, confirm, setConfirm, run, terminate } = useTicketActions(ticket, host, messages)
  const origin = ticket.origin
  const line = origin ? t('context.rowLine', { status: t(`status.${ticket.status}`), source: sourceLabel(origin.source, setup, m), author: origin.author }) : t(`status.${ticket.status}`)
  // 单行同首页侧栏：行上只有标题（与会话的运行、未读标记）；被截断的标题与「状态 · 来源 · 发起人」放进悬停提示
  const button = <TooltipTrigger asChild>
    <button type="button" data-sidebar="menu-button" data-size="sm" data-active={active} aria-current={active || undefined} className={ROW_CLASS} onClick={select}>
      <span className="min-w-0 flex-1 truncate">{ticket.title}</span>
      {ticket.sessionId && <SessionStatusMark sessionId={ticket.sessionId} />}
    </button>
  </TooltipTrigger>
  const tip = <TooltipContent side="right" className="max-w-72">
    <span className="block break-words">{ticket.title}</span>
    <span className="mt-0.5 block opacity-70">{line}</span>
  </TooltipContent>
  if (groupOf(ticket.status) === 'ended') return <Tooltip>{button}{tip}</Tooltip>
  return <>
    <Tooltip>
      <ContextMenu>
        <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
        <ContextMenuContent className="min-w-32">
          {/* 破坏性操作：红字，悬停浅红底（同自选的「删除」） */}
          <ContextMenuItem className="text-destructive data-[highlighted]:bg-destructive/10 data-[highlighted]:text-destructive" disabled={busy} onSelect={() => { void terminate() }}>{t('ticket.terminate')}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {tip}
    </Tooltip>
    <TerminateDialog confirm={confirm} busy={busy} close={() => setConfirm(null)} terminate={() => { void run('terminate') }} messages={messages} />
  </>
}

/** 模式的快捷切换：左栏状态行与默认页共用，存的是设置页那一项（宿主推回新状态后两边一起变）。 */
function ModeMenu({ mode, host, messages }: { mode: Mode; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="xs" className="window-no-drag shrink-0 gap-0.5 text-xs text-muted-foreground" aria-label={t('settings.mode')}>
        {t(`settings.modes.${mode}`)}<IconChevronDown className="size-3" aria-hidden />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuRadioGroup value={mode} onValueChange={value => { host.setMode(value as Mode).catch(() => { showNotice('error', t('settings.saveFailed')) }) }}>
        {MODES.map(key => <DropdownMenuRadioItem key={key} value={key}>{t(`settings.modes.${key}`)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

/**
 * 左栏顶部的配置状态：左边是在关注的来源（出问题时换成橙色的问题：还没有能用的来源，或某个 Git 托管地址连不上、令牌失效），点它进设置；
 * 右边是模式的快捷切换。详细的配置在默认页的卡片与设置页。
 */
function SetupStatus({ setup, host, messages, configure }: { setup: SetupView; host: HostPort; messages: MessageScope; configure: () => void }) {
  const m = useMessages(messages)
  const { t, n } = m
  const { git } = describeSetup(setup, t, n)
  const problem = !sourceReady(setup) ? t('context.noSource') : git.tone === 'warn' ? git.text : null
  const others = setup.feeds.filter(feed => feed.id !== 'git' && feedOn(setup, feed.id)).map(feed => sourceLabel(feed.id, setup, m))
  const sources = [git.tone === 'ok' ? t('filters.git') : null, ...others].filter(Boolean).join(' · ')
  return <div className="window-no-drag mb-0.5 flex min-w-0 items-center gap-1">
    <button type="button" className={`soft-ring flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs hover:bg-sidebar-row-fill focus-visible:soft-ring-active ${problem ? 'text-warning' : 'text-muted-foreground'}`} onClick={configure}>
      {problem && <IconAlertCircle className="size-3.5 shrink-0" aria-hidden />}
      <span className="truncate">{problem ?? sources}</span>
    </button>
    <ModeMenu mode={setup.mode} host={host} messages={messages} />
  </div>
}

/** 配置卡片里的名字列表：一行一个，超过 {@link PREVIEW} 个时先列前几个，点「展开」看全部。 */
const PREVIEW = 3
function NameList({ names, messages }: { names: string[]; messages: MessageScope }) {
  const { t, n } = useMessages(messages)
  const [open, setOpen] = useState(false)
  const shown = open ? names : names.slice(0, PREVIEW)
  return <>
    {shown.map((name, index) => <p key={index} className="truncate" title={name}>{name}</p>)}
    {names.length > PREVIEW && <button type="button" className="soft-ring rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:soft-ring-active" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? t('setup.less') : t('setup.more', { count: n(names.length) })}
    </button>}
  </>
}

/**
 * 默认页的配置卡片：先是模式（可直接切换），再按设置页的顺序列来源：Git 选了哪些仓库、收件箱开没开、插件来源（合成一行，
 * 开着的各写一行与选项勾了几项）。没有插件注册过来源时不占「插件」一行。
 */
function SetupCard({ setup, host, messages, configure }: { setup: SetupView; host: HostPort; messages: MessageScope; configure: () => void }) {
  const m = useMessages(messages)
  const { t, n } = m
  const { git } = describeSetup(setup, t, n)
  // 插件来源：注册过的（含插件关着、现在不在的）决定这一行出不出现，行里只写开着的
  const plugins = setup.feeds.filter(feed => !feed.builtin)
  const pluginsOn = plugins.filter(feed => feedOn(setup, feed.id))
  const row = (label: string, body: ReactNode) => <div className="flex items-start gap-3 border-t border-border px-4 py-2.5">
    <dt className="w-16 shrink-0 text-sm text-muted-foreground">{label}</dt>
    <dd className="min-w-0 flex-1 space-y-0.5 text-sm">{body}</dd>
  </div>
  return <section className="mt-5 overflow-hidden rounded-md border border-border text-left">
    <header className="flex items-center gap-2 bg-muted/50 px-4 py-2">
      <h3 className="min-w-0 flex-1 text-sm font-medium">{t('setup.title')}</h3>
      <Button variant="outline" size="sm" className={buttonClass} onClick={configure}>{t('setup.settings')}</Button>
    </header>
    <dl>
      {row(t('settings.mode'), <div className="-my-1 -ml-2"><ModeMenu mode={setup.mode} host={host} messages={messages} /></div>)}
      {row(t('filters.git'), !feedOn(setup, 'git') ? <p className="text-muted-foreground">{t('setup.feedOff')}</p> : setup.repos.length ? <>
        <NameList names={setup.repos} messages={messages} />
        {git.tone === 'warn' && <p className="break-words text-xs text-warning">{git.text}</p>}
      </> : <p className="text-muted-foreground">{t('setup.noRepos')}</p>)}
      {row(t('filters.inbox'), <p className={feedOn(setup, 'inbox') ? undefined : 'text-muted-foreground'}>{t(feedOn(setup, 'inbox') ? 'setup.feedOn' : 'setup.feedOff')}</p>)}
      {plugins.length > 0 && row(t('setup.plugins'), pluginsOn.length ? pluginsOn.map(feed => <p key={feed.id} className="truncate">
        {[sourceLabel(feed.id, setup, m), ...feed.options.map(option => t('setup.optionLine', { title: localize(option.title, m.locale()), count: n(option.chosen) }, option.chosen))].join(' · ')}
      </p>) : <p className="text-muted-foreground">{t('setup.feedOff')}</p>)}
    </dl>
  </section>
}

/** 左栏头部的一个图标按钮：带 tooltip 与可访问名称。 */
function HeaderButton({ label, children, ...props }: { label: string; children: ReactNode } & ComponentPropsWithoutRef<'button'>) {
  return <Tooltip><TooltipTrigger asChild>
    <Button variant="ghost" size="icon-xs" className="window-no-drag" aria-label={label} {...props}>{children}</Button>
  </TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
}

/**
 * 页面的左栏（`view.context`），头部与分组的做法同已安排页：右上角是筛选（分组与来源）、搜索与设置；空分组自动隐藏，
 * 避免无工单时撑占过多垂直空间把下方项目与对话推走；整行点击展开或收起，搜索时分组强制展开，免得匹配项藏在收起的分组里。
 */
export function createContextPane(runtime: Runtime, messages: MessageScope) {
  return function SuperagentContext() {
    const m = useMessages(messages)
    const { t } = m
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const { host, snapshot, collapsed, filter, search } = state
    const selected = selectedTicket(state)
    const actions = useFeatureActions(FEATURE_ID)
    const [searchOpen, setSearchOpen] = useState(!!search)
    const configure = () => { actions.openSettings() }
    const all = host && snapshot ? snapshot.tickets : []
    const shown = visibleTickets(all, filter, search)
    const filtered = filter.group !== 'all' || filter.source !== 'all'
    const narrowed = filtered || !!search.trim()
    return <aside className="window-drag-region flex h-full min-h-0 flex-col px-1 pb-1 text-sidebar-foreground" aria-label={t('page.title')}>
      <div className="px-1 pb-1">
        <div className="app-shell-context-header">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t('page.title')}</h2>
          <DropdownMenu>
            <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" className="window-no-drag" aria-label={t('filters.label')}>{filtered ? <IconFilterFilled /> : <IconFilter />}</Button>
            </DropdownMenuTrigger></TooltipTrigger><TooltipContent>{t('filters.label')}</TooltipContent></Tooltip>
            <DropdownMenuContent align="end">
              {/* 两组单选：分组与来源，可以叠加；SDK 没有菜单小标题，靠「全部分组」「全部来源」区分 */}
              <DropdownMenuRadioGroup value={filter.group} onValueChange={value => runtime.setFilter({ group: value as TicketFilter['group'] })}>
                {(['all', ...GROUPS] as const).map(key => <DropdownMenuRadioItem key={key} value={key}>{t(key === 'all' ? 'filters.allGroups' : `list.${key}`)}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup value={filter.source} onValueChange={value => runtime.setFilter({ source: value as TicketFilter['source'] })}>
                {sourceFilters(snapshot?.setup).map(key => <DropdownMenuRadioItem key={key} value={key}>{key === 'all' ? t('filters.allSources') : sourceLabel(key, snapshot?.setup, m)}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <HeaderButton label={t('search.label')} aria-expanded={searchOpen} onClick={() => {
            // 收起搜索框时清掉搜索词，列表回到全部
            if (searchOpen) runtime.setSearch('')
            setSearchOpen(!searchOpen)
          }}><IconSearch /></HeaderButton>
          <HeaderButton label={t('setup.settings')} onClick={configure}><IconSettings /></HeaderButton>
        </div>
        {searchOpen && <Input autoFocus type="search" className="window-no-drag mb-1 h-8" aria-label={t('search.label')} placeholder={t('search.placeholder')} value={search} onChange={event => runtime.setSearch(event.target.value)} />}
        {host && snapshot && <SetupStatus setup={snapshot.setup} host={host} messages={messages} configure={configure} />}
      </div>
      <div className="window-no-drag min-h-0 flex-1 overflow-y-auto px-1">
        {narrowed && all.length > 0 && !shown.length && <p className="px-2 py-2 text-xs text-muted-foreground">{t(search.trim() ? 'search.empty' : 'filters.empty')}</p>}
        {/* 已接上来源但尚无工单时仅出一行轻提示，不铺四个空分组标题占用高度。 */}
        {host && snapshot && !all.length && sourceReady(snapshot.setup) && <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('list.empty')}</p>}
        {/* 筛了某个分组时只列这一组的工单，不画分组标题（同已安排页按状态筛选） */}
        {host && snapshot && filter.group !== 'all' && <div className="flex flex-col gap-px">{shown.map(ticket => <TicketRow key={ticket.id} ticket={ticket} active={selected?.id === ticket.id} select={() => runtime.select(ticket.id)} host={host} setup={snapshot.setup} messages={messages} />)}</div>}
        {host && snapshot && filter.group === 'all' && <div className="flex flex-col gap-3">{GROUPS.map(group => {
          const tickets = shown.filter(ticket => groupOf(ticket.status) === group)
          if (!tickets.length) return null
          const open = !!search.trim() || !collapsed.has(group)
          return <section key={group}>
            {/* 整行是折叠按钮；展开时箭头悬浮才出现，折叠时常显并转向右（同已安排页与主侧栏的分组标题）。搜索时强制展开，点了不切换 */}
            <button type="button" className="app-shell-context-section-title group/row soft-ring flex w-full items-center gap-1 rounded-md px-2 text-left text-nav font-medium leading-5 text-text-tertiary/75 focus-visible:soft-ring-active" aria-expanded={open} onClick={() => { if (!search.trim()) runtime.toggleGroup(group) }}>
              <span className="min-w-0 truncate">{t(`list.${group}`)}</span>
              <IconChevronDown className={`size-3.5 shrink-0 ${open ? 'opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100' : '-rotate-90'}`} aria-hidden />
            </button>
            {open && <div className="flex flex-col gap-px pt-1">{tickets.map(ticket => <TicketRow key={ticket.id} ticket={ticket} active={selected?.id === ticket.id} select={() => runtime.select(ticket.id)} host={host} setup={snapshot.setup} messages={messages} />)}</div>}
          </section>
        })}</div>}
      </div>
    </aside>
  }
}

/**
 * 选中的工单还没有会话时的主列：建议（只观察模式下评估记下的）给评估写的打算（不加前缀，直接一段正文）与「执行」「忽略」，用户只凭这一句和标题决定；
 * 点了「执行」，会话建好后主列自己换成对话。被忽略的建议（已终止、没有会话）只读地留着这一句。
 */
function TicketPane({ ticket, host, setup, messages }: { ticket: TicketView; host: HostPort; setup: SetupView | undefined; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { busy, run } = useTicketActions(ticket, host, messages)
  const origin = useOriginLine(ticket, messages)
  const suggested = ticket.status === 'suggested'
  return <FeaturePage title={ticket.title} description={origin ?? undefined}>
    <div className="space-y-4">
      {ticket.origin && <OriginSource origin={ticket.origin} setup={setup} messages={messages} />}
      {ticket.judgment && <p className="whitespace-pre-wrap text-sm">{ticket.judgment}</p>}
      {suggested && <div className="flex flex-wrap gap-2 pt-1">
        <Button size="sm" className={buttonClass} disabled={busy} onClick={() => { void run('accept') }}>{t('ticket.accept')}</Button>
        <Button size="sm" variant="outline" className={buttonClass} disabled={busy} onClick={() => { void run('dismiss') }}>{t('ticket.dismiss')}</Button>
      </div>}
    </div>
  </FeaturePage>
}

/** 页面的主列：选中工单的会话；还没有会话的工单给它的说明；没选时给一句空态。 */
export function createView(runtime: Runtime, messages: MessageScope) {
  return function SuperagentView() {
    const { t } = useMessages(messages)
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    useEffect(() => runtime.mountView(), [])
    const actions = useFeatureActions(FEATURE_ID)
    const { host, snapshot } = state
    const ticket = host && snapshot ? selectedTicket(state) : null
    // 会话由应用画（`view.session` 托管的那条），与首页打开同一会话完全同步
    if (ticket?.sessionId) return <SessionChat />
    if (host && ticket) return <TicketPane key={ticket.id} ticket={ticket} host={host} setup={snapshot?.setup} messages={messages} />
    // 没选工单（含加载中、没有来源、没有工单）都给同一个默认页，排版同已安排页的空态：功能名、说明与当前配置
    return <main className="flex h-full min-h-0 flex-col items-center justify-center overflow-y-auto p-5">
      <div className="w-full max-w-lg">
        <IconRadar className="mx-auto size-9 text-muted-foreground" aria-hidden />
        <h2 className="mt-3 text-center text-base font-semibold">{t('page.title')}</h2>
        <p className="mt-1 text-center text-sm text-muted-foreground">{t('main.description')}</p>
        {host && snapshot && <SetupCard setup={snapshot.setup} host={host} messages={messages} configure={() => { actions.openSettings() }} />}
      </div>
    </main>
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
