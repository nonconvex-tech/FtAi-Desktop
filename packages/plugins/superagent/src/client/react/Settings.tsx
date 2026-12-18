/**
 * 设置页：「工作方式」与「来源」两个分组；来源分组（{@link SourcesGroup}）主动助理首页也用。来源列表只有一种行：名字、一行状态与开关，
 * 先是 Git，再是收件箱的子来源与其他插件经 `ctx.messageFeeds` 注册的来源（{@link listedFeeds}）。Git 与注册的来源默认开着，收件箱的默认关着。
 *
 * - 有选项时（Git 要读的仓库、插件声明的多选项），行里是一行可点的摘要（如「仓库的待办、通知和评论 ›」），点开是同一种选择框
 *   （{@link ChoicesDialog}），勾一项存一次。行上不放「设置」按钮。
 * - Git 一行合并了本机项目与托管平台：仓库从项目里自动带出、默认勾上；本机有 gh / glab 的登录就直接用。所有勾选的仓库都读不到时
 *   摘要才换成橙色「还没连接」；哪个仓库读不到只在选择框里标出，行尾给「连接」，点开填令牌（先关掉选择框，不叠弹窗）。
 * - 注册过、提供它的插件现在关着的来源照样列出，开关置灰并提示先打开那个插件；选过的值照样记着。
 *
 * 接入新来源只有分组右上角的「添加来源」：开一个新对话，输入框里填好调用 Skill `superagent-sources` 的话，由 FtAi 搭好来源
 * （收件箱子来源，或改用户自己插件的源码）。界面上不再讲文件格式与插件契约，那些写在 Skill 与文档里。整份设置一次保存，宿主校验。
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, Input, Notice, openExternal, SegmentedControl, SettingsGroup, SettingsPage, SettingsRow, Skeleton, Spinner, Switch,
  useFeatureActions, useMessages, useShellNotice,
} from '@ftai/plugin-sdk/app'
import { InternalUserMark, useInternalFeatureMark, useStartChat } from '@ftai/plugin-sdk-internal/app'
import {
  IconChevronDown, IconChevronRight, IconExternalLink, IconLoader2, IconPlugConnectedX, IconPlus, IconSearch,
} from '@tabler/icons-react'
import type { DefaultModels, FeedChoice, FeedOptionView, FeedView, GitHostView, ModelChoice, ModelOption, Platform, Settings, SettingsView } from '../../types.ts'
import { listedFeeds, localize, RemoteFailure, RETRY_DELAYS, type HostPort, type Runtime } from './runtime.ts'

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

/** 选择框里的勾选行：方框与文字在 label 里，整块可点；`action` 放在行尾（如读不到的仓库的「连接」），点它不勾选。 */
function CheckRow({ checked, disabled, label, hint, warn, action, onToggle }: { checked: boolean; disabled?: boolean | undefined; label: string; hint?: string | undefined; warn?: boolean | undefined; action?: ReactNode; onToggle(): void }) {
  return <div className="flex items-center gap-2 pr-3">
    <label className={`flex min-w-0 flex-1 items-start gap-3 px-3 py-2.5 ${disabled ? 'opacity-60' : ''}`}>
      <input type="checkbox" className="mt-0.5 shrink-0" checked={checked} disabled={disabled} onChange={onToggle} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{label}</span>
        {hint && <span className={`block truncate text-xs ${warn ? 'text-warning' : 'text-muted-foreground'}`}>{hint}</span>}
      </span>
    </label>
    {action}
  </div>
}

/** 来源行里可点的摘要（如「3 个仓库 ›」）：点开这个来源的配置弹窗。 */
function SummaryLink({ label, warn, onClick }: { label: string; warn?: boolean; onClick(): void }) {
  return <button type="button" className={`mt-0.5 inline-flex items-center gap-0.5 text-xs ${warn ? 'text-warning hover:underline' : 'text-muted-foreground hover:text-foreground'}`} onClick={onClick}>
    {label}<IconChevronRight className="size-3" aria-hidden="true" />
  </button>
}

/** 选择框里的一项。 */
interface ChoiceItem { id: string; label: string; hint?: string; warn?: boolean; disabled?: boolean; action?: ReactNode }

/** 选择框里的条目清单：沿用设置页列表型弹窗的内嵌卡片。 */
const listClass = 'divide-y divide-border/60 overflow-hidden rounded-surface-inner border border-border/70 bg-card'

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
 * `items` 为 null 时在取候选、为 'failed' 时取不到；`actions` 放在底部按钮行左侧（Git 的「管理连接」）。
 */
