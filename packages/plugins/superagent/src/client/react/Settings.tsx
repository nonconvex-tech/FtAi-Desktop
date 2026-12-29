/**
 * 设置页：「工作方式」与「来源」两个分组；来源分组（{@link SourcesGroup}）主动助理页也用。来源列表只有一种行：名字、一行状态与开关，
 * 先是始终列出的插件来源与 Git，再是用户添加的（收件箱的子来源、其他插件经 `ctx.messageFeeds` 注册的来源，{@link withOffers}），按添加的先后。来源没设过时一律关着，用户打开至少一个才开始干活。
 *
 * - 有选项时（Git 要读的仓库、插件声明的多选项），行里是一行可点的摘要（如「仓库的待办、通知和评论 ›」），点开是同一种选择框
 *   （{@link ChoicesDialog}），勾一项存一次。行上不放「设置」按钮。
 * - Git 一行合并了本机项目与托管平台：仓库从项目里自动带出、默认勾上；本机有 gh / glab 的登录就直接用。所有勾选的仓库都读不到时
 *   摘要才换成橙色「还没连接」。选择框里仓库按托管地址分组，地址与连接状态只写在组标题上（同一地址的仓库共用一个连接）；
 *   点组标题在原地展开这个地址的连接管理（填、换令牌或断开），不叠第二层弹窗。读不了的仓库（没有认得的远程、不在 GitLab 或 GitHub 上）不列。
 * - 添加与打开分开：插件来源先从「添加来源」里选了才列出（{@link splitFeeds}），开关只管读不读；`pinned` 的与 Git 始终列出。移除会连带删掉只来自它的事项，先确认。
 * - 已添加、提供它的插件却关着的来源照样列出，开关置灰并提示先打开那个插件；选过的值照样记着，移除后再添加也还在。
 *
 * 「添加来源」是菜单，列出还没添加的插件来源与「自定义来源」；自定义来源开一个新对话，输入框里填好调用 Skill `superagent-sources` 的话，由 FtAi 搭好来源
 * （收件箱子来源，或改用户自己插件的源码）。界面上不再讲文件格式与插件契约，那些写在 Skill 与文档里。整份设置一次保存，宿主校验。
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentType, type ReactElement, type ReactNode } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, Input, Notice, openExternal, SegmentedControl, SettingsGroup, SettingsPage, SettingsRow, Skeleton, Spinner, SurfaceCard, Switch,
  useFeatureActions, useMessages, useShellNotice,
} from '@ftai/plugin-sdk/app'
import { InternalUserMark, RowFrame, useInternalFeatureMark, useMessageFeedOffers, type MessageFeedOffer } from '@ftai/plugin-sdk-internal/app'
import {
  IconChevronDown, IconChevronRight, IconExternalLink, IconGitBranch, IconInbox, IconLoader2, IconPlug, IconPlus, IconSearch,
} from '@tabler/icons-react'
import type { DefaultModels, FeedChoice, FeedOptionView, FeedView, GitHostView, ModelChoice, ModelOption, Platform, Settings, SettingsView } from '../../types.ts'
import { BranchesGroup } from './Branches.tsx'
import { gitStatus, localize, RemoteFailure, RETRY_DELAYS, splitFeeds, withOffers, type HostPort, type Runtime } from './runtime.ts'

export const FEATURE_ID = 'superagent'

/** 下拉：`options` 为 [值, 文案]；选中值只会来自 options，类型随之收窄。 */
function Choice<T extends string>({ value, options, onChange, disabled }: { value: T; options: [T, string][]; onChange(value: T): void; disabled?: boolean }) {
  const label = options.find(([key]) => key === value)?.[1] ?? value
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button variant="outline" disabled={disabled}><span className="max-w-48 truncate">{label}</span><IconChevronDown /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
      <DropdownMenuRadioGroup value={value} onValueChange={next => { const option = options.find(([key]) => key === next); if (option) onChange(option[0]) }}>
        {options.map(([key, text]) => <DropdownMenuRadioItem key={key} value={key}>{text}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

/** 选择框里的勾选行：方框与文字在 label 里，整块可点。 */
function CheckRow({ checked, label, onToggle }: { checked: boolean; label: string; onToggle(): void }) {
  const id = useId()
  return <label htmlFor={id} className="flex items-center gap-3 px-3 py-2.5">
    <Checkbox id={id} checked={checked} onCheckedChange={onToggle} />
    <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
  </label>
}

/** 来源行里可点的摘要（如「3 个仓库 ›」）：点开这个来源的配置弹窗。 */
function SummaryLink({ label, warn, onClick }: { label: string; warn?: boolean; onClick(): void }) {
  return <button type="button" className={`mt-0.5 inline-flex items-center gap-0.5 text-xs ${warn ? 'text-warning hover:underline' : 'text-muted-foreground hover:text-foreground'}`} onClick={onClick}>
    {label}<IconChevronRight className="size-3" aria-hidden="true" />
  </button>
}

/** 来源还没开启时的提示：点了打开提供它的功能页，在那里开启。 */
function ProviderLink({ feature, label }: { feature: string; label: string }) {
  const actions = useFeatureActions(feature)
  return <SummaryLink label={label} onClick={() => { actions.openView() }} />
}

/** 来源卡片的网格与外框，读取中的骨架共用；三列，窄了减列。 */
const CARD_GRID = 'grid grid-cols-1 gap-3 @sm:grid-cols-2 @lg:grid-cols-3'
const CARD = 'relative flex h-28 flex-col justify-between rounded-xl border p-4'

/** 来源的图标：设置页的卡片、添加菜单与事项详情共用。 */
export const sourceIcon = (id: string, offers: readonly MessageFeedOffer[]) =>
  id === 'git' ? IconGitBranch : id === 'inbox' || id.startsWith('inbox-') ? IconInbox : offers.find(offer => offer.id === id)?.icon ?? IconPlug

/**
 * 第一次使用时的一张来源卡片：图标与开关一行，名字与一行小字在下。铺满整张的按钮打开设置，开关浮在它上面、各点各的；
 * 没有可打开的（如没有选项的插件来源）时只有开关。
 */
function SourceCard({ icon: Icon, name, note, warn, on, available = true, action, onOpen, wrap = button => button }: {
  icon: ComponentType<{ className?: string | undefined }>; name: string; note: string; warn?: boolean; on: boolean; available?: boolean; action?: ReactNode; onOpen?: (() => void) | undefined
  /** 给铺满的按钮套一层，如作为菜单的触发器。 */
  wrap?: (button: ReactElement) => ReactNode
}) {
  const id = useId()
  return <div className={`${CARD} ${action ? 'border-border bg-card' : 'border-dashed border-border'} ${onOpen ? 'hover:bg-muted/40' : ''}`}>
    {onOpen && wrap(<button type="button" aria-labelledby={`${id}-name`} aria-describedby={`${id}-note`} className="focus-ring absolute inset-0 rounded-xl" onClick={onOpen} />)}
    <div className="pointer-events-none flex items-center justify-between">
      <Icon className={`size-5 ${on ? 'text-primary' : 'text-tertiary'}`} aria-hidden="true" />
      {action && <span className="pointer-events-auto relative flex">{action}</span>}
    </div>
    <div className={`pointer-events-none min-w-0 ${available ? '' : 'opacity-60'}`}>
      <div id={`${id}-name`} className="truncate text-base font-medium">{name}</div>
      <div id={`${id}-note`} className={`flex items-center text-xs ${warn ? 'text-warning' : 'text-muted-foreground'}`}>
        <span className="truncate">{note}</span>{onOpen && action && <IconChevronRight className="size-3 shrink-0" aria-hidden="true" />}
      </div>
    </div>
  </div>
}

/** 提供它的功能还没开启的来源卡片：点了去那个功能页开启。 */
function OfferCard({ feature, ...card }: { feature: string } & Omit<Parameters<typeof SourceCard>[0], 'onOpen'>) {
  const actions = useFeatureActions(feature)
  return <SourceCard {...card} onOpen={() => { actions.openView() }} />
}

/** 弹窗里去功能页开启的按钮。 */
function ProviderButton({ feature, label, onOpen }: { feature: string; label: string; onOpen(): void }) {
  const actions = useFeatureActions(feature)
  return <Button autoFocus onClick={() => { onOpen(); actions.openView() }}>{label}</Button>
}

/** 选择框里的一项；`group` 是分组键（Git 仓库的托管地址），搜索也匹配它。 */
interface ChoiceItem { id: string; label: string; group?: string }

/** 已选的排前面；顺序在打开时定下，之后勾选不挪位置，免得行从指针下跑开。 */
const chosenFirst = (ids: string[], chosen: string[]) => [...ids.filter(id => chosen.includes(id)), ...ids.filter(id => !chosen.includes(id))]

/** 条目多于这个数时选择框只列已选的，其余靠搜索找（聊天类来源的群动辄上百个，整列摊开太密）。 */
const COMPACT_FROM = 8
/** 搜索结果最多列几条，再多提示继续输入缩小范围。 */
const RESULTS_MAX = 30

/**
 * 来源选项的选择框：Git 要盯的仓库与插件来源声明的多选项共用。勾一项存一次（`onToggle`），没有保存按钮。
 * 条目少时整列列出；多时（{@link COMPACT_FROM}）平时只列已选的，输入搜索词才列匹配的。已选清单在打开时定下，
 * 取消勾选的行留到关掉为止（免得点错了找不回来），搜索里新勾的也加进去。
 * `items` 为 null 时在取候选、为 'failed' 时取不到；`renderList` 自己画清单（Git 每个托管地址一张卡片），不给时平铺在一张卡片里。
 */
function ChoicesDialog({ open, title, description, items, chosen, empty, onToggle, onClose, onRemove, renderList, messages }: {
  open: boolean; title: string; description: string | null; items: ChoiceItem[] | null | 'failed'; chosen: string[]; empty: string
  onToggle(id: string): void; onClose(): void; onRemove?: (() => void) | undefined; renderList?: (entries: ChoiceItem[], row: (item: ChoiceItem) => ReactNode) => ReactNode; messages: MessageScope
}) {
  const { t, n } = useMessages(messages)
  const [query, setQuery] = useState('')
  const [pinned, setPinned] = useState<string[]>([])
  const chosenRef = useRef(chosen)
  chosenRef.current = chosen
  useEffect(() => { setQuery(''); setPinned(open ? chosenRef.current : []) }, [open])
  const toggle = (id: string) => {
    if (!pinned.includes(id)) setPinned(all => [...all, id])
    onToggle(id)
  }
  const filter = query.trim().toLowerCase()
  const list = Array.isArray(items) ? items : []
  const compact = list.length > COMPACT_FROM
  const matches = filter ? list.filter(item => item.label.toLowerCase().includes(filter) || item.group?.toLowerCase().includes(filter)) : list
  const byId = new Map(list.map(item => [item.id, item]))
  // 紧凑时：有搜索词列匹配的（最多 RESULTS_MAX 条），没有时只列已选的
  const shown = !compact ? matches : filter ? matches.slice(0, RESULTS_MAX) : pinned.map(id => byId.get(id) ?? { id, label: id })
  const status = (text: ReactNode) => <p className="grid h-20 place-items-center text-sm text-muted-foreground" role="status">{text}</p>
  const row = (item: ChoiceItem) => <CheckRow key={item.id} checked={chosen.includes(item.id)} label={item.label} onToggle={() => toggle(item.id)} />
  const rows = (entries: ChoiceItem[]) => renderList
    ? <div className="max-h-[min(52vh,26rem)] space-y-3 overflow-y-auto">{renderList(entries, row)}</div>
    : <SurfaceCard as="div" variant="inset" className="max-h-[min(44vh,20rem)]">{entries.map(row)}</SurfaceCard>
  return <Dialog open={open} onOpenChange={value => { if (!value) onClose() }}>
    {/* 打开时不把焦点交给第一项：Git 的第一项是组标题，带焦点框像被选中。条目多时焦点照常落在搜索框 */}
    <DialogContent size="lg" onOpenAutoFocus={event => { if (!compact) event.preventDefault() }}>
      <DialogHeader><DialogTitle>{title}</DialogTitle>{description && <DialogDescription>{description}</DialogDescription>}</DialogHeader>
      {compact && <div className="relative">
        <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input className="pl-9" value={query} placeholder={t('settings.searchChoices', { count: n(list.length) })} aria-label={t('settings.searchChoices', { count: n(list.length) })}
          onChange={event => setQuery(event.target.value)} />
      </div>}
      {items === null ? status(<IconLoader2 className="size-4 animate-spin" />)
        : items === 'failed' ? status(t('settings.choicesFailed'))
        : list.length === 0 ? status(empty)
        : compact && !filter ? <div className="space-y-2">
          {chosen.length > 0 && <div className="text-xs text-muted-foreground">{t('settings.optionCount', { count: n(chosen.length) }, chosen.length)}</div>}
          {shown.length ? rows(shown) : <p className="text-sm text-muted-foreground">{t('settings.searchToChoose')}</p>}
        </div>
        : shown.length === 0 ? status(t('settings.choicesNoMatch'))
        : <div className="space-y-2">
          {rows(shown)}
          {compact && matches.length > RESULTS_MAX && <p className="text-xs text-muted-foreground">{t('settings.moreMatches', { count: n(matches.length - RESULTS_MAX) })}</p>}
        </div>}
      <DialogFooter>
        {onRemove && <Button variant="destructive" className="me-auto" onClick={onRemove}>{t('settings.remove')}</Button>}
        <Button onClick={onClose}>{t('actions.close')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 按平台的新建令牌页（名称与权限已预填）、令牌样式与本机命令行工具。GitHub 的通知只认经典令牌，要 repo 权限才读得到私有仓库。 */
const PLATFORM_UI: Record<Platform, { tokenPage(host: string): string; placeholder: string; cli: string }> = {
  gitlab: { tokenPage: host => `https://${host}/-/user_settings/personal_access_tokens?name=FtAi&scopes=read_api`, placeholder: 'glpat-…', cli: 'glab' },
  github: { tokenPage: host => `https://${host}/settings/tokens/new?scopes=repo&description=FtAi`, placeholder: 'ghp_…', cli: 'gh' },
}

/**
 * Git 选择框里一个托管地址的组标题：地址、连接状态（「@账号 · 令牌」，出问题时橙色写原因）与展开箭头。
 * 整行可点，原地展开下方的 {@link HostPanel}。宿主只探勾选了仓库的地址，没有结果（`view` 为空）的不能展开：勾选了的（`chosen`）写「连接中」，其余只写地址；
 * 不是 GitLab 或 GitHub 的地址没有可管的，也不能展开。
 */
function HostHeader({ name, view, chosen, open, onToggle, messages }: { name: string; view: GitHostView | undefined; chosen: boolean; open: boolean; onToggle(): void; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const state = hostState(view)
  const status = !view ? chosen ? t('settings.connecting') : null : state === 'connected'
    ? t(view.source === 'cli' ? 'settings.viaCli' : 'settings.viaToken', { account: view.account ?? '', cli: view.platform ? PLATFORM_UI[view.platform].cli : '' })
    : t(`settings.hostShort.${state}`)
  const expandable = Boolean(view) && state !== 'unsupported'
  const body = <>
    <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
    {status && <span className={`shrink-0 text-xs ${!view || state === 'connected' ? 'text-muted-foreground' : 'text-warning'}`}>{status}</span>}
    {expandable && <IconChevronDown aria-hidden="true" className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />}
  </>
  const className = 'flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm'
  return expandable
    ? <button type="button" aria-expanded={open} className={`${className} hover:bg-muted/60`} onClick={onToggle}>{body}</button>
    : <div className={className}>{body}</div>
}

/**
 * 组标题下展开的连接管理，只放操作、不重复组标题上的状态：
 * 令牌连上的换令牌，或断开（本机有 gh / glab 登录时写成「改回本机 gh 登录」）；沿用本机 gh / glab 登录的可以改用令牌（本机登录是用户终端里的，这里不替他退出）；
 * 没连上或令牌失效的给两步引导（打开预填好的令牌页、粘贴）。令牌当场由宿主校验，成功后收起。
 */
function HostPanel({ host, port, onDone, messages }: { host: GitHostView; port: HostPort; onDone(): void; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const connected = Boolean(host.account)
  const platform = host.platform
  const ui = platform ? PLATFORM_UI[platform] : null
  async function run(work: () => Promise<unknown>) {
    setBusy(true); setError(null)
    try {
      await work()
      setToken(''); setBusy(false); onDone()
    } catch (failure) {
      const reason = failure instanceof RemoteFailure && typeof failure.details?.reason === 'string' ? failure.details.reason : 'unreachable'
      setError(t(reason === 'unauthorized' && platform ? `settings.platforms.${platform}.unauthorized` : `settings.connectErrors.${reason}`))
      setBusy(false)
    }
  }
  const submit = () => { if (!busy && token.trim()) void run(() => port.setGitToken(host.host, token)) }
  /** `bare`：上面已有说明时不画标签，只留给读屏。 */
  const field = (label: string, action: string, bare = false) => <div className="space-y-1">
    {!bare && <div className="text-xs text-muted-foreground">{label}</div>}
    <div className="flex items-center gap-3">
      <Input type="password" autoComplete="off" value={token} placeholder={ui?.placeholder ?? ''} aria-label={label}
        onChange={event => setToken(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') submit() }} />
      <Button variant="outline" className="shrink-0" disabled={busy || !token.trim()} onClick={submit}>{busy && <Spinner size="sm" />}{action}</Button>
    </div>
  </div>
  return <div className="space-y-3 border-t border-border/60 px-3 py-3 text-sm">
    {connected && host.source === 'token' ? <>
      {field(t('settings.replaceToken'), t('settings.replace'))}
      {/* 删掉自己存的令牌：本机有 gh / glab 登录时会自动回到它，不算断开，不用红色，写明去向 */}
      <Button variant={host.cliLogin ? 'outline' : 'destructive'} size="sm" disabled={busy} onClick={() => { void run(() => port.clearGitToken(host.host)) }}>
        {host.cliLogin ? t('settings.useCli', { cli: ui?.cli ?? '' }) : t('settings.disconnect')}</Button>
    </> : connected ? <>
      <p className="text-xs text-muted-foreground">{t('settings.useTokenHint')}</p>
      {field(t('settings.tokenLabel'), t('settings.useToken'))}
    </> : platform && ui ? <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span>{t(`settings.platforms.${platform}.hint`)}</span>
        <button type="button" className="focus-ring inline-flex items-center gap-0.5 rounded-sm text-primary hover:underline" onClick={() => { void openExternal(ui.tokenPage(host.host)) }}>
          {t('settings.createToken')}<IconExternalLink className="size-3" aria-hidden="true" />
        </button>
      </div>
      {field(t('settings.tokenLabel'), t('settings.connect'), true)}
    </> : field(t('settings.tokenLabel'), t('settings.connect'))}
    {error && <Notice tone="danger" title={error} />}
  </div>
}

const modelKey = (choice: ModelChoice | null) => choice ? `${choice.provider}\u0000${choice.model}` : ''
/** 一个托管地址的连接状态；没有原因的按未连接。 */
const hostState = (host: GitHostView | undefined) => host?.account ? 'connected' : host?.error ?? 'no-token'

/** 打开的来源弹窗：Git 用 `repos`，自定义来源没有选项 key。 */
type Opened = { feed: string; key: string | null } | null

/** 设置的读写：设置页与主动助理页共用。取不到时 `failed`；保存失败时提示并以宿主存着的为准还原。 */
export function useSettingsEditor(runtime: Runtime, messages: MessageScope) {
  const { t } = useMessages(messages)
  const { host, snapshot, retryWatch } = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  const { showNotice } = useShellNotice()
  const [view, setView] = useState<SettingsView>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const reload = () => { retryWatch?.(); setAttempt(value => value + 1) }
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setView(undefined); setFailed(false)
    // 失败先按 RETRY_DELAYS 自动重试，都失败了才显示提示
    const load = (attempt: number) => host?.settingsView().then(value => {
      // 后台勾上仓库的那次推送可能先到：以推来的设置为准，否则这里停在旧值，之后整份保存会盖掉它
      if (current) setView({ ...value, settings: runtime.getSnapshot().snapshot?.setup.settings ?? value.settings })
    }, () => {
      if (!current) return
      const delay = RETRY_DELAYS[attempt]
      if (delay === undefined) setFailed(true)
      else timer = setTimeout(() => load(attempt + 1), delay)
    })
    void load(0)
    return () => { current = false; clearTimeout(timer) }
  }, [host, attempt])
  // 设置也会在别处改：页面上的模式、后台自动勾上的仓库、对话里接入的来源与改的选项。整份跟上推来的，否则这里之后整份保存会用旧值盖掉。
  // 按内容（含先后）比，免得每次推送都换
  const pushed = JSON.stringify(snapshot?.setup.settings)
  useEffect(() => {
    if (pushed) setView(current => current && { ...current, settings: JSON.parse(pushed) as Settings })
  }, [pushed])
  // 推来的仓库不在候选里（刚加的项目）：重取一次候选，列表里才有它的名字与托管地址
  const missing = view?.settings.repos.some(repo => !view.repos.some(candidate => candidate.path === repo.path)) ?? false
  useEffect(() => {
    if (missing) host?.settingsView().then(setView, () => {})
  }, [missing, host])
  async function save(next: Settings) {
    if (!host || !view) return
    setView({ ...view, settings: next })
    try {
      const saved = await host.saveSettings(next)
      setView(current => current && { ...current, settings: saved })
    } catch {
      showNotice('error', t('settings.saveFailed'))
      // 以宿主存着的为准还原，不用调用时的旧快照：连续勾选时别抹掉其他已成功的改动
      reload()
    }
  }
  /** 移除来源，连同只来自它的事项；本地的设置里一起去掉，免得之后整份保存又把它的开关写回去。 */
  async function remove(id: string): Promise<boolean> {
    if (!host) return false
    try {
      await host.removeSource(id)
      setView(current => current && { ...current, settings: { ...current.settings, feeds: Object.fromEntries(Object.entries(current.settings.feeds).filter(([key]) => key !== id)) } })
      return true
    } catch {
      showNotice('error', t('settings.removeFailed'))
      return false
    }
  }
  /** 确认改过的自定义来源；结果随推来的状态更新。 */
  async function approve(id: string): Promise<void> {
    try {
      await host?.approveSource(id)
    } catch {
      showNotice('error', t('settings.approveFailed'))
    }
  }
  return { host, snapshot, view: snapshot ? view : undefined, failed: failed || !!retryWatch, reload, save, remove, approve }
}
export type SettingsEditor = ReturnType<typeof useSettingsEditor>

/**
 * 设置还没读到时卡片里的内容，放在 SettingsGroup 里：读取中（含自动重试）画两行骨架，读到后原地换成真实行；
 * 自动重试都失败了，卡片里居中一句 `label` 加「重试」链接。
 */
export function SettingsLoadState({ editor, label, messages }: { editor: SettingsEditor; label: string; messages: MessageScope }) {
  const { t } = useMessages(messages)
  if (editor.failed) return <RowFrame role="alert">
    <div className="w-full py-2 text-center text-sm text-muted-foreground">
      <p>{label}</p>
      <Button variant="link" size="sm" onClick={editor.reload}>{t('actions.retry')}</Button>
    </div>
  </RowFrame>
  const row = (wide: string) => <div className="min-w-0 flex-1 space-y-2"><Skeleton className="h-3.5 w-24" /><Skeleton className={`h-3 ${wide}`} /></div>
  return <>
    <RowFrame role="status" aria-label={t('settings.loading')}>{row('w-56')}</RowFrame>
    <RowFrame aria-hidden="true">{row('w-40')}</RowFrame>
  </>
}

/** 右侧面板窄：开关不占设置行默认给操作留的宽度，说明不至于被挤成两行。 */
const ROW = '[&>div>:last-child]:min-w-0'

/**
 * 来源：设置页画成带标题的列表，第一次使用（`cards`）画成卡片，开关、弹窗与保存共用一份。
 * 「添加来源」（列表在右上角，卡片里是最后一张虚线卡片）切到主对话，输入框里预填一句话；需要令牌时对话里弹卡片填。
 */
export function SourcesGroup({ runtime, editor, title = '', description, cards = false, messages }: { runtime: Runtime; editor: SettingsEditor; title?: string; description?: string; cards?: boolean; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t } = m
  const { host, snapshot, view, save, remove, approve } = editor
  const actions = useFeatureActions(FEATURE_ID)
  const offers = useMessageFeedOffers()
  const { showNotice } = useShellNotice()
  // 打开着的选择框；内容随推来的状态更新
  const [opened, setOpened] = useState<Opened>(null)
  // 「移除」：先换成确认（写明会不会删掉没合并的改动），再等宿主删完
  const [removing, setRemoving] = useState<{ id: string; name: string; code: boolean; busy: boolean } | null>(null)
  // 插件来源选项的候选：打开选择框时现取，取的时候为 null，取不到时为 'failed'
  const [choices, setChoices] = useState<FeedChoice[] | 'failed' | null>(null)
  // 选择框里清单的顺序，打开或取到候选时按「已选在前」定下，之后勾选不挪位置
  const [order, setOrder] = useState<string[]>([])
  // Git 选择框里展开着连接管理的托管地址，一次只展开一个
  const [expandedHost, setExpandedHost] = useState<string | null>(null)
  // 候选取到时要按当下已选的排序，effect 里读最新的设置
  const viewRef = useRef(view)
  viewRef.current = view
  // 打开插件来源的选择框时取候选；换来源或关掉后迟到的结果不写入
  const choiceFeed = opened && opened.feed !== 'git' ? opened.feed : null
  const choiceKey = opened?.key ?? null
  useEffect(() => {
    let current = true
    setChoices(null)
    if (choiceFeed && choiceKey && host) host.feedChoices(choiceFeed, choiceKey).then(value => {
      if (!current) return
      setChoices(value)
      setOrder(chosenFirst(value.map(choice => choice.id), viewRef.current?.settings.feedOptions[choiceFeed]?.[choiceKey] ?? []))
    }, () => { if (current) setChoices('failed') })
    return () => { current = false }
  }, [choiceFeed, choiceKey, host])
  const settings = view?.settings
  // 接入与修改来源都在主对话里进行：切过去并把意图填进输入框，用户自己发送
  const chat = (text: string) => { actions.openView(); runtime.showChat(text) }
  const addSource = () => chat(t('settings.addSourcePrompt'))
  const listed = splitFeeds(withOffers(snapshot?.setup, offers), offers, settings?.feeds ?? {})
  // 「添加来源」始终是菜单，没有可选的插件来源时也只剩「自定义来源」一项：点了每次都一样。添加只列出来、先不打开
  const addMenu = (trigger: ReactElement) => <DropdownMenu>
    <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
    <DropdownMenuContent align={cards ? 'start' : 'end'}>
      {settings && listed.addable.map(feed => {
        const Icon = sourceIcon(feed.id, offers)
        return <DropdownMenuItem key={feed.id} onSelect={() => { void save({ ...settings, feeds: { ...settings.feeds, [feed.id]: false } }) }}><Icon />{localize(feed.name, m.locale())}</DropdownMenuItem>
      })}
      <DropdownMenuItem onSelect={addSource}><IconInbox />{t('settings.customSource')}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
  const addButton = addMenu(<Button variant="outline"><IconPlus />{t('settings.addSource')}</Button>)
  if (cards && !editor.failed && (!host || !settings || !view)) return <div className="@container" role="status" aria-label={t('settings.loading')}>
    <div className={CARD_GRID}>{[0, 1, 2].map(index => <div key={index} className={`${CARD} border-border`}><Skeleton className="size-5" /><div className="space-y-2"><Skeleton className="h-3.5 w-20" /><Skeleton className="h-3 w-28" /></div></div>)}</div>
  </div>
  if (!host || !settings || !view) return cards ? <SettingsGroup><SettingsLoadState editor={editor} label={t('settings.sourcesLoadFailed')} messages={messages} /></SettingsGroup> : <SettingsGroup title={title} {...description ? { description } : {}} action={addButton}>
    <SettingsLoadState editor={editor} label={t('settings.sourcesLoadFailed')} messages={messages} />
  </SettingsGroup>

  // 平台可能在读完设置之后才识别到，以推来的为准
  const repos = view.repos.map(repo => ({ ...repo, platform: (repo.host && snapshot?.setup.platforms[repo.host]) || repo.platform }))
  const candidates = new Map(repos.map(repo => [repo.path, repo]))
  // 连接状态随推来的状态走（宿主定时与改动后重校）；勾选了、还没有结果的地址是连接中
  const hosts = snapshot?.setup.hosts ?? []
  const hostOf = (name: string | null | undefined) => hosts.find(entry => entry.host === name)
  const picked = (feed: string, key: string) => settings.feedOptions[feed]?.[key] ?? []
  // 尚未显式设置的来源沿用宿主下发的默认值，刚点过的开关先显示本地选择。
  const isOn = (id: string) => settings.feeds[id] ?? snapshot?.setup.feeds.find(feed => feed.id === id)?.enabled ?? false
  /** 来源的开关：列表里在行的最右，卡片里在右上角、小一档。 */
  const toggle = (id: string, name: string, disabled = false) => <Switch size={cards ? 'sm' : 'md'} checked={isOn(id)} disabled={disabled} aria-label={name}
    onCheckedChange={on => save({ ...settings, feeds: { ...settings.feeds, [id]: on } })} />

  // Git：勾选的仓库里有一个读得到就照常写读什么；还没有读得到的、有地址没出结果时写「连接中」；地址都没连上才换成橙色「未连接」
  const chosenHosts = settings.repos.map(repo => candidates.get(repo.path)?.host).filter((item): item is string => Boolean(item))
  const git = gitStatus(chosenHosts, hosts)
  const gitUnreadable = git === 'failed'
  // 一个仓库都没勾：没有能勾的、还是没勾，写清楚；这不是出错，不用橙色
  const noRepos = settings.repos.length === 0
  const usableRepos = repos.some(repo => repo.host && repo.platform !== 'unsupported')
  const gitConnecting = noRepos ? usableRepos && !!snapshot?.setup.reposPending : git === 'connecting'
  const gitNote = t(gitConnecting ? 'settings.connecting' : noRepos ? usableRepos ? 'settings.reposNone' : 'settings.reposEmpty' : gitUnreadable ? 'settings.gitNotConnected' : 'settings.gitSummary')
  const openRepos = () => {
    setOrder(chosenFirst([...new Set([...settings.repos.map(repo => repo.path), ...view.repos.map(repo => repo.path)])], settings.repos.map(repo => repo.path)))
    setOpened({ feed: 'git', key: 'repos' })
  }
  const close = () => { setOpened(null); setExpandedHost(null); setRemoving(null) }
  // 读不了的仓库（没有认得的远程、不在 GitLab 或 GitHub 上）不列；已经勾过的照样列出好取消，归到原来的地址下，没有地址可归的放最后
  const repoItems = order.flatMap((path): ChoiceItem[] => {
    const candidate = candidates.get(path)
    const usable = Boolean(candidate?.host) && candidate?.platform !== 'unsupported'
    if (!usable && !settings.repos.some(repo => repo.path === path)) return []
    return [{ id: path, label: candidate?.title ?? path, ...candidate?.host ? { group: candidate.host } : {} }]
  })
  // 按托管地址分组，每个地址一张卡片，先后随第一个仓库（已选在前）。卡片顶上是组标题，展开的连接管理紧贴其下、带高度过渡，
  // 收起时不卸载（输了一半的令牌还在）并设 inert，免得键盘焦点进到看不见的输入框
  const groupedRepos = (entries: ChoiceItem[], row: (item: ChoiceItem) => ReactNode) => {
    const groups = new Map<string, ChoiceItem[]>()
    for (const item of entries) groups.set(item.group ?? '', [...groups.get(item.group ?? '') ?? [], item])
    const keys = [...groups.keys()].sort((a, b) => Number(!a) - Number(!b))
    return keys.map(key => {
      const hostView = key ? hostOf(key) : undefined
      const open = expandedHost === key && Boolean(hostView)
      return <SurfaceCard as="div" variant="inset" key={key}>
        {key && <div>
          <HostHeader name={key} view={hostView} chosen={chosenHosts.includes(key)} open={open} messages={messages} onToggle={() => setExpandedHost(open ? null : key)} />
          {hostView && hostState(hostView) !== 'unsupported' && <div {...open ? {} : { inert: '', 'aria-hidden': true as const }} className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
            <div className="min-h-0 overflow-hidden">
              <HostPanel key={hostView.host} host={hostView} port={host} messages={messages} onDone={() => setExpandedHost(null)} />
            </div>
          </div>}
        </div>}
        {groups.get(key)!.map(row)}
      </SurfaceCard>
    })
  }

  // 设置页只列收件箱子来源，旧版根来源留给已有投递继续使用。
  const others = listed.added.filter(feed => feed.id !== 'inbox')
  const pinned = (feed: FeedView) => !!offers.find(offer => offer.id === feed.id)?.pinned
  const removable = (feed: FeedView) => !feed.inbox && !pinned(feed)
  /** 问清楚会删掉什么再弹确认；查不出时按有没合并的改动说。 */
  const askRemove = (feed: FeedView) => {
    void host.sourceRemoval(feed.id).catch(() => true).then(code => { setOpened(null); setRemoving({ id: feed.id, name: localize(feed.name, m.locale()), code, busy: false }) })
  }
  const optionSummary = (feed: FeedView, option: FeedOptionView) => {
    const count = picked(feed.id, option.key).length
    return t('settings.optionSummary', { title: localize(option.title, m.locale()), value: count ? t('settings.optionCount', { count: m.n(count) }, count) : t('settings.optionNone') })
  }
  const feedSummary = (feed: FeedView) => {
    // 提供它的插件关着：开关置灰，提示先打开那个插件；选项要等来源在了才能选
    if (!feed.available) return feed.provider ? t('settings.providerOff', { name: localize(feed.provider, m.locale()) }) : t('settings.feedGone')
    // 开着时的问题优先：连续几轮读取失败
    if (feed.error) return t(`settings.feedErrors.${feed.error}`)
    if (feed.inbox) return t('settings.customSource')
    return feed.provider ? t('settings.providedBy', { name: localize(feed.provider, m.locale()) }) : t('settings.pluginFeed')
  }
  const openFeed = opened && opened.feed !== 'git' ? others.find(feed => feed.id === opened.feed) ?? null : null
  const openOption = openFeed?.options.find(option => option.key === opened?.key) ?? null
  const openInbox = openFeed?.inbox ?? null
  const pendingApproval = !!openFeed && isOn(openFeed.id) && openFeed.error === 'changed'
  const openOffer = offers.find(offer => offer.id === openFeed?.id)
  const inboxName = openFeed ? localize(openFeed.name, m.locale()) : ''
  const choiceItems = Array.isArray(choices) ? (() => {
    const labels = new Map(choices.map(choice => [choice.id, choice.label || choice.id]))
    return order.filter(id => labels.has(id)).map((id): ChoiceItem => ({ id, label: labels.get(id)! }))
  })() : choices
  const feedRow = (feed: FeedView) => {
    const name = localize(feed.name, m.locale())
    const links = feed.available ? feed.options : []
    // 有选项摘要时它就是这一行的状态，不再写「由谁提供」；出错、置灰时照常写
    const summary = links.length && !feed.error ? null : feedSummary(feed)
    const offer = feed.available ? undefined : offers.find(item => item.id === feed.id)
    // 可移除、又没有选项可点开的：这一行说明点开弹窗，移除在里面
    const plain = removable(feed) && !links.length
    const description = plain || offer || (feed.inbox && !feed.error) ? null : summary
    return <SettingsRow key={feed.id} title={name} {...description ? { description } : {}}
      className={feed.available ? ROW : `${ROW} opacity-60`} attention={feed.available && isOn(feed.id) && !!feed.error}
      action={toggle(feed.id, name, !feed.available)}>
      {plain && <SummaryLink label={feedSummary(feed)} onClick={() => setOpened({ feed: feed.id, key: null })} />}
      {offer && !plain && <ProviderLink feature={offer.feature} label={t('settings.providerOff', { name: localize(offer.name, m.locale()) })} />}
      {feed.inbox && <SummaryLink label={t('settings.customSource')} onClick={() => setOpened({ feed: feed.id, key: null })} />}
      {links.length > 0 && <div className="flex flex-wrap gap-x-3">
        {links.map(option => <SummaryLink key={option.key} label={optionSummary(feed, option)} onClick={() => setOpened({ feed: feed.id, key: option.key })} />)}
      </div>}
    </SettingsRow>
  }
  /** 卡片：小字只写一句，长的说明在弹窗里。ponytail: 插件来源有几个选项时卡片只开第一个，其余在设置页改；真有这样的来源再做。 */
  const feedCard = (feed: FeedView) => {
    const name = localize(feed.name, m.locale())
    const offer = offers.find(item => item.id === feed.id)
    const option = feed.options[0]
    const card = { name, on: isOn(feed.id), icon: sourceIcon(feed.id, offers), action: toggle(feed.id, name, !feed.available) }
    const details = removable(feed) ? () => setOpened({ feed: feed.id, key: null }) : undefined
    if (!feed.available) {
      return offer?.pinned
        ? <OfferCard key={feed.id} {...card} feature={offer.feature} available={false} on={false} note={t('settings.providerOff', { name: localize(offer.name, m.locale()) })} />
        : <SourceCard key={feed.id} {...card} available={false} on={false} note={feedSummary(feed)} onOpen={details} />
    }
    const error = isOn(feed.id) && feed.error
    return <SourceCard key={feed.id} {...card} warn={!!error}
      note={error ? t(`settings.feedErrorsShort.${error}`) : option ? optionSummary(feed, option) : feedSummary(feed)}
      onOpen={feed.inbox || option ? () => setOpened({ feed: feed.id, key: option?.key ?? null }) : details} />
  }
  // 顺序：始终列出的插件来源在前，Git 其次，用户添加的按添加的先后在后
  return <>
    {cards ? <div className="@container"><div className={CARD_GRID}>
      {others.filter(pinned).map(feedCard)}
      <SourceCard icon={IconGitBranch} name={t('settings.git')} on={isOn('git')} action={toggle('git', t('settings.git'))} onOpen={openRepos}
        warn={isOn('git') && gitUnreadable} note={gitNote} />
      {others.filter(feed => !pinned(feed)).map(feedCard)}
      <SourceCard icon={IconPlus} name={t('settings.addSource')} on={false} note={t('settings.addSourceHint')} onOpen={() => {}} wrap={addMenu} />
    </div></div> : <SettingsGroup title={title} {...description ? { description } : {}} action={addButton}>
      {others.filter(pinned).map(feedRow)}
      <SettingsRow className={ROW} title={t('settings.git')} action={toggle('git', t('settings.git'))}>
        <SummaryLink warn={gitUnreadable} label={gitNote} onClick={openRepos} />
      </SettingsRow>
      {others.filter(feed => !pinned(feed)).map(feedRow)}
    </SettingsGroup>}

    {openFeed && !openInbox && !openOption && <Dialog open onOpenChange={value => { if (!value) close() }}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{localize(openFeed.name, m.locale())}</DialogTitle>
          <DialogDescription>{feedSummary(openFeed)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          {removable(openFeed) && <Button variant="destructive" className="me-auto" onClick={() => askRemove(openFeed)}>{t('settings.remove')}</Button>}
          <Button variant="outline" onClick={close}>{t('actions.close')}</Button>
          {!openFeed.available && openOffer && <ProviderButton feature={openOffer.feature} label={t('settings.openProvider', { name: localize(openOffer.name, m.locale()) })} onOpen={close} />}
        </DialogFooter>
      </DialogContent>
    </Dialog>}

    {openFeed && openInbox && <Dialog open onOpenChange={value => { if (!value) close() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{inboxName}</DialogTitle>
          <DialogDescription>{t('settings.customSource')}</DialogDescription>
        </DialogHeader>
        <p className="break-words text-base">{openInbox.description ?? t('settings.noDescription')}</p>
        {isOn(openFeed.id) && openFeed.error && <Notice tone="warning" title={t(`settings.feedErrors.${openFeed.error}`)} />}
        <DialogFooter>
          <Button variant="destructive" className="me-auto" onClick={() => askRemove(openFeed)}>{t('settings.remove')}</Button>
          {!pendingApproval && <Button variant="outline" onClick={close}>{t('actions.close')}</Button>}
          {/* 改过待确认时主按钮是「继续使用」 */}
          <Button {...pendingApproval ? { variant: 'outline' as const } : { autoFocus: true }} onClick={() => { close(); chat(t('settings.editSourcePrompt', { name: inboxName })) }}>{t('settings.editInChat')}</Button>
          {pendingApproval && <Button autoFocus onClick={() => { close(); void approve(openFeed.id) }}>{t('settings.approve')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>}

    {removing && <Dialog open onOpenChange={value => { if (!value && !removing.busy) close() }}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{t('settings.removeTitle', { name: removing.name })}</DialogTitle>
          <DialogDescription>{t(removing.code ? 'settings.removeCodeHint' : 'settings.removeHint')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={removing.busy} onClick={close}>{t('actions.cancel')}</Button>
          <Button variant="destructive" disabled={removing.busy} onClick={() => { setRemoving({ ...removing, busy: true }); void remove(removing.id).then(close) }}>{t('settings.remove')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}

    <ChoicesDialog open={opened?.feed === 'git'} title={t('settings.git')} description={t('settings.gitDescription')} items={repoItems}
      chosen={settings.repos.map(repo => repo.path)} empty={t(view.repos.length ? 'settings.reposUnlinked' : 'settings.reposNoProject')} messages={messages} onClose={close}
      // 托管地址随勾选的仓库变：宿主保存后重校，新的连接状态随推来的状态到
      onToggle={path => save({ ...settings, repos: settings.repos.some(repo => repo.path === path) ? settings.repos.filter(repo => repo.path !== path) : [...settings.repos, { path }] })}
      renderList={groupedRepos} />

    <ChoicesDialog open={openFeed !== null && openOption !== null} title={openOption ? localize(openOption.title, m.locale()) : ''}
      description={openOption?.description ? localize(openOption.description, m.locale()) : null} items={choiceItems}
      chosen={openFeed && openOption ? picked(openFeed.id, openOption.key) : []} empty={t('settings.choicesEmpty')} messages={messages} onClose={close}
      onRemove={openFeed && removable(openFeed) ? () => askRemove(openFeed) : undefined}
      onToggle={id => {
        if (!openFeed || !openOption) return
        const chosen = picked(openFeed.id, openOption.key)
        void save({ ...settings, feedOptions: { ...settings.feedOptions, [openFeed.id]: { ...settings.feedOptions[openFeed.id],
          [openOption.key]: chosen.includes(id) ? chosen.filter(item => item !== id) : [...chosen, id] } } })
      }} />

  </>
}

export function createSettings(runtime: Runtime, messages: MessageScope) {
  return function SuperagentSettings() {
    const { t } = useMessages(messages)
    const editor = useSettingsEditor(runtime, messages)
    const { host, view, save } = editor
    const internalMark = useInternalFeatureMark(FEATURE_ID)
    const actions = useFeatureActions(FEATURE_ID)
    // 默认模型要问配置中心，不挡页面：没取到前选项上只写「默认」
    const [defaults, setDefaults] = useState<DefaultModels | null>(null)
    useEffect(() => {
      let current = true
      setDefaults(null)
      host?.defaultModels().then(value => { if (current) setDefaults(value) }, () => {})
      return () => { current = false }
    }, [host])
    const settings = view?.settings
    const page = (children: ReactNode) => <SettingsPage title={t('settings.title')} description={t('settings.description')} titleSuffix={internalMark ? <InternalUserMark /> : undefined}
      action={<Button variant="outline" onClick={() => { actions.openView() }}>{t('page.title')}</Button>}>{children}</SettingsPage>
    if (!host) return page(<SettingsGroup variant="plain"><p className="text-sm leading-6 text-muted-foreground">{t('settings.off')}</p></SettingsGroup>)
    if (!settings || !view) return page(<SettingsGroup title={t('settings.workGroup')}><SettingsLoadState editor={editor} label={t('settings.loadFailed')} messages={messages} /></SettingsGroup>)
    const label = (model: ModelOption) => `${model.name} · ${model.providerName}`
    const listed = view.models.map((model): [string, string] => [modelKey(model), label(model)])
    // 不选时用开发者给的默认，选项上写明是哪个模型
    const models = (fallback: ModelOption | null): [string, string][] => [['', fallback ? t('settings.defaultModel', { name: label(fallback) }) : t('settings.defaultModelUnknown')], ...listed]
    const pickModel = (key: string): ModelChoice | null => {
      const model = view.models.find(item => modelKey(item) === key)
      return model ? { provider: model.provider, model: model.model } : null
    }
    return page(<>
      <SettingsGroup title={t('settings.workGroup')}>
        {/* 与页面同一个分段切换，说明随所选模式换 */}
        <SettingsRow title={t('settings.mode')} description={t(`modeHints.${settings.mode}`)}
          action={<SegmentedControl label={t('settings.mode')} value={settings.mode} equalWidth
            options={(['observe', 'auto'] satisfies Settings['mode'][]).map(mode => ({ value: mode, label: t(`settings.modes.${mode}`) }))}
            onValueChange={mode => save({ ...settings, mode })} />} />
        <SettingsRow title={t('settings.evalModel')} description={t('settings.evalModelDescription')}
          action={<Choice value={modelKey(settings.evalModel)} options={models(defaults?.assess ?? null)} onChange={key => save({ ...settings, evalModel: pickModel(key) })} />} />
        <SettingsRow title={t('settings.execModel')} description={t('settings.execModelDescription')}
          action={<Choice value={modelKey(settings.execModel)} options={models(defaults?.execute ?? null)} onChange={key => save({ ...settings, execModel: pickModel(key) })} />} />
      </SettingsGroup>
      <SourcesGroup runtime={runtime} editor={editor} title={t('settings.sourcesGroup')} description={t('settings.sourcesDescription')} messages={messages} />
      <BranchesGroup host={host} runtime={runtime} onOpen={id => { actions.openView(); runtime.select(id) }} messages={messages} />
    </>)
  }
}
