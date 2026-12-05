/**
 * 设置页：「工作方式」与「来源」两个分组。来源在一张卡片里按 Git、收件箱、插件（其他插件经
 * `ctx.messageFeeds` 注册的，名字后标「插件」）排。每个来源一行：名字、一行状态，右侧是开关与开着时的「设置」，细节（仓库与连接、
 * 插件声明的选项、收件箱的文件夹与格式）都在「设置」弹窗里，仓库与选项直接在弹窗里勾选、勾一项存一次，不再叠一层选择框；只有填令牌另弹一层。注册过、提供它的插件现在关着的来源照样列出，开关置灰并提示先打开
 * 那个插件；选过的值照样记着。另有两个说明弹窗：三种来源的区别，与自己的插件怎样提供来源。整份设置一次保存，宿主校验。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, Input, MarkdownView, openExternal, SettingsGroup, SettingsPage, SettingsRow, Switch,
  useFeatureActions, useMessages, useShellNotice,
} from '@ftai/plugin-sdk/app'
import { InternalUserMark, useInternalFeatureMark } from '@ftai/plugin-sdk-internal/app'
import {
  IconChevronDown, IconCode, IconCopy, IconExternalLink, IconInfoCircle, IconLoader2, IconPlug, IconPlugConnectedX,
  IconPlus, IconSearch, IconSettings,
} from '@tabler/icons-react'
import type { DefaultModels, FeedChoice, FeedOptionView, FeedView, GitHostView, ModelChoice, ModelOption, Platform, RepoCandidate, Settings, SettingsView } from '../../types.ts'
import { localize, RemoteFailure, type HostPort, type Runtime } from './runtime.ts'

export const FEATURE_ID = 'superagent'
const buttonClass = 'h-8 shrink-0 gap-2 px-3'

/** 下拉：值用字符串表示，`options` 为 [值, 文案]。 */
function Choice({ value, options, onChange, disabled }: { value: string; options: [string, string][]; onChange(value: string): void; disabled?: boolean }) {
  const label = options.find(([key]) => key === value)?.[1] ?? value
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button variant="outline" size="lg" className={buttonClass} disabled={disabled}><span className="max-w-48 truncate">{label}</span><IconChevronDown className="size-4" /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
      <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
        {options.map(([key, text]) => <DropdownMenuRadioItem key={key} value={key}>{text}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

/** 弹窗里的勾选行：方框与文字在 label 里，整块可点；行尾的按钮放在 label 外，点它不会连带勾选。 */
function CheckRow({ checked, disabled, label, hint, onToggle, children, action }: {
  checked: boolean; disabled?: boolean; label: string; hint?: string; onToggle(): void; children?: ReactNode; action?: ReactNode
}) {
  return <div className="flex items-center gap-3 px-3 py-2.5">
    <label className={`flex min-w-0 flex-1 items-start gap-3 ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
      <input type="checkbox" className="mt-0.5 shrink-0" checked={checked} disabled={disabled} onChange={onToggle} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{label}</span>
        {hint && <span className="block truncate text-xs text-muted-foreground">{hint}</span>}
        {children}
      </span>
    </label>
    {action}
  </div>
}

/** 已选的排前面；顺序在打开时定下，之后勾选不挪位置，免得行从指针下跑开。 */
const chosenFirst = (ids: string[], chosen: string[]) => [...ids.filter(id => chosen.includes(id)), ...ids.filter(id => !chosen.includes(id))]

/** 按平台的新建令牌页（名称与权限已预填）、令牌样式与本机命令行工具。GitHub 的通知只认经典令牌，要 repo 权限才读得到私有仓库。 */
const PLATFORM_UI: Record<Platform, { tokenPage(host: string): string; placeholder: string; cli: string }> = {
  gitlab: { tokenPage: host => `https://${host}/-/user_settings/personal_access_tokens?name=FtAi&scopes=read_api`, placeholder: 'glpat-…', cli: 'glab' },
  github: { tokenPage: host => `https://${host}/settings/tokens/new?scopes=repo&description=FtAi`, placeholder: 'ghp_…', cli: 'gh' },
}

/** 一个托管地址的连接。没连上时分两步：打开平台的新建令牌页，粘贴后当场校验；平台还没认出（连不上）时只能粘贴。
 * 连上后显示账号，可换令牌或断开（沿用本机命令行工具登录的没有可断开的令牌）。令牌只写不读，这个地址上勾选的仓库共用一个连接。 */
function ConnectDialog({ host, port, onClose, onSaved, messages }: { host: GitHostView | null; port: HostPort; onClose(): void; onSaved(): void; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { setToken(''); setError(null); setBusy(false) }, [host])
  const connected = Boolean(host?.account)
  const platform = host?.platform ?? null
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
  const step = (index: number, title: string, hint: string, body: ReactNode) => <li className="flex gap-3">
    <span className="grid size-6 shrink-0 place-items-center rounded-full border border-border text-xs">{index}</span>
    <div className="min-w-0 flex-1 space-y-2"><div><div className="text-sm">{title}</div><div className="text-xs text-muted-foreground">{hint}</div></div>{body}</div>
  </li>
  return <Dialog open={host !== null} onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{connected ? host?.host : t('settings.connectTitle', { host: host?.host ?? '' })}</DialogTitle>
        <DialogDescription>{connected
          ? t(host?.source === 'cli' ? 'settings.manageCli' : 'settings.manageToken', { account: host?.account ?? '', cli: ui?.cli ?? '' })
          : `${t('settings.connectDescription', { host: host?.host ?? '' })}${platform ? ` ${t(`settings.platforms.${platform}.reads`)}` : ''}`}</DialogDescription>
      </DialogHeader>
      {connected ? <label className="block space-y-1 text-sm"><span>{t('settings.replaceToken')}</span>{input}</label>
        : platform && ui ? <ol className="space-y-4">
          {step(1, t(`settings.platforms.${platform}.step1`), t(`settings.platforms.${platform}.step1Hint`),
            <Button variant="outline" size="lg" className={buttonClass} onClick={() => { if (host) void openExternal(ui.tokenPage(host.host)) }}>
              <IconExternalLink className="size-4" />{t(`settings.platforms.${platform}.openTokenPage`)}</Button>)}
          {step(2, t('settings.connectStep2'), t('settings.connectStep2Hint'), input)}
        </ol> : <label className="block space-y-1 text-sm"><span>{t('settings.tokenLabel')}</span>{input}</label>}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      <DialogFooter>
        {connected && host?.source === 'token' && <Button size="xl" variant="outline" className="group mr-auto gap-2" disabled={busy} onClick={() => run(() => port.clearGitToken(host.host))}><IconPlugConnectedX className="size-4 group-hover:text-destructive" />{t('settings.disconnect')}</Button>}
        <Button size="xl" variant="outline" onClick={onClose}>{t(connected ? 'actions.close' : 'actions.cancel')}</Button>
        <Button size="xl" variant="primary" className="gap-2" disabled={busy || !token.trim()} onClick={() => { if (host) void run(() => port.setGitToken(host.host, token)) }}>{busy && <IconLoader2 className="size-4 animate-spin" />}{t(connected ? 'settings.replace' : 'settings.connect')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

const modelKey = (choice: ModelChoice | null) => choice ? `${choice.provider}\u0000${choice.model}` : ''
/** 仓库行的说明：项目路径与托管地址；自建地址另标平台（公共地址一看便知）。 */
const repoHint = (repo: RepoCandidate | undefined, fallback: string, platformName: (platform: Platform) => string) => {
  if (!repo?.host || !repo.project) return fallback
  const named = repo.platform && repo.platform !== 'unsupported' && repo.host !== 'github.com' && repo.host !== 'gitlab.com'
  return `${repo.project} · ${repo.host}${named ? ` · ${platformName(repo.platform as Platform)}` : ''}`
}
/** 仓库行上这个地址的连接状态：没校验过的地址（刚勾选、宿主还没探）按未连接。 */
const hostState = (host: GitHostView | undefined) => host?.account ? 'connected' : host?.error ?? 'no-token'


/** 弹窗里的条目清单：沿用设置页列表型弹窗的内嵌卡片，行用 SettingsRow。 */
const listClass = 'divide-y divide-border/60 overflow-hidden rounded-surface-inner border border-border/70 bg-card'

/** 收件箱一行的样例，不翻译（字段名与 JSON 本身）。 */
const INBOX_EXAMPLE = '{"id": "1", "text": "…", "thread": "build-42", "priority": "high"}'

/** 开发引导的示例：与插件契约文档「提供消息来源」一节的写法一致。 */
const FEED_EXAMPLE = `import type { Context } from 'cordis'
import type { MessageFeed } from '@ftai/plugin-sdk/host'

const feed: MessageFeed<{ since: number }> = {
  id: 'my-chat',
  name: 'My Chat',
  threadIsTask: false,
  async poll(cursor, signal) {
    const since = cursor?.since ?? Date.now()   // first read: start from now
    const list = await fetchMessages(since, signal)
    return {
      events: list.map(m => ({ id: m.id, thread: m.chatId, text: m.text, at: m.time })),
      cursor: { since: list.at(-1)?.time ?? since },
    }
  },
}

export function apply(ctx: Context) {
  ctx.inject(['messageFeeds'], scope => {
    scope.effect(() => scope.messageFeeds.register(feed))
  })
}`

type Opened = 'types' | 'guide' | 'git' | 'inbox' | { feed: string } | null

export function createSettings(runtime: Runtime, messages: MessageScope) {
  return function SuperagentSettings() {
    const m = useMessages(messages)
    const { t, n } = m
    const { host, snapshot } = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const internalMark = useInternalFeatureMark(FEATURE_ID)
    const actions = useFeatureActions(FEATURE_ID)
    const { showNotice } = useShellNotice()
    const [view, setView] = useState<SettingsView>()
    const [failed, setFailed] = useState(false)
    // 默认模型要问配置中心，不挡页面：没取到前选项上只写「默认」
    const [defaults, setDefaults] = useState<DefaultModels | null>(null)
    // 来源的「设置」与两个说明弹窗；插件来源按 id 记，弹窗里的内容随推来的状态更新
    const [opened, setOpened] = useState<Opened>(null)
    // 插件来源选项的候选（按选项 key）：打开这个来源的「设置」时现取，取的时候为 null，取不到时为 'failed'
    const [choices, setChoices] = useState<Record<string, FeedChoice[] | 'failed' | null>>({})
    // 弹窗里清单的顺序（键为 `repos` 或选项 key），打开或取到候选时按「已选在前」定下
    const [order, setOrder] = useState<Record<string, string[]>>({})
    const [query, setQuery] = useState<Record<string, string>>({})
    const [tokenHost, setTokenHost] = useState<GitHostView | null>(null)
    useEffect(() => {
      let current = true
      setView(undefined); setFailed(false)
      setDefaults(null)
      host?.settingsView().then(value => { if (current) setView(value) }, () => { if (current) setFailed(true) })
      host?.defaultModels().then(value => { if (current) setDefaults(value) }, () => {})
      return () => { current = false }
    }, [host])
    // 打开插件来源的「设置」时取每个选项的候选；换来源或关掉弹窗后迟到的结果不写入
    const openFeedId = typeof opened === 'object' && opened ? opened.feed : null
    const openOptionKeys = (snapshot?.setup.feeds ?? []).find(feed => feed.id === openFeedId)?.options.map(option => option.key).join('\u0000') ?? ''
    useEffect(() => {
      let current = true
      setChoices({}); setQuery({})
      if (openFeedId && host) for (const key of openOptionKeys.split('\u0000').filter(Boolean)) {
        setChoices(all => ({ ...all, [key]: null }))
        host.feedChoices(openFeedId, key).then(value => {
          if (!current) return
          setChoices(all => ({ ...all, [key]: value }))
          setOrder(all => ({ ...all, [key]: chosenFirst(value.map(choice => choice.id), viewRef.current?.settings.feedOptions[openFeedId]?.[key] ?? []) }))
        }, () => { if (current) setChoices(all => ({ ...all, [key]: 'failed' })) })
      }
      return () => { current = false }
    }, [openFeedId, openOptionKeys, host])
    // 模式也能在主动助理页上快捷切换：按推来的状态跟上，免得这里之后整份保存时把它改回去
    const pushedMode = snapshot?.setup.mode
    useEffect(() => {
      if (pushedMode) setView(current => current && current.settings.mode !== pushedMode ? { ...current, settings: { ...current.settings, mode: pushedMode } } : current)
    }, [pushedMode])
    const settings = view?.settings
    // 候选取到时要按当下已选的排序，effect 里读最新的设置
    const viewRef = useRef(view)
    viewRef.current = view
    async function save(next: Settings) {
      if (!host || !view) return
      setView({ ...view, settings: next })
      try {
        const saved = await host.saveSettings(next)
        setView(current => current && { ...current, settings: saved })
      } catch {
        showNotice('error', t('settings.saveFailed'))
        setView(view)
      }
    }
    const copy = (text: string) => navigator.clipboard.writeText(text).then(() => showNotice('success', t('settings.copied')), () => showNotice('error', t('settings.copyFailed')))
    const page = (children: ReactNode) => <SettingsPage title={t('settings.title')} description={t('settings.description')} titleSuffix={internalMark ? <InternalUserMark /> : undefined}
      action={<Button variant="outline" size="lg" className={buttonClass} onClick={() => { actions.openView() }}>{t('page.title')}</Button>}>{children}</SettingsPage>
    if (!host) return page(<SettingsGroup variant="plain"><p className="text-sm leading-6 text-muted-foreground">{t('settings.off')}</p></SettingsGroup>)
    if (!settings || !view) return page(<SettingsGroup variant="plain"><p className="text-sm text-muted-foreground" role="status">{failed ? t('settings.loadFailed') : ''}</p></SettingsGroup>)
    const label = (model: ModelOption) => `${model.name} · ${model.providerName}`
    const listed = view.models.map((model): [string, string] => [modelKey(model), label(model)])
    // 不选时用开发者给的默认，选项上写明是哪个模型
    const models = (fallback: ModelOption | null): [string, string][] => [['', fallback ? t('settings.defaultModel', { name: label(fallback) }) : t('settings.defaultModelUnknown')], ...listed]
    const pickModel = (key: string): ModelChoice | null => {
      const model = view.models.find(item => modelKey(item) === key)
      return model ? { provider: model.provider, model: model.model } : null
    }
    const candidates = new Map(view.repos.map(repo => [repo.path, repo]))
    // 连接状态随推来的状态走（宿主定时与改动后重校）；刚勾选、还没校验的地址按未连接
    const hosts = snapshot?.setup.hosts ?? []
    const platformName = (platform: Platform) => t(`settings.platforms.${platform}.name`)
    const picked = (feed: string, key: string) => settings.feedOptions[feed]?.[key] ?? []
    const isOn = (id: string) => settings.feeds[id] === true
    /** 来源行右侧：开着且有细节可配时先放「设置」，开关始终在最右（规范「设置行右侧控件」）。 */
    const sourceAction = (id: string, name: string, open: (() => void) | null, disabled = false) => <>
      {open && isOn(id) && <Button variant="outline" size="lg" className={buttonClass} onClick={open}>{t('settings.configure')}</Button>}
      <Switch checked={isOn(id)} disabled={disabled} aria-label={name} onCheckedChange={on => save({ ...settings, feeds: { ...settings.feeds, [id]: on } })} />
    </>

    // Git 行的状态：勾选仓库用到的地址里没连上的，一个时写地址与原因，几个时写个数；有问题整行警示
    const gitOn = isOn('git')
    const repoHosts = [...new Set(settings.repos.map(repo => candidates.get(repo.path)?.host).filter((item): item is string => Boolean(item)))]
    const problems = repoHosts.map(item => ({ host: item, state: hostState(hosts.find(entry => entry.host === item)) })).filter(item => item.state !== 'connected')
    const gitSummary = !gitOn ? t('settings.gitSummaryOff')
      : settings.repos.length === 0 ? t('settings.noRepos')
      : [t('settings.reposSummary', { count: n(settings.repos.length) }, settings.repos.length),
        ...problems.length === 1 ? [t('settings.hostProblem', { host: problems[0]!.host, reason: t(`settings.hostShort.${problems[0]!.state}`) })]
          : problems.length > 1 ? [t('settings.hostProblems', { count: n(problems.length) })] : []].join(' · ')
    const gitAttention = gitOn && (settings.repos.length === 0 || problems.length > 0)

    // 别的插件注册的来源（含注册过、现在不在的）；开关与选的值照样记着，再注册时沿用
    const others = (snapshot?.setup.feeds ?? []).filter(feed => !feed.builtin)
    const optionSummary = (feed: FeedView, option: FeedOptionView) => {
      const count = picked(feed.id, option.key).length
      return t('settings.optionSummary', { title: localize(option.title, m.locale()), value: count ? t('settings.optionCount', { count: n(count) }, count) : t('settings.optionNone') })
    }
    const feedSummary = (feed: FeedView) => {
      // 提供它的插件关着：开关置灰，提示先打开那个插件；选项要等来源在了才能选
      if (!feed.available) return feed.provider ? t('settings.providerOff', { name: localize(feed.provider, m.locale()) }) : t('settings.feedGone')
      return [feed.provider ? t('settings.providedBy', { name: localize(feed.provider, m.locale()) }) : null,
        ...isOn(feed.id) ? feed.options.map(option => optionSummary(feed, option)) : []].filter(Boolean).join(' · ') || t('settings.pluginFeed')
    }
    const openFeed = typeof opened === 'object' && opened ? others.find(feed => feed.id === opened.feed) ?? null : null

    const inbox = snapshot?.setup.inbox ?? ''
    const close = () => setOpened(null)
    // 插件来源的名字后标「插件」，与 Git、收件箱区分
    const pluginTag = <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">{t('settings.kinds.plugin')}</span>
    const step = (index: number, title: string, hint: string, body?: ReactNode) => <li className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full border border-border text-xs">{index}</span>
      <div className="min-w-0 flex-1 space-y-2"><div><div className="text-sm">{title}</div><div className="text-xs text-muted-foreground">{hint}</div></div>{body}</div>
    </li>

    return page(<>
      <SettingsGroup title={t('settings.workGroup')}>
        <SettingsRow title={t('settings.mode')} description={t('settings.modeDescription')}
          action={<Choice value={settings.mode} options={[['observe', t('settings.modes.observe')], ['auto', t('settings.modes.auto')]]} onChange={mode => save({ ...settings, mode: mode as Settings['mode'] })} />} />
        <SettingsRow title={t('settings.evalModel')} description={t('settings.evalModelDescription')}
          action={<Choice value={modelKey(settings.evalModel)} options={models(defaults?.assess ?? null)} onChange={key => save({ ...settings, evalModel: pickModel(key) })} />} />
        <SettingsRow title={t('settings.execModel')} description={t('settings.execModelDescription')}
          action={<Choice value={modelKey(settings.execModel)} options={models(defaults?.execute ?? null)} onChange={key => save({ ...settings, execModel: pickModel(key) })} />} />
      </SettingsGroup>
      <SettingsGroup title={t('settings.sourcesGroup')} description={t('settings.sourcesDescription')}
        action={<Button variant="outline" size="lg" className={buttonClass} onClick={() => setOpened('types')}><IconInfoCircle className="size-4" />{t('settings.aboutSources')}</Button>}>
        <SettingsRow title={t('settings.git')} description={gitSummary}
          {...gitAttention ? { className: 'settings-row-attention' } : {}}
          action={sourceAction('git', t('settings.git'), () => {
            setOrder(all => ({ ...all, repos: chosenFirst([...new Set([...settings.repos.map(repo => repo.path), ...view.repos.map(repo => repo.path)])], settings.repos.map(repo => repo.path)) }))
            setOpened('git')
          })} />
        <SettingsRow title={t('settings.inbox')} description={isOn('inbox') && inbox ? inbox : t('settings.inboxSummaryOff')}
          action={sourceAction('inbox', t('settings.inbox'), () => setOpened('inbox'))} />
        {others.map(feed => {
          const name = localize(feed.name, m.locale())
          return <SettingsRow key={feed.id} title={name} titleSuffix={pluginTag} description={feedSummary(feed)}
            {...feed.available ? {} : { className: 'opacity-60' }}
            action={sourceAction(feed.id, name, feed.available && feed.options.length ? () => setOpened({ feed: feed.id }) : null, !feed.available)} />
        })}
        {others.length === 0
          ? <SettingsRow title={t('settings.pluginsEmpty')} description={t('settings.pluginsEmptyHint')}
            action={<Button variant="outline" size="lg" className={buttonClass} onClick={() => setOpened('guide')}><IconCode className="size-4" />{t('settings.guideOpen')}</Button>} />
          : <div className="px-4 py-2"><Button variant="ghost" size="lg" className="-ml-2 h-8 gap-2 px-2 text-muted-foreground" onClick={() => setOpened('guide')}><IconPlus className="size-4" />{t('settings.guideTitle')}</Button></div>}
      </SettingsGroup>

      <Dialog open={opened === 'types'} onOpenChange={value => { if (!value) close() }}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle>{t('settings.sourcesGroup')}</DialogTitle><DialogDescription>{t('settings.typesDescription')}</DialogDescription></DialogHeader>
          <div className={listClass}>
            <SettingsRow title={t('settings.git')} description={t('settings.typesGit')} />
            <SettingsRow title={t('settings.inbox')} description={t('settings.typesInbox')} />
            <SettingsRow title={t('settings.kinds.plugin')} description={t('settings.typesPlugin')} />
          </div>
          <DialogFooter><Button size="xl" variant="primary" onClick={close}>{t('actions.close')}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={opened === 'guide'} onOpenChange={value => { if (!value) close() }}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle>{t('settings.guideTitle')}</DialogTitle><DialogDescription>{t('settings.guideDescription')}</DialogDescription></DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto">
            <ol className="space-y-4">
              {step(1, t('settings.guideStep1'), t('settings.guideStep1Hint'))}
              {step(2, t('settings.guideStep2'), t('settings.guideStep2Hint'))}
              {step(3, t('settings.guideStep3'), t('settings.guideStep3Hint'), <MarkdownView className="min-w-0 text-xs" source={`\`\`\`ts\n${FEED_EXAMPLE}\n\`\`\``} />)}
            </ol>
            <p className="mt-4 text-xs text-muted-foreground">{t('settings.guideMore')}</p>
          </div>
          <DialogFooter>
            <Button size="xl" variant="primary" onClick={close}>{t('actions.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={opened === 'git'} onOpenChange={value => { if (!value) close() }}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle>{t('settings.git')}</DialogTitle><DialogDescription>{t('settings.gitDescription')}</DialogDescription></DialogHeader>
          {(order.repos ?? []).length === 0 ? <p className="text-sm text-muted-foreground">{t('settings.reposEmpty')}</p>
            : <div className={`${listClass} max-h-[55vh] overflow-y-auto`}>{(order.repos ?? []).map(path => {
              const candidate = candidates.get(path)
              const chosen = settings.repos.some(repo => repo.path === path)
              // 没有认得的远程仓库、不在 GitLab 或 GitHub 上的不能勾；已勾的照样能取消
              const unusable = !candidate?.host || candidate.platform === 'unsupported'
              const hint = candidate?.platform === 'unsupported' ? t('settings.unsupportedRepo') : repoHint(candidate, unusable ? t('settings.noRemote') : path, platformName)
              // 勾上的仓库才显示连接：托管地址的连接并进每个仓库行，同一地址的几行显示同一个状态，从哪一行连都连上整个地址
              const gitHost = chosen ? hosts.find(item => item.host === candidate?.host) : undefined
              const state = chosen && !unusable ? hostState(gitHost) : null
              const status = state === 'connected'
                ? t(gitHost?.source === 'cli' ? 'settings.hostCli' : 'settings.hostToken', { account: gitHost?.account ?? '', cli: gitHost?.platform ? PLATFORM_UI[gitHost.platform].cli : '' })
                : state ? t(`settings.hostErrors.${state}`) : null
              // 不是 GitLab 或 GitHub 的地址连不上，不给连接按钮；刚勾选、宿主还没探到的地址等推来的状态
              const Connect = state === 'connected' ? IconSettings : state && state !== 'unsupported' ? IconPlug : null
              const connectLabel = state === 'connected' ? 'settings.manageConnection' : state === 'no-token' ? 'settings.connect' : 'settings.reconnect'
              return <div key={path} className={state === 'unauthorized' || state === 'unreachable' ? 'settings-row-attention' : undefined}>
                <CheckRow checked={chosen} disabled={unusable && !chosen} label={candidate?.title ?? path} hint={hint}
                  // 托管地址随勾选的仓库变：宿主保存后重校，新的连接状态随推来的状态到
                  onToggle={() => save({ ...settings, repos: chosen ? settings.repos.filter(repo => repo.path !== path) : [...settings.repos, { path }] })}
                  action={Connect && gitHost && <Button variant={state === 'no-token' ? 'primary' : 'outline'} size="lg" className={buttonClass} onClick={() => setTokenHost(gitHost)}><Connect className="size-4" />{t(connectLabel)}</Button>}>
                  {status && <span className={`block break-words text-xs ${state === 'no-token' ? 'text-warning' : 'text-muted-foreground'}`}>{status}</span>}
                </CheckRow>
              </div>
            })}</div>}
          <DialogFooter><Button size="xl" variant="primary" onClick={close}>{t('actions.close')}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={opened === 'inbox'} onOpenChange={value => { if (!value) close() }}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle>{t('settings.inbox')}</DialogTitle><DialogDescription>{t('settings.inboxDescription')}</DialogDescription></DialogHeader>
          <div className="space-y-1.5">
            <div className="text-xs text-muted-foreground">{t('settings.inboxFolder')}</div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs" title={inbox}>{inbox}</code>
              <Button variant="outline" size="lg" className={buttonClass} disabled={!inbox} onClick={() => { void copy(inbox) }}><IconCopy className="size-4" />{t('settings.inboxCopy')}</Button>
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="text-xs text-muted-foreground">{t('settings.inboxFormat')}</div>
            <code className="block overflow-x-auto whitespace-pre rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs">{INBOX_EXAMPLE}</code>
          </div>
          <div className={listClass}>
            <SettingsRow title={t('settings.inboxRequired')} description={t('settings.inboxRequiredHint')} />
            <SettingsRow title={t('settings.inboxOptional')} description={t('settings.inboxOptionalHint')} />
          </div>
          <DialogFooter><Button size="xl" variant="primary" onClick={close}>{t('actions.close')}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={openFeed !== null} onOpenChange={value => { if (!value) close() }}>
        <DialogContent className="max-w-xl">
          {openFeed && <>
            <DialogHeader><DialogTitle>{localize(openFeed.name, m.locale())}</DialogTitle>
              {openFeed.provider && <DialogDescription>{t('settings.feedDialogDescription', { name: localize(openFeed.provider, m.locale()) })}</DialogDescription>}</DialogHeader>
            {openFeed.options.map(option => {
              const list = choices[option.key]
              const chosen = picked(openFeed.id, option.key)
              const labels = new Map(Array.isArray(list) ? list.map(choice => [choice.id, choice.label || choice.id]) : [])
              const filter = (query[option.key] ?? '').trim().toLowerCase()
              const ids = (order[option.key] ?? []).filter(id => labels.has(id) && (!filter || labels.get(id)!.toLowerCase().includes(filter)))
              // 勾一项就整份保存一次，不另设保存按钮
              const toggle = (id: string) => save({ ...settings, feedOptions: { ...settings.feedOptions, [openFeed.id]: { ...settings.feedOptions[openFeed.id],
                [option.key]: chosen.includes(id) ? chosen.filter(item => item !== id) : [...chosen, id] } } })
              return <div key={option.key} className="space-y-2">
                <div>
                  <div className="text-sm font-medium">{localize(option.title, m.locale())}</div>
                  {option.description && <div className="text-xs text-muted-foreground">{localize(option.description, m.locale())}</div>}
                </div>
                {Array.isArray(list) && list.length > 0 && <div className="relative">
                  <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input className="pl-9" value={query[option.key] ?? ''} placeholder={t('settings.searchChoices', { count: n(list.length) })} aria-label={t('settings.searchChoices', { count: n(list.length) })}
                    onChange={event => setQuery(all => ({ ...all, [option.key]: event.target.value }))} />
                </div>}
                <div className={`${listClass} h-[min(48vh,22rem)] overflow-y-auto`}>
                  {list === null || list === undefined ? <p className="grid h-full place-items-center text-sm text-muted-foreground" role="status"><IconLoader2 className="size-4 animate-spin" /></p>
                    : list === 'failed' ? <p className="grid h-full place-items-center text-sm text-muted-foreground">{t('settings.choicesFailed')}</p>
                    : list.length === 0 ? <p className="grid h-full place-items-center text-sm text-muted-foreground">{t('settings.choicesEmpty')}</p>
                    : ids.length === 0 ? <p className="grid h-full place-items-center text-sm text-muted-foreground">{t('settings.choicesNoMatch')}</p>
                    : ids.map(id => <CheckRow key={id} checked={chosen.includes(id)} label={labels.get(id)!} onToggle={() => toggle(id)} />)}
                </div>
                <div className="text-xs text-muted-foreground">{chosen.length ? t('settings.optionCount', { count: n(chosen.length) }, chosen.length) : t('settings.optionNone')}</div>
              </div>
            })}
            <DialogFooter><Button size="xl" variant="primary" onClick={close}>{t('actions.close')}</Button></DialogFooter>
          </>}
        </DialogContent>
      </Dialog>

      <ConnectDialog host={tokenHost} port={host} messages={messages} onClose={() => setTokenHost(null)}
        onSaved={() => setTokenHost(null)} />
    </>)
  }
}