function ChoicesDialog({ open, title, description, items, chosen, empty, onToggle, onClose, actions, messages }: {
  open: boolean; title: string; description: string | null; items: ChoiceItem[] | null | 'failed'; chosen: string[]; empty: string
  onToggle(id: string): void; onClose(): void; actions?: ReactNode; messages: MessageScope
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
  const matches = filter ? list.filter(item => item.label.toLowerCase().includes(filter) || item.hint?.toLowerCase().includes(filter)) : list
  const byId = new Map(list.map(item => [item.id, item]))
  // 紧凑时：有搜索词列匹配的（最多 RESULTS_MAX 条），没有时只列已选的
  const shown = !compact ? matches : filter ? matches.slice(0, RESULTS_MAX) : pinned.map(id => byId.get(id) ?? { id, label: id })
  const status = (text: ReactNode) => <p className="grid h-20 place-items-center text-sm text-muted-foreground" role="status">{text}</p>
  const rows = (entries: ChoiceItem[]) => <div className={`${listClass} max-h-[min(44vh,20rem)] overflow-y-auto`}>
    {entries.map(item => <CheckRow key={item.id} checked={chosen.includes(item.id)} disabled={item.disabled && !chosen.includes(item.id)} label={item.label} hint={item.hint} warn={item.warn} action={item.action} onToggle={() => toggle(item.id)} />)}
  </div>
  return <Dialog open={open} onOpenChange={value => { if (!value) onClose() }}>
    <DialogContent className="max-w-xl">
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
          <div className="text-xs text-muted-foreground">{chosen.length ? t('settings.optionCount', { count: n(chosen.length) }, chosen.length) : t('settings.optionNone')}</div>
          {shown.length ? rows(shown) : <p className="text-sm text-muted-foreground">{t('settings.searchToChoose')}</p>}
        </div>
        : shown.length === 0 ? status(t('settings.choicesNoMatch'))
        : <div className="space-y-2">
          {rows(shown)}
          {compact && matches.length > RESULTS_MAX && <p className="text-xs text-muted-foreground">{t('settings.moreMatches', { count: n(matches.length - RESULTS_MAX) })}</p>}
        </div>}
      <DialogFooter>{actions && <div className="mr-auto flex flex-wrap gap-2">{actions}</div>}<Button onClick={onClose}>{t('actions.close')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 按平台的新建令牌页（名称与权限已预填）、令牌样式与本机命令行工具。GitHub 的通知只认经典令牌，要 repo 权限才读得到私有仓库。 */
const PLATFORM_UI: Record<Platform, { tokenPage(host: string): string; placeholder: string; cli: string }> = {
  gitlab: { tokenPage: host => `https://${host}/-/user_settings/personal_access_tokens?name=FtAi&scopes=read_api`, placeholder: 'glpat-…', cli: 'glab' },
  github: { tokenPage: host => `https://${host}/settings/tokens/new?scopes=repo&description=FtAi`, placeholder: 'ghp_…', cli: 'gh' },
}

/** 一个托管地址的连接。没连上时分两步：打开平台的新建令牌页，粘贴后当场校验；平台还没认出（连不上）时只能粘贴。
 * 连上后显示账号，可换令牌或断开（沿用本机命令行工具登录的没有可断开的令牌）。令牌只写不读，这个地址上勾选的仓库共用一个连接。 */
function ConnectDialog({ host, port, onClose, onSaved, messages }: { host: GitHostView; port: HostPort; onClose(): void; onSaved(): void; messages: MessageScope }) {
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
      onSaved()
    } catch (failure) {
      const reason = failure instanceof RemoteFailure && typeof failure.details?.reason === 'string' ? failure.details.reason : 'unreachable'
      setError(t(reason === 'unauthorized' && platform ? `settings.platforms.${platform}.unauthorized` : `settings.connectErrors.${reason}`))
      setBusy(false)
    }
  }
  const input = <Input type="password" autoComplete="off" value={token} placeholder={ui?.placeholder ?? ''} aria-label={t('settings.tokenLabel')} onChange={event => setToken(event.target.value)} />
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{connected ? host.host : t('settings.connectTitle', { host: host.host })}</DialogTitle>
        {connected
          ? <DialogDescription>{t(host.source === 'cli' ? 'settings.manageCli' : 'settings.manageToken', { account: host.account ?? '', cli: ui?.cli ?? '' })}</DialogDescription>
          : <>
            <DialogDescription>{t('settings.connectDescription', { host: host.host })}</DialogDescription>
            {platform && <DialogDescription>{t(`settings.platforms.${platform}.reads`)}</DialogDescription>}
          </>}
      </DialogHeader>
      {connected ? <label className="block space-y-1 text-sm"><span>{t('settings.replaceToken')}</span>{input}</label>
        : platform && ui ? <ol className="space-y-4">
          <Step index={1} title={t(`settings.platforms.${platform}.step1`)} hint={t(`settings.platforms.${platform}.step1Hint`)}>
            <Button variant="outline" onClick={() => { void openExternal(ui.tokenPage(host.host)) }}>
              <IconExternalLink />{t(`settings.platforms.${platform}.openTokenPage`)}</Button>
          </Step>
          <Step index={2} title={t('settings.connectStep2')} hint={t('settings.connectStep2Hint')}>{input}</Step>
        </ol> : <label className="block space-y-1 text-sm"><span>{t('settings.tokenLabel')}</span>{input}</label>}
      {error && <Notice tone="danger" title={error} />}
      <DialogFooter>
        {connected && host.source === 'token' && <Button variant="outline" className="group mr-auto" disabled={busy} onClick={() => run(() => port.clearGitToken(host.host))}><IconPlugConnectedX className="group-hover:text-destructive" />{t('settings.disconnect')}</Button>}
        <Button variant="outline" onClick={onClose}>{t(connected ? 'actions.close' : 'actions.cancel')}</Button>
        <Button disabled={busy || !token.trim()} onClick={() => { void run(() => port.setGitToken(host.host, token)) }}>{busy && <Spinner size="sm" />}{t(connected ? 'settings.replace' : 'settings.connect')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 引导步骤：序号、标题与说明，可带一段内容。 */
function Step({ index, title, hint, children }: { index: number; title: string; hint: string; children?: ReactNode }) {
  return <li className="flex gap-3">
    <span className="grid size-6 shrink-0 place-items-center rounded-full border border-border text-xs">{index}</span>
    <div className="min-w-0 flex-1 space-y-2"><div><div className="text-sm">{title}</div><div className="text-xs text-muted-foreground">{hint}</div></div>{children}</div>
  </li>
}

const modelKey = (choice: ModelChoice | null) => choice ? `${choice.provider}\u0000${choice.model}` : ''
/** 一个托管地址的连接状态：没校验过的地址（刚勾选、宿主还没探）按未连接。 */
const hostState = (host: GitHostView | undefined) => host?.account ? 'connected' : host?.error ?? 'no-token'

/** 打开的来源弹窗：Git 用 `repos`，收件箱配置没有选项 key。 */
type Opened = { feed: string; key: string | null } | null

/** 设置的读写：设置页与主动助理首页共用。取不到时 `failed`；保存失败时提示并以宿主存着的为准还原。 */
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
    const load = (attempt: number) => host?.settingsView().then(value => { if (current) setView(value) }, () => {
      if (!current) return
      const delay = RETRY_DELAYS[attempt]
      if (delay === undefined) setFailed(true)
      else timer = setTimeout(() => load(attempt + 1), delay)
    })
    void load(0)
    return () => { current = false; clearTimeout(timer) }
  }, [host, attempt])
  // 模式与总开关在首页有快捷入口（不经这里保存）：按推来的状态跟上，免得这里之后整份保存时把它们改回去
  const pushedMode = snapshot?.setup.mode
  const pushedActive = snapshot?.setup.active
  useEffect(() => {
    setView(current => {
      if (!current) return current
      const mode = pushedMode ?? current.settings.mode, active = pushedActive ?? current.settings.active
      return mode === current.settings.mode && active === current.settings.active ? current : { ...current, settings: { ...current.settings, mode, active } }
    })
  }, [pushedMode, pushedActive])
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
  return { host, snapshot, view: snapshot ? view : undefined, failed: failed || !!retryWatch, reload, save }
}
export type SettingsEditor = ReturnType<typeof useSettingsEditor>

/**
 * 设置还没读到时卡片里的内容，放在 SettingsGroup 里：读取中（含自动重试）画两行骨架，读到后原地换成真实行；
 * 自动重试都失败了，卡片里居中一句 `label` 加「重试」链接。
 */
export function SettingsLoadState({ editor, label, messages }: { editor: SettingsEditor; label: string; messages: MessageScope }) {
  const { t } = useMessages(messages)
  if (editor.failed) return <div className="settings-row" role="alert">
    <div className="w-full py-2 text-center text-sm text-muted-foreground">
      <p>{label}</p>
      <Button variant="link" size="sm" onClick={editor.reload}>{t('actions.retry')}</Button>
    </div>
  </div>
  const row = (wide: string) => <div className="min-w-0 flex-1 space-y-2"><Skeleton className="h-3.5 w-24" /><Skeleton className={`h-3 ${wide}`} /></div>
  return <>
    <div className="settings-row" role="status" aria-label={t('settings.loading')}>{row('w-56')}</div>
    <div className="settings-row" aria-hidden="true">{row('w-40')}</div>
  </>
}

/**
 * 来源分组：设置页与主动助理首页共用，标题由调用方给（首页按总开关写「开启后会看这些来源」或「在看这些来源」）。
 * 右上角「添加来源」开一个新对话，输入框里预填提示词，用户读它就知道怎么接；需要令牌时对话里弹卡片填。
 */
export function SourcesGroup({ editor, title, description, messages }: { editor: SettingsEditor; title: string; description?: string; messages: MessageScope }) {
  const m = useMessages(messages)
  const { t } = m
  const { host, snapshot, view, save } = editor
  const startChat = useStartChat()
  const { showNotice } = useShellNotice()
  // 打开着的选择框；内容随推来的状态更新
  const [opened, setOpened] = useState<Opened>(null)
  // 插件来源选项的候选：打开选择框时现取，取的时候为 null，取不到时为 'failed'
  const [choices, setChoices] = useState<FeedChoice[] | 'failed' | null>(null)
  // 选择框里清单的顺序，打开或取到候选时按「已选在前」定下，之后勾选不挪位置
  const [order, setOrder] = useState<string[]>([])
  const [tokenHost, setTokenHost] = useState<GitHostView | null>(null)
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
  // 来源属于主动助理，在「对话」下开新对话，避免接入过程继承当前项目。
  const addSource = () => { if (!startChat(t('settings.addSourcePrompt'), { projectId: null })) showNotice('error', t('settings.addSourceFailed')) }
  const addButton = <Button variant="outline" onClick={addSource}><IconPlus />{t('settings.addSource')}</Button>
  if (!host || !settings || !view) return <SettingsGroup title={title} {...description ? { description } : {}} action={addButton}>
    <SettingsLoadState editor={editor} label={t('settings.sourcesLoadFailed')} messages={messages} />
  </SettingsGroup>

  const candidates = new Map(view.repos.map(repo => [repo.path, repo]))
  // 连接状态随推来的状态走（宿主定时与改动后重校）；刚勾选、还没校验的地址按未连接
  const hosts = snapshot?.setup.hosts ?? []
  const hostOf = (name: string | null | undefined) => hosts.find(entry => entry.host === name)
  const picked = (feed: string, key: string) => settings.feedOptions[feed]?.[key] ?? []
  // 尚未显式设置的来源沿用宿主下发的默认值，刚点过的开关先显示本地选择。
  const isOn = (id: string) => settings.feeds[id] ?? snapshot?.setup.feeds.find(feed => feed.id === id)?.enabled ?? false
  /** 来源的开关（规范「设置行右侧控件」：开关始终在最右）。总开关关着时照样能调，开启后照这个来。 */
  const toggle = (id: string, name: string, disabled = false) => <Switch checked={isOn(id)} disabled={disabled} aria-label={name}
    onCheckedChange={on => save({ ...settings, feeds: { ...settings.feeds, [id]: on } })} />

  // Git：勾选的仓库里有一个读得到就照常写读什么；一个都读不到（地址都没连上）才换成橙色「还没连接」
  const chosenHosts = settings.repos.map(repo => candidates.get(repo.path)?.host).filter((item): item is string => Boolean(item))
  const gitUnreadable = chosenHosts.length > 0 && !chosenHosts.some(item => hostOf(item)?.account)
  const openRepos = () => {
    setOrder(chosenFirst([...new Set([...settings.repos.map(repo => repo.path), ...view.repos.map(repo => repo.path)])], settings.repos.map(repo => repo.path)))
    setOpened({ feed: 'git', key: 'repos' })
  }
  const close = () => setOpened(null)
  const manage = (item: GitHostView) => { close(); setTokenHost(item) }
  const repoItems = order.map((path): ChoiceItem => {
    const candidate = candidates.get(path)
    // 没有认得的远程仓库、不在 GitLab 或 GitHub 上的不能勾；已勾的照样能取消
    const unusable = !candidate?.host || candidate.platform === 'unsupported'
    if (unusable) return { id: path, label: candidate?.title ?? path, disabled: true,
      hint: candidate?.platform === 'unsupported' ? t('settings.unsupportedRepo') : t('settings.noRemote') }
    const view = hostOf(candidate.host)
    const state = hostState(view)
    const cli = view?.platform ? PLATFORM_UI[view.platform].cli : ''
    // 第二行：服务器与用的是哪个登录；已勾、读不到的写原因并在行尾给「连接」（宿主不探没勾的地址，不标）
    const chosen = settings.repos.some(repo => repo.path === path)
    const problem = chosen && state !== 'connected'
    const login = view?.account ? t(view.source === 'cli' ? 'settings.viaCli' : 'settings.viaToken', { cli, account: view.account }) : null
    return { id: path, label: candidate.title, warn: problem,
      hint: [candidate.host, problem ? t(`settings.hostShort.${state}`) : login].filter(Boolean).join(' · '),
      ...problem && view && state !== 'unsupported' ? { action: <Button variant="outline" size="sm" onClick={() => manage(view)}>{t('settings.connect')}</Button> } : {} }
  })
  // 用自己填的令牌连上的地址：底部「管理连接」里换令牌或断开（沿用本机登录的没有要管理的）
  const tokenHosts = [...new Set(chosenHosts)].map(hostOf).filter((item): item is GitHostView => item?.source === 'token')

  // 设置页只列收件箱子来源，旧版根来源留给已有投递继续使用。
  const others = listedFeeds(snapshot?.setup).filter(feed => feed.id !== 'inbox')
  const optionSummary = (feed: FeedView, option: FeedOptionView) => {
    const count = picked(feed.id, option.key).length
    return t('settings.optionSummary', { title: localize(option.title, m.locale()), value: count ? t('settings.optionCount', { count: m.n(count) }, count) : t('settings.optionNone') })
  }
  const feedSummary = (feed: FeedView) => {
    // 提供它的插件关着：开关置灰，提示先打开那个插件；选项要等来源在了才能选
    if (!feed.available) return feed.provider ? t('settings.providerOff', { name: localize(feed.provider, m.locale()) }) : t('settings.feedGone')
    // 有命令时显示运行内容和间隔，供用户打开开关前确认。
    const command = feed.inbox?.command ? t('settings.inboxCommand', { minutes: m.n(feed.inbox.intervalMinutes), command: feed.inbox.command }, feed.inbox.intervalMinutes) : null
    // 开着时的问题优先：命令改过要关掉再打开确认（同时列出新命令，用户看过再确认），或连续几轮读取失败
    if (feed.error) return [t(`settings.feedErrors.${feed.error}`), feed.error === 'command-changed' ? command : null].filter(Boolean).join(' ')
    if (feed.inbox) return command
    return feed.provider ? t('settings.providedBy', { name: localize(feed.provider, m.locale()) }) : t('settings.pluginFeed')
  }
  const openFeed = opened && opened.feed !== 'git' ? others.find(feed => feed.id === opened.feed) ?? null : null
  const openOption = openFeed?.options.find(option => option.key === opened?.key) ?? null
  const openInbox = openFeed?.inbox ?? null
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
    const description = feed.inbox && !feed.error ? null : summary
    return <SettingsRow key={feed.id} title={name} {...description ? { description } : {}}
      {...!feed.available ? { className: 'opacity-60' } : isOn(feed.id) && feed.error ? { className: 'settings-row-attention' } : {}}
      action={toggle(feed.id, name, !feed.available)}>
      {feed.inbox && <SummaryLink label={(!feed.error && summary) || t('settings.inboxConfig')} onClick={() => setOpened({ feed: feed.id, key: null })} />}
      {links.length > 0 && <div className="flex flex-wrap gap-x-3">
        {links.map(option => <SummaryLink key={option.key} label={optionSummary(feed, option)} onClick={() => setOpened({ feed: feed.id, key: option.key })} />)}
      </div>}
    </SettingsRow>
  }
  // 顺序：插件提供的来源在前，Git 其次，用户接入的收件箱子来源在后
  return <>
    <SettingsGroup title={title} {...description ? { description } : {}} action={addButton}>
      {others.filter(feed => !feed.inbox).map(feedRow)}
      <SettingsRow title={t('settings.git')} action={toggle('git', t('settings.git'))}>
        <SummaryLink warn={gitUnreadable} label={t(gitUnreadable ? 'settings.gitNotConnected' : 'settings.gitSummary')} onClick={openRepos} />
      </SettingsRow>
      {others.filter(feed => feed.inbox).map(feedRow)}
    </SettingsGroup>

    {openInbox && <Dialog open onOpenChange={value => { if (!value) close() }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{inboxName}</DialogTitle>
          <DialogDescription className="break-all">{openInbox.folder}{openInbox.folder.startsWith('/') ? '/' : '\\'}source.json</DialogDescription>
        </DialogHeader>
        <div>
          <p className="mb-2 text-xs text-muted-foreground">{t('settings.inboxEffectiveConfig')}</p>
          <pre className="max-h-[min(44vh,20rem)] overflow-auto whitespace-pre-wrap break-words rounded-surface-inner border border-border bg-muted/50 p-3 text-xs">{JSON.stringify({
            name: inboxName,
            ...(openInbox.command ? { command: openInbox.command, intervalMinutes: openInbox.intervalMinutes } : {}),
          }, null, 2)}</pre>
        </div>
        <DialogFooter><Button variant="outline" onClick={close}>{t('actions.close')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>}

    <ChoicesDialog open={opened?.feed === 'git'} title={t('settings.git')} description={t('settings.gitDescription')} items={repoItems}
      chosen={settings.repos.map(repo => repo.path)} empty={t('settings.reposEmpty')} messages={messages} onClose={close}
      // 托管地址随勾选的仓库变：宿主保存后重校，新的连接状态随推来的状态到
      onToggle={path => save({ ...settings, repos: settings.repos.some(repo => repo.path === path) ? settings.repos.filter(repo => repo.path !== path) : [...settings.repos, { path }] })}
      actions={tokenHosts.length === 1 ? <Button variant="ghost" size="sm" onClick={() => manage(tokenHosts[0]!)}>{t('settings.manageConnection')}</Button>
        : tokenHosts.length > 1 && <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" className="gap-1">{t('settings.manageConnection')}<IconChevronDown /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
            {tokenHosts.map(item => <DropdownMenuItem key={item.host} onSelect={() => manage(item)}>{item.host} · {item.account}</DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>} />

    <ChoicesDialog open={openFeed !== null && openOption !== null} title={openOption ? localize(openOption.title, m.locale()) : ''}
      description={openOption?.description ? localize(openOption.description, m.locale()) : null} items={choiceItems}
      chosen={openFeed && openOption ? picked(openFeed.id, openOption.key) : []} empty={t('settings.choicesEmpty')} messages={messages} onClose={close}
      onToggle={id => {
        if (!openFeed || !openOption) return
        const chosen = picked(openFeed.id, openOption.key)
        void save({ ...settings, feedOptions: { ...settings.feedOptions, [openFeed.id]: { ...settings.feedOptions[openFeed.id],
          [openOption.key]: chosen.includes(id) ? chosen.filter(item => item !== id) : [...chosen, id] } } })
      }} />

    {tokenHost && <ConnectDialog key={tokenHost.host} host={tokenHost} port={host} messages={messages} onClose={() => setTokenHost(null)}
      onSaved={() => setTokenHost(null)} />}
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
        {/* 与首页同一个分段切换，说明随所选模式换 */}
        <SettingsRow title={t('settings.mode')} description={t(`home.modeHints.${settings.mode}`)}
          action={<SegmentedControl label={t('settings.mode')} value={settings.mode} equalWidth
            options={(['observe', 'auto'] satisfies Settings['mode'][]).map(mode => ({ value: mode, label: t(`settings.modes.${mode}`) }))}
            onValueChange={mode => save({ ...settings, mode })} />} />
        <SettingsRow title={t('settings.evalModel')} description={t('settings.evalModelDescription')}
          action={<Choice value={modelKey(settings.evalModel)} options={models(defaults?.assess ?? null)} onChange={key => save({ ...settings, evalModel: pickModel(key) })} />} />
        <SettingsRow title={t('settings.execModel')} description={t('settings.execModelDescription')}
          action={<Choice value={modelKey(settings.execModel)} options={models(defaults?.execute ?? null)} onChange={key => save({ ...settings, execModel: pickModel(key) })} />} />
      </SettingsGroup>
      <SourcesGroup editor={editor} title={t('settings.sourcesGroup')} description={t('settings.sourcesDescription')} messages={messages} />
    </>)
  }
}
