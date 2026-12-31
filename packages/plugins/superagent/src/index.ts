/**
 * 主动助理（服务 `ctx.ftaiSuperagent`，remote 命名空间 `ftaiSuperagent`；开着时才有 `ctx.messageFeeds`）：盯着 Git、收件箱与别的插件注册的消息来源，发现需要用户处理的事，
 * 先在本地做完能做的，再在桌面端汇报。另注册配置来源的工具与 Skill（`source-tools.ts`），用户在对话里接入、开关来源。产品约束
 *
 * - 一方功能、不常驻：用户在「功能与插件」停用后两半都不加载，入口、页面与设置一起消失，数据留着，重新启用后照旧。
 * - 开着时也要用户打开至少一个来源才干活（`isRunning`）：来源默认全关，一个都没开时不读来源、不调模型、不派发排队的事。
 * - 数据在插件自己的存储域里（`store.ts`），外部动作先写记录再执行。
 * @module @ftai/plugin-superagent
 */
import type { Context } from 'cordis'
import { Remote, RemoteError, TypertRemoteService, type ToolExecution } from '@ftai/plugin-sdk/host'
import type {} from '@ftai/plugin-sdk-internal/host'
import { Account } from './account.ts'
import { MainChat } from './chat.ts'
import { Evaluator } from './eval.ts'
import { Executor, Paused } from './executor.ts'
import { MEMORY_MAX, MemoryStore } from './memory.ts'
import { Revisitor } from './revisit.ts'
import { dropClosed, pruneRecords, ticketsOf, ticketsOnlyFrom } from './routing.ts'
import { defaultModel } from './models.ts'
import { collectFeeds, FEED_POLL_MS, Feeds } from './feeds.ts'
import { HostError } from './sources/hosting.ts'
import { ANY_HOST, GitFeed } from './sources/git-feed.ts'
import { clipDescription, COMMAND_MAX, INBOX_MAX_BYTES, inboxFeed, INBOX_PREFIX, isWritableFile, readSourceConfig, runFetch, SOURCE_FILE, sourceFingerprint, STATE_FOLDER, SUB_FOLDER, subFolders, subSourceFeed, watchInbox, type SubSourceConfig } from './sources/inbox.ts'
import { Desk } from './desk.ts'
import { SOURCES_SKILL, sourceTools, type Confirmed, type InboxSourceInput, type InboxSourceResult, type SourceInfo, type SourceOptionInfo, type SourceTokenInput, type TrialResult } from './source-tools.ts'
import { SourceTokens } from './source-tokens.ts'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { repoRemote } from './repos.ts'
import { validateSettings, withAdded } from './settings.ts'
import { DOMAIN, patchState, state, type Store } from './store.ts'
import { changesOnly, snapshot } from './snapshot.ts'
import { answerLookback, holdClosed, switched } from './lookback.ts'
import { deskTools, memoryTools } from './tools.ts'
import { UI_LOCALES, type DefaultModels, type FeedChoice, type FeedView, type Localized, type Mode, type GitHostView, type ModelChoice, type ModelOption, type RepoCandidate, type Settings, type SettingsView, type LeftoverBranch, type SnapshotUpdate, type TicketAction, type Trigger, type UiLocale } from './types.ts'
import { CATCH_UP_MS, isFeedOn, isRunning } from './feed-on.ts'

export type * from './types.ts'

declare module 'cordis' {
  interface Context {
    ftaiSuperagent: Superagent
  }
}

/** 页面能发的工单操作：remote 传来的名字只认这几个，免得调到执行器的其他方法。 */
const TICKET_ACTIONS: readonly TicketAction[] = ['accept', 'dismiss', 'resume']
/** 来源选项给模型的候选上限：聊天类来源的群可能上千个，按名字过滤后再取。 */
const OPTION_CHOICES_MAX = 200
/** 试读给模型看前几条、每条正文多少字。 */
const TRIAL_SHOWN = 5
const TRIAL_TEXT_MAX = 500
/** 令牌弹框上令牌名称最多多少字。 */
const TOKEN_NAME_MAX = 40

export class Superagent extends TypertRemoteService {
  static inject = ['storageDomain', 'workspaceRegistry', 'llm', 'credentials', 'agents', 'workingDirectory', 'permissionPresets', 'ftaiWorktrees', 'ftaiConfiguredModels', 'localInstall', 'sessionLog', 'sessionQuery', 'userQuestions', 'ftaiAccount', 'compaction', 'tools']

  /**
   * 本插件自己的上下文。不能用 `this.ctx`：界面经 remote 调进来时 cordis 让方法里的 `this.ctx` 指向调用方，
   * 挂在上面的注册就归了调用方。
   */
  private readonly home: Context
  private readonly store: Promise<Store>
  private readonly git: GitFeed
  private readonly feeds: Feeds
  /** 收件箱目录：插件数据目录下的 `inbox/`。 */
  private readonly inboxDir: string
  private readonly evaluator: Promise<Evaluator>
  private readonly executor: Promise<Executor>
  private readonly revisitor: Promise<Revisitor>
  /** 当前账户与它的记忆。 */
  private readonly account: Account
  private readonly chat: Promise<MainChat>
  private readonly desk: Promise<Desk>
  /** 正在核对项目列表。 */
  private checkingProjects = false
  /** 用户在本机的确认框里见过说明、确认移除的项目。 */
  private readonly confirmedProjects = new Set<string>()
  /** 记录变了时通知（界面的状态流）。 */
  private readonly listeners = new Set<() => void>()
  /** 收件箱的子来源（id → 文件夹、读到的配置与撤销函数），随子文件夹增删，见 {@link syncInbox}。 */
  private readonly subSources = new Map<string, { folder: string; config: SubSourceConfig; dispose: () => void }>()
  /** 子来源的令牌与等用户填的弹框。 */
  private readonly tokens: SourceTokens
  /** 用户在哪个对话里给哪个关着的来源填过令牌或同意过试读 → 那一刻的指纹：内容没变时在那里试读不再问。只在内存里。 */
  private readonly trialAgreed = new Map<string, string>()
  /** 同步子来源串行执行：监听事件来得密，并发的两轮会把同一个来源加两次。 */
  private inboxSync: Promise<void> = Promise.resolve()

  constructor(ctx: Context) {
    super(ctx, 'ftaiSuperagent')
    this.home = ctx
    // 先定下关闭期间的消息要不要等用户决定，再开始读来源：来源、评估都等这个 store
    this.store = ctx.storageDomain.open(DOMAIN).then(async store => {
      await holdClosed(store, Date.now()).catch((error: unknown) => ctx.logger.warn(`superagent: check closed time failed: ${String(error)}`))
      return store
    })
    // 打开失败只记日志；remote 调用照样拒绝，界面显示失败
    this.store.catch((error: unknown) => ctx.logger.warn(`superagent: open storage failed: ${String(error)}`))
    // ponytail: 启动时删掉 30 天前、没进工单的事件；量大了再按时间分表
    void this.store.then(async store => {
      const before = Date.now() - 30 * 86_400_000
      for (const [id, trigger] of store.table('triggers').entries()) {
        if (trigger.at < before && !ticketsOf(trigger).length && trigger.status !== 'pending') await store.table('triggers').delete(id)
      }
    }).catch(() => {})
    this.git = new GitFeed(ctx, this.store)
    this.tokens = new SourceTokens(ctx.credentials, () => this.changed())
    this.inboxDir = join(ctx.localInstall.dataDir, 'inbox')
    this.feeds = new Feeds(ctx, this.store, triggers => this.onTriggers(triggers), () => this.changed())
    this.account = new Account(ctx, new MemoryStore(join(ctx.localInstall.dataDir, 'memory')), () => { void this.chat.then(chat => chat.refresh(), () => {}) })
    const { account } = this
    this.desk = this.store.then(store => new Desk(ctx, store, { executor: () => this.executor, repos: () => this.localRepos(store) }))
    this.chat = Promise.all([this.store, this.desk]).then(([store, desk]) => new MainChat(ctx, store, account, { changed: () => this.changed(), desk, projects: () => this.projects(), sources: async () => (await this.sourceInfos()).filter(source => source.enabled).map(source => source.name) }))
    this.evaluator = this.store.then(store => new Evaluator(ctx, store, {
      memory: () => account.context(),
      git: async host => this.git.clientForRepos(host, (await this.localRepos(store)).keys()),
      feedTools: () => this.feeds.tools(state(store).settings),
      blockedTools: () => this.feeds.blockedTools(store),
      hints: () => this.feeds.hints(state(store).settings),
      repos: () => this.localRepos(store),
      projects: () => this.localProjects(),
      changed: () => this.changed(),
    }))
    this.executor = this.store.then(store => new Executor(ctx, store, {
      memory: agentCtx => account.workContext(agentCtx),
      memoryTools: () => this.memoryTools(true),
      memoryRoot: account.memory.root,
      git: async host => this.git.clientForRepos(host, (await this.localRepos(store)).keys()),
      hints: () => this.feeds.hints(state(store).settings),
      blockedTools: () => this.feeds.blockedTools(store),
      repos: () => this.localRepos(store),
      projects: () => this.localProjects(),
      // 宿主不给数据目录的根，从插件自己的数据目录（<根>/plugin-data/<插件>）往上推
      appData: dirname(dirname(ctx.localInstall.dataDir)),
      reassess: () => { void this.evaluator.then(evaluator => evaluator.kick(), () => {}) },
      changed: () => this.changed(),
    }))
    this.revisitor = this.store.then(store => new Revisitor(ctx, store, {
      account,
      revisit: async (id, reason) => (await this.executor).revisit(id, reason),
      busy: async () => (await this.executor).busy,
      changed: () => this.changed(),
    }))
    // 启动时续上开着的工单、接着评估上次留下的候选；应用关着时移除的项目在续上之前清理
    void this.executor.then(async executor => { await this.projectsChanged(); await executor.resumeAll() }).catch((error: unknown) => ctx.logger.warn(`superagent: resume failed: ${String(error)}`))
    void this.evaluator.then(evaluator => evaluator.kick(), () => {})
    ctx.on('ftai-account/user-changed', userId => {
      account.switched(userId)
      void this.chat.then(chat => chat.switched(), () => {})
      void this.revisitor.then(revisitor => revisitor.signedIn()).catch(() => {})
    })
    ctx.effect(() => () => {
      void this.chat.then(chat => chat.dispose(), () => {})
      void this.evaluator.then(evaluator => evaluator.dispose(), () => {})
      void this.executor.then(executor => executor.dispose(), () => {})
      void this.revisitor.then(revisitor => revisitor.dispose(), () => {})
      this.feeds.dispose()
    }, 'superagent: lifetime')
    // 别的插件经 `ctx.messageFeeds` 注册的来源
    ctx.inject(['messageFeedRegistry'], scope => { collectFeeds(scope, this.feeds) })
    ctx.effect(() => {
      const timer = setInterval(() => { this.feeds.tick(); this.heartbeat().catch((error: unknown) => ctx.logger.warn(`superagent: heartbeat failed: ${String(error)}`)) }, FEED_POLL_MS)
      return () => clearInterval(timer)
    }, 'superagent: feed poll')
    // Git：检查中发现令牌失效会丢掉缓存的连接，每轮之后重算连接状态（第一轮也给页面一份初始状态）
    const git = this.git
    ctx.effect(() => this.feeds.add({
      id: git.id, name: git.name, threadIsTask: git.threadIsTask, tools: git.tools, hint: git.hint,
      since: at => ({ [ANY_HOST]: { since: at } }),
      poll: async (cursor, signal) => {
        // 项目里新加的仓库先勾上，这一轮就读
        await this.syncRepos().catch(() => {})
        try {
          return await git.poll(cursor as Parameters<GitFeed['poll']>[0], signal)
        } finally {
          void this.refreshHosts().catch(() => {})
        }
      },
    }, true), 'superagent: git feed')
    // 收件箱：目录有变化时读一轮，另随每分钟一轮兜底
    const inbox = this.inboxDir
    ctx.effect(() => this.feeds.add(inboxFeed(inbox, line => ctx.logger.warn(line)), true), 'superagent: inbox feed')
    // 子文件夹各是一个来源：启动时与目录（含子文件夹）有变化时同步，然后读一轮收件箱的全部来源
    void this.syncInbox()
    ctx.effect(() => {
      const stop = watchInbox(inbox, () => {
        void this.syncInbox().then(() => {
          for (const id of ['inbox', ...this.subSources.keys()]) void this.feeds.poll(id)
        })
      })
      return () => { void stop.then(close => close()) }
    }, 'superagent: inbox watch')
    // 配置来源的工具与 Skill：用户在对话里接入、开关来源。按需加载（全局工具的默认），索引表里合成一行
    ctx.inject(['tools'], scope => {
      const disposers = [...sourceTools({
        list: () => this.sourceInfos(),
        enable: (id, exec) => this.confirmEnable(id, exec),
        disable: id => this.setFeed(id, false),
        remove: async (id, exec) => {
          const name = this.subSource(id).config.name
          const answer = await this.confirm(exec, { 'zh-CN': `移除「${name}」？`, 'en-US': `Remove "${name}"?` }, { 'zh-CN': '移除', 'en-US': 'Remove' },
            await this.sourceRemoval(id)
              ? { 'zh-CN': '相关事项和尚未合并的代码改动将一并删除，无法恢复。', 'en-US': 'Related items and their unmerged code changes will also be deleted. This cannot be undone.' }
              : { 'zh-CN': '相关事项将一并删除，无法恢复。', 'en-US': 'Related items will also be deleted. This cannot be undone.' })
          if (answer.agreed) await this.removeInbox(id)
          return answer
        },
        saveInbox: input => this.saveInbox(input),
        askToken: (id, input, exec) => this.askToken(id, input, exec),
        tryRun: (id, exec) => this.tryRun(id, exec),
        options: (id, query) => this.sourceOptions(id, query),
        setOption: (id, key, values) => this.setSourceOption(id, key, values),
      }).map(tool => scope.tools.register(tool)),
      ...this.memoryTools(false).map(tool => scope.tools.register(tool)),
      // 一个插件只有一行说明，几类用途合在一起写
      scope.tools.describe({ purpose: 'The user names or clearly means the proactive assistant: tells it what to bring up, leave alone, ask about or handle on its own from now on, gives it a task, asks about or acts on its tickets, asks why it did not bring something up, or wants to see, connect, change, remove, turn on or off, or configure its message sources. Work asked for without naming it is done in this conversation; when unclear, ask' })]
      let gone = false
      void this.desk.then(desk => { if (!gone) disposers.push(...deskTools(desk).map(tool => scope.tools.register(tool))) }, () => {})
      scope.effect(() => () => { gone = true; for (const dispose of disposers) dispose() }, 'superagent: source tools')
    })
    ctx.inject(['skills'], scope => { scope.skills.register(SOURCES_SKILL) })
  }

  /**
   * 按收件箱下的子文件夹增删子来源；名字改了时撤掉重加（来源的名字在加入时定下），命令与间隔改了只更新显示用的配置。
   * 读不出目录时什么也不改。
   */
  private syncInbox(): Promise<void> {
    const warn = (line: string) => this.home.logger.warn(line)
    this.inboxSync = this.inboxSync.then(async () => {
      const seen = new Set<string>()
      let changed = false
      for (const name of await subFolders(this.inboxDir)) {
        const id = `${INBOX_PREFIX}${name}`
        const folder = join(this.inboxDir, name)
        const config = await readSourceConfig(folder, name)
        seen.add(id)
        const current = this.subSources.get(id)
        if (current && current.config.name === config.name) {
          if (JSON.stringify(current.config) !== JSON.stringify(config)) { current.config = config; changed = true }
          continue
        }
        current?.dispose()
        const dispose = this.feeds.add(subSourceFeed(folder, id, config.name, {
          warn, token: () => this.tokens.get(id), approved: async () => state(await this.store).approvedCommands[id] ?? null,
        }), true)
        this.subSources.set(id, { folder, config, dispose })
      }
      for (const [id, sub] of this.subSources) {
        if (seen.has(id)) continue
        sub.dispose()
        this.subSources.delete(id)
        changed = true
      }
      // 文件夹删掉就是删掉这个来源：开关与游标一起清掉，不像插件来源那样留着等它回来
      // （留着会占设置里来源开关的上限；同名文件夹再建时从关着开始）。按存储里的找，应用关着时删掉的也清。
      // 读目录出错时 subFolders 抛错、走不到这里，不会把开关全清掉
      const store = await this.store
      const stale = (record: Record<string, unknown>) => Object.keys(record).some(id => id.startsWith(INBOX_PREFIX) && !seen.has(id))
      const current = state(store)
      // 令牌跟着来源走：同名文件夹再建时是另一个来源，不能拿到旧令牌
      for (const id of Object.keys(current.settings.feeds)) {
        if (id.startsWith(INBOX_PREFIX) && !seen.has(id)) await this.tokens.forget(id).catch((error: unknown) => warn(`superagent: forget token of ${id} failed: ${String(error)}`))
      }
      if (stale(current.settings.feeds) || stale(current.cursors) || stale(current.readFrom) || stale(current.feedsOnAt) || stale(current.approvedCommands)) {
        await patchState(store, latest => {
          const keep = <T>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([id]) => !id.startsWith(INBOX_PREFIX) || seen.has(id)))
          return { settings: { ...latest.settings, feeds: keep(latest.settings.feeds) }, cursors: keep(latest.cursors), readFrom: keep(latest.readFrom), feedsOnAt: keep(latest.feedsOnAt), approvedCommands: keep(latest.approvedCommands) }
        })
        changed = true
      }
      // 新接入的记一项关着的开关：来源列表按开关项的先后（添加的先后）排。记满了不再记，照样列在最后
      if ([...seen].some(id => !Object.hasOwn(state(store).settings.feeds, id))) {
        await patchState(store, latest => ({ settings: { ...latest.settings, feeds: withAdded(latest.settings.feeds, [...seen]) } }))
        changed = true
      }
      if (changed) this.changed()
    }).catch((error: unknown) => warn(`superagent: inbox sync failed: ${String(error)}`))
    return this.inboxSync
  }

  /** 各子来源此刻的指纹（命令加脚本，见 `sourceFingerprint`），改开关之前算好交给 {@link switched}。 */
  private async fingerprints(): Promise<Map<string, string>> {
    return new Map(await Promise.all([...this.subSources].map(async ([id, sub]) => [id, await sourceFingerprint(sub.folder)] as const)))
  }

  /** 用户同意按 `print` 这份内容继续运行一个开着的子来源。 */
  private async approve(id: string, print: string): Promise<void> {
    await patchState(await this.store, current => isFeedOn(current.settings, id) ? { approvedCommands: { ...current.approvedCommands, [id]: print } } : {})
  }

  /** 来源列表：带上打开的时间，收件箱的子来源带上说明、文件夹与命令。 */
  private feedList(store: Store): FeedView[] {
    const { feedsOnAt } = state(store)
    return this.feeds.list(store).map(feed => {
      const sub = this.subSources.get(feed.id)
      const at = feedsOnAt[feed.id]
      return {
        ...feed, ...at === undefined ? {} : { enabledAt: at },
        ...sub ? { inbox: { folder: sub.folder, description: sub.config.description, command: sub.config.command, intervalMinutes: sub.config.intervalMinutes } } : {},
      }
    })
  }

  /** 给模型看的来源列表，名字按应用界面的语言（与设置页一致）。收件箱根目录（旧版的放法）只在开着时列出，同设置页。 */
  private async sourceInfos(): Promise<SourceInfo[]> {
    const store = await this.store
    const { locale } = state(store)
    return Promise.all(this.feedList(store).filter(feed => feed.id !== 'inbox' || feed.enabled).map(async feed => ({
      id: feed.id,
      name: typeof feed.name === 'string' ? feed.name : locale ? feed.name[locale] : `${feed.name['en-US']} (${feed.name['zh-CN']})`,
      kind: feed.id === 'git' ? 'git' : feed.id === 'inbox' || feed.inbox ? 'inbox' : 'plugin',
      enabled: feed.enabled,
      available: feed.available,
      error: feed.error,
      ...feed.inbox ? { description: feed.inbox.description, folder: feed.inbox.folder, command: feed.inbox.command, interval_minutes: feed.inbox.intervalMinutes, has_token: await this.tokens.get(feed.id) !== null } : {},
      ...feed.id === 'inbox' ? { folder: this.inboxDir } : {},
    })))
  }

  /** 工具开关一个来源，与设置页走同一份校验；打开要先问过用户（{@link confirmEnable}）。来源不在或提供它的插件关着时报错（文字给模型看）。
   * `print` 是问用户那一刻的指纹：等回答时内容又变了，记下的仍是用户同意的那份，不会运行新的。 */
  private async setFeed(id: string, on: boolean, print?: string): Promise<void> {
    const store = await this.store
    this.knownFeed(store, id, on)
    const prints = await this.fingerprints()
    if (print !== undefined) prints.set(id, print)
    const was = isRunning(state(store))
    await patchState(store, current => switched(current, validateSettings({ ...current.settings, feeds: { ...current.settings.feeds, [id]: on } }), prints))
    this.changed()
    await this.runningChanged(store, was)
    this.feeds.tick()
  }

  /** 来源不在，或要打开而提供它的插件关着时报错。 */
  private knownFeed(store: Store, id: string, on: boolean): FeedView {
    const feed = this.feeds.list(store).find(item => item.id === id)
    if (!feed) throw new Error(`no source with id ${id}; list them with superagent_sources`)
    if (on && !feed.available) throw new Error(`source ${id} comes from a plugin that is turned off; ask the user to turn that plugin on first`)
    return feed
  }

  private subSource(id: string): { folder: string; config: SubSourceConfig; dispose: () => void } {
    const sub = this.subSources.get(id)
    if (!sub) throw new Error(`no inbox source with id ${id}; this works only on inbox sources`)
    return sub
  }

  /** 对话里打开来源：弹卡片问用户，同意才打开。已经开着的不问，除非命令或脚本改过、等用户确认。 */
  private async confirmEnable(id: string, exec: ToolExecution): Promise<Confirmed> {
    const store = await this.store
    const feed = this.knownFeed(store, id, true)
    const { locale } = state(store)
    const sub = this.subSources.get(id)
    const print = sub && await sourceFingerprint(sub.folder)
    if (feed.enabled) {
      if (!print || state(store).approvedCommands[id] === print) return { agreed: true }
      const answer = await this.confirmChanged(exec, sub.config.name, false)
      if (answer.agreed) {
        await this.approve(id, print)
        void this.feeds.poll(id)
      }
      return answer
    }
    const name = (language: UiLocale) => typeof feed.name === 'string' ? feed.name : feed.name[locale ?? language]
    const answer = await this.confirm(exec, { 'zh-CN': `开启「${name('zh-CN')}」？`, 'en-US': `Turn on "${name('en-US')}"?` }, { 'zh-CN': '开启', 'en-US': 'Turn on' })
    if (answer.agreed) await this.setFeed(id, true, print)
    return answer
  }

  /** 开着的子来源改过命令或脚本：问用户要不要按新的继续。`trial` 时同意后先试读一次。 */
  private confirmChanged(exec: ToolExecution, name: string, trial: boolean): Promise<Confirmed> {
    return this.confirm(exec, { 'zh-CN': `继续使用「${name}」？`, 'en-US': `Keep using "${name}"?` }, { 'zh-CN': '继续使用', 'en-US': 'Keep using' }, trial
      ? { 'zh-CN': '此来源的读取方式已修改。确认后将测试一次，并继续读取新消息。', 'en-US': 'How this source is read has changed. After you confirm, it is tested once and then continues to read new messages.' }
      : { 'zh-CN': '此来源的读取方式已修改。确认后将继续读取新消息。', 'en-US': 'How this source is read has changed. After you confirm, it continues to read new messages.' })
  }

  /** 在发起调用的对话里弹卡片问用户同不同意；关掉卡片算不同意，没人能回答（如应用没开着）时抛错。界面语言没报过时用英文。 */
  private async confirm(exec: ToolExecution, question: Localized, yes: Localized, detail?: Localized): Promise<Confirmed> {
    const language = state(await this.store).locale ?? 'en-US'
    try {
      const { answers } = await this.home.userQuestions.ask({
        sessionId: exec.agent.id, signal: exec.signal,
        questions: [{ id: 'confirm', question: question[language], ...detail ? { detail: detail[language] } : {},
          options: [{ label: yes[language] }, { label: language === 'zh-CN' ? '暂不' : 'Not now' }] }],
      })
      const answer = answers[0]
      const reply = answer?.custom?.trim()
      return reply ? { agreed: false, reply } : { agreed: answer?.selected[0] === yes[language] }
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ASK_CANCELLED') return { agreed: false }
      throw error
    }
  }

  /** 弹框让用户给一个子来源填令牌（见 {@link SourceTokens}）；用户点「连接」就是要用它访问该服务，所以同时算同意在这个对话里试读。 */
  private async askToken(id: string, input: SourceTokenInput, exec: ToolExecution): Promise<boolean> {
    const { url } = input
    const { config: { name }, folder } = this.subSource(id)
    if (url !== undefined && !(URL.canParse(url) && new URL(url).protocol === 'https:')) throw new Error('url must be a valid https address; leave it out otherwise')
    // 弹框上的名称只收短词：网址、整句说明会把弹框撑乱，也可能是照着不可信内容写的
    const label = input.token_name.trim()
    if (!label || label.length > TOKEN_NAME_MAX || /[\n/]/.test(label)) throw new Error(`token_name must be a short name of at most ${TOKEN_NAME_MAX} characters, without URLs or paths`)
    // 没有界面连着时弹框没人看得到
    if (!this.listeners.size) throw new Error('the app window is not open, so the user cannot enter a token now')
    // 同意的是弹框那一刻的内容，填的时候脚本又改了要重新问
    const print = await sourceFingerprint(folder)
    const saved = await this.tokens.ask(id, { sessionId: exec.agent.id, name, label, url: url ?? null, rejected: input.rejected === true }, exec.signal)
    if (saved) this.trialAgreed.set(`${exec.agent.id}:${id}`, print)
    return saved
  }

  /** 试读：跑一次命令，结果只给对话里的模型。命令在沙箱外跑，与打开来源一样要用户本人同意过这份内容。 */
  private async tryRun(id: string, exec: ToolExecution): Promise<TrialResult> {
    const { config: { name }, folder } = this.subSource(id)
    // 现读配置：刚保存的命令可能还没同步进来
    const { command } = await readSourceConfig(folder, name)
    if (!command) throw new Error(`${id} has no command; add one with superagent_inbox_source`)
    const store = await this.store
    const key = `${exec.agent.id}:${id}`
    const print = await sourceFingerprint(folder)
    const on = isFeedOn(state(store).settings, id)
    const agreed = on ? state(store).approvedCommands[id] : this.trialAgreed.get(key)
    if (agreed !== print) {
      const answer = on ? await this.confirmChanged(exec, name, true) : await this.confirm(exec, { 'zh-CN': `测试「${name}」的连接？`, 'en-US': `Test the connection to "${name}"?` }, { 'zh-CN': '测试', 'en-US': 'Test' },
        { 'zh-CN': '将获取少量消息用于验证，不会开启此来源。', 'en-US': 'A few messages are fetched to verify the connection. The source stays off.' })
      if (!answer.agreed) return { ran: false, ...answer.reply ? { reply: answer.reply } : {} }
      // 等用户回答时内容又变了：同意的不是现在这份，不跑
      if (await sourceFingerprint(folder) !== print) throw new Error(`${id} changed while the user was answering; nothing was run. Call superagent_source_try again`)
      if (on) await this.approve(id, print)
      else this.trialAgreed.set(key, print)
    }
    const { events, bad } = await runFetch(folder, command, await this.tokens.get(id), { signal: exec.signal, trial: true })
    if (agreed !== print && on) void this.feeds.poll(id)
    return { ran: true, count: events.length, invalid_lines: bad.slice(0, 20),
      messages: events.slice(0, TRIAL_SHOWN).map(event => ({ ...event, text: event.text.slice(0, TRIAL_TEXT_MAX) })) }
  }

  /**
   * 移除收件箱子来源：关掉、停下在跑的一轮，再删文件夹；其余记录由 `syncInbox` 清掉。来源都移除了的工单一起删（{@link dropTickets}）。
   * 先等在跑的一轮停下：它会往文件夹里建 `done/`，迟到了会把刚删的来源又建出来。删不掉时来源仍在（关着），错误抛给调用方。
   */
  private async removeInbox(id: string): Promise<void> {
    const sub = this.subSource(id)
    await this.setFeed(id, false)
    const settled = this.feeds.poll(id)
    sub.dispose()
    await settled
    try {
      await rm(sub.folder, { recursive: true, force: true, maxRetries: 3 })
    } finally {
      this.subSources.delete(id)
      for (const key of this.trialAgreed.keys()) if (key.endsWith(`:${id}`)) this.trialAgreed.delete(key)
      await this.syncInbox()
      this.changed()
    }
    await this.dropTickets(id)
  }

  /** 移除来源 `id` 时会一起删掉的工单：消息全部来自移除了的来源。 */
  private async onlyFrom(id: string) {
    const store = await this.store
    return ticketsOnlyFrom(store, id, new Set(Object.keys(state(store).settings.feeds)))
  }

  private async dropTickets(id: string): Promise<void> {
    const executor = await this.executor
    for (const ticket of await this.onlyFrom(id)) await executor.destroy(ticket.id)
  }

  /** 读写说明的工具；`own` 见 `memoryTools`。 */
  private memoryTools(own: boolean) {
    const { account } = this
    return memoryTools({
      read: async () => {
        const text = await account.read()
        if (text === null) throw new Error('The file with the instructions cannot be read.')
        return text
      },
      edit: (edits, exec) => account.edit(edits, exec), undo: exec => account.undo(exec),
    }, own)
  }

  /**
   * 新建或修改收件箱子来源：写 `source.json` 与模型给的脚本文件，立刻同步进来源列表（新建的开关关着）。
   * 由工具来写，模型就不用申请写工作区外的插件数据目录。改了开着的来源的命令或脚本时它先停下，返回里提示要用户确认。
   * 脚本状态与 `__pycache__` 不在指纹里，不许从这里写，否则能绕过确认换掉要跑的内容。
   */
  private async saveInbox(input: InboxSourceInput): Promise<InboxSourceResult> {
    const { folder } = input
    if (!SUB_FOLDER.test(folder) || folder === 'done') throw new Error('folder must be 1 to 58 lowercase letters, digits, - or _, start with a letter or digit, and not be "done"')
    // 超长的命令读配置时会被当成没有：在写之前拒绝，不能报成功却从不执行
    if ((input.command?.length ?? 0) > COMMAND_MAX) throw new Error(`command must be at most ${COMMAND_MAX} characters; put the logic in a script file and run that`)
    const files: [string, string][] = []
    for (const [name, content] of Object.entries(input.files ?? {})) {
      if (typeof content !== 'string') throw new Error(`content of ${name} must be a string`)
      files.push([name, content])
      if (!isWritableFile(name)) {
        throw new Error(`bad file name ${name}: use a path inside the folder made of letters, digits, ., - and _, not ${SOURCE_FILE}, done/, ${STATE_FOLDER}/, __pycache__/ or *.jsonl`)
      }
    }
    if (files.reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0) > INBOX_MAX_BYTES) throw new Error('files must total at most 1 MB')
    const path = join(this.inboxDir, folder)
    const created = !existsSync(path)
    if (created && !(input.name?.trim() && input.description?.trim())) throw new Error('name and description are required for a new source')
    await mkdir(path, { recursive: true })
    const config = await readSourceConfig(path, folder)
    const command = input.command === undefined ? config.command : input.command.trim() || null
    const interval = input.interval_minutes ?? config.intervalMinutes
    const name = input.name?.trim().slice(0, 64) || config.name
    const description = input.description?.trim() ? clipDescription(input.description) : config.description
    for (const [file, content] of files) {
      await mkdir(dirname(join(path, file)), { recursive: true })
      await writeFile(join(path, file), content)
    }
    await writeFile(join(path, SOURCE_FILE), `${JSON.stringify({ name, ...description ? { description } : {}, ...command ? { command, intervalMinutes: interval } : {} }, null, 2)}\n`)
    await this.syncInbox()
    const id = `${INBOX_PREFIX}${folder}`
    const current = state(await this.store)
    const enabled = current.settings.feeds[id] === true
    const changed = enabled && command !== null && current.approvedCommands[id] !== await sourceFingerprint(path)
    return { id, folder: path, created, enabled, ...changed ? { needs_confirmation: true as const } : {} }
  }

  /** 能勾的仓库：有认得的远程、在 GitLab 或 GitHub 上（同设置页，没认出平台的地址也能勾，连上时再认）。 */
  private async usableRepos(): Promise<RepoCandidate[]> {
    return (await this.repoCandidates()).filter(repo => repo.host && repo.platform !== 'unsupported')
  }

  /** 给模型看的来源选项：Git 是要盯的仓库（键 `repos`），插件来源是它声明的多选项；候选按 `query` 过滤，最多 {@link OPTION_CHOICES_MAX} 项。 */
  private async sourceOptions(id: string, query: string | undefined): Promise<SourceOptionInfo[]> {
    const store = await this.store
    const { settings, locale } = state(store)
    const filter = query?.trim().toLowerCase() ?? ''
    const option = (key: string, title: string, all: { id: string; label: string }[], chosenIds: string[]): SourceOptionInfo => {
      const labels = new Map(all.map(choice => [choice.id, choice.label]))
      const matched = all.filter(choice => !filter || choice.label.toLowerCase().includes(filter))
      return {
        key, title,
        chosen: chosenIds.map(choice => ({ id: choice, label: labels.get(choice) ?? choice })),
        choices: matched.slice(0, OPTION_CHOICES_MAX),
        ...matched.length > OPTION_CHOICES_MAX ? { truncated: true as const } : {},
      }
    }
    if (id === 'git') {
      const repos = (await this.usableRepos()).map(repo => ({ id: repo.path, label: `${repo.title} (${repo.project} · ${repo.host})` }))
      return [option('repos', 'Repositories', repos, settings.repos.map(repo => repo.path))]
    }
    const feed = this.feeds.list(store).find(item => item.id === id)
    if (!feed) throw new Error(`no source with id ${id}; list them with superagent_sources`)
    if (!feed.available) throw new Error(`source ${id} comes from a plugin that is turned off; ask the user to turn that plugin on first`)
    if (!feed.options.length) throw new Error(`source ${id} has no options`)
    return Promise.all(feed.options.map(async item => {
      const choices = await this.feeds.choices(id, item.key, AbortSignal.timeout(30_000))
      if (!choices) throw new Error(`could not read the choices of ${id}.${item.key}; try again later`)
      return option(item.key, locale ? item.title[locale] : item.title['en-US'], choices.map(choice => ({ id: choice.id, label: choice.label || choice.id })), settings.feedOptions[id]?.[item.key] ?? [])
    }))
  }

  /** 工具整份换掉一个选项的已选值，与设置页走同一份保存；新加的值要在候选里（已选的照样能留着）。 */
  private async setSourceOption(id: string, key: string, values: string[]): Promise<void> {
    const store = await this.store
    // 每次现读：取候选要等，期间用户可能关掉了来源，拿等之前的整份设置写回去会把它又打开
    const settings = () => state(store).settings
    const unique = [...new Set(values)]
    if (id === 'git') {
      if (key !== 'repos') throw new Error('git has one option: repos')
      const usable = new Set((await this.usableRepos()).map(repo => repo.path))
      const kept = new Set(settings().repos.map(repo => repo.path))
      const bad = unique.filter(path => !usable.has(path) && !kept.has(path))
      if (bad.length) throw new Error(`not a repository that can be watched: ${bad.join(', ')}; pick ids from superagent_source_options`)
      await this.saveSettings({ ...settings(), repos: unique.map(path => ({ path })) })
      return
    }
    const feed = this.feeds.list(store).find(item => item.id === id)
    if (!feed?.available) throw new Error(`no available source with id ${id}; list them with superagent_sources`)
    if (!feed.options.some(item => item.key === key)) throw new Error(`source ${id} has no option ${key}`)
    const choices = await this.feeds.choices(id, key, AbortSignal.timeout(30_000))
    if (!choices) throw new Error(`could not read the choices of ${id}.${key}; try again later`)
    const allowed = new Set([...choices.map(choice => choice.id), ...settings().feedOptions[id]?.[key] ?? []])
    const bad = unique.filter(value => !allowed.has(value))
    if (bad.length) throw new Error(`not a choice of ${id}.${key}: ${bad.join(', ')}; pick ids from superagent_source_options`)
    const latest = settings()
    await this.saveSettings({ ...latest, feedOptions: { ...latest.feedOptions, [id]: { ...latest.feedOptions[id], [key]: unique } } })
  }

  /** 开着来源时每轮记下读来源的时间，给「应用关了多久」用；没评估成的到了时间再试。 */
  private async heartbeat(): Promise<void> {
    const store = await this.store
    if (isRunning(state(store))) {
      await patchState(store, { lastPollAt: Date.now() })
      ;(await this.evaluator).tick()
    }
    await pruneRecords(store, Date.now())
    await this.projectsChanged()
    await (await this.executor).tidy()
    // 用户来过之后回头看一轮；有进展就在主对话里说。两件都自己判断该不该做
    void (await this.revisitor).run()
    this.speak()
  }

  /** 工单有进展时在主对话里说一声；用户正聊着时等下一次（每分钟与每次记录变化都会来问）。 */
  private speak(): void {
    void Promise.all([this.desk, this.chat]).then(([desk, chat]) => desk.speak(chat)).catch(() => {})
  }

  /**
   * 核对应用里的项目：比上次少了的就是用户移除了，删掉它的工单，并从勾选的仓库里去掉；再添加时从头开始。
   * `confirmed` 是用户刚在本机移除、确认框里提示过的项目：连对话与没合并的改动一起删。其余的（从别的设备上移除、插件停用时移除）没提示过，
   * 对话归档，没合并的分支留着。定时核对抢在前面时也按没提示过算，只会多留不会多删。
   * 移除项目之后界面会来叫一次，启动时与每分钟也核对（应用关着、插件停用时移除的）。读不出项目列表时什么也不做。
   */
  @Remote
  async projectsChanged(confirmed: string | null = null): Promise<void> {
    if (confirmed) this.confirmedProjects.add(confirmed)
    if (this.checkingProjects) return
    this.checkingProjects = true
    try {
      const store = await this.store
      const present = (await this.home.workspaceRegistry.list()).map(workspace => workspace.path)
      const before = state(store).projects
      if (before?.length === present.length && before.every(path => present.includes(path))) return
      const removed = new Set(before?.filter(path => !present.includes(path)))
      if (removed.size) {
        await patchState(store, current => ({
          settings: { ...current.settings, repos: current.settings.repos.filter(repo => !removed.has(repo.path)) },
          ...current.knownRepos ? { knownRepos: current.knownRepos.filter(path => !removed.has(path)) } : {},
        }))
        const executor = await this.executor
        for (const path of removed) for (const ticket of executor.inProject(path)) await executor.destroy(ticket.id, false, !this.confirmedProjects.has(path))
        this.changed()
      }
      await patchState(store, { projects: present })
    } catch (error) {
      this.home.logger.warn(`superagent: check projects failed: ${String(error)}`)
    } finally {
      this.checkingProjects = false
      this.confirmedProjects.clear()
    }
  }

  /** 用户在本机的确认框里见过说明，马上要删这些会话：连没合并的改动一起删。 */
  @Remote
  async confirmDeletion(sessionIds: string[]): Promise<void> { (await this.executor).confirmDeletion(sessionIds) }

  /** 移除这个来源会不会删掉没合并的改动，给确认框用。 */
  @Remote
  async sourceRemoval(id: string): Promise<boolean> { return this.anyUnapplied(await this.onlyFrom(id)) }

  /** 闲置的分支（没合并，worktree 已经拆了，对话也归档了），给设置页清理。 */
  @Remote
  async leftoverBranches(): Promise<LeftoverBranch[]> { return (await this.executor).branches.leftovers(new Set(await this.home.workspaceRegistry.archivedSessionIds())) }

  /** 删掉这些事项留下的分支，没合并的也删；返回没删成的事项。 */
  @Remote
  async clearBranches(ticketIds: string[]): Promise<string[]> {
    const { branches } = await this.executor
    const failed: string[] = []
    // 一个一个来：同一个仓库里同时删分支会争 git 的锁
    for (const id of ticketIds) if (!await branches.clear(id)) failed.push(id)
    return failed
  }

  private async anyUnapplied(tickets: Parameters<Executor['branches']['hasUnapplied']>[0][]): Promise<boolean> {
    const { branches } = await this.executor
    // 查不出时按有算：宁可多提醒一句
    return (await Promise.all(tickets.map(ticket => branches.hasUnapplied(ticket).catch(() => true)))).includes(true)
  }

  /**
   * 回看提示的两个按钮，都让提示消失；没有提示时 `go` 为否是收起回看的结果。`go`：应用关闭期间读进来、先存着的消息交给评估；第一次使用时打开的来源从 24 小时前读起（按 id 去重）。
   * 跳过：存着的作废，之后才读到的关闭期间的消息也不收。
   */
  @Remote
  async lookback(go: boolean): Promise<void> {
    const store = await this.store
    const { ids, at } = await answerLookback(store, go, Date.now())
    const rewound = ids.length ? this.feeds.rewind(at, ids) : null
    // 马上再读一轮，读完才知道有没有事项
    if (go && !ids.length) this.feeds.tick()
    this.changed()
    await rewound
    void this.evaluator.then(evaluator => evaluator.kick(), () => {})
  }

  /** 用户切回应用（窗口获得焦点）：记下来过，不等结果；到没到回头看的时间由 {@link Revisitor} 判断。 */
  @Remote
  async revisit(): Promise<void> {
    await patchState(await this.store, { presentAt: Date.now() })
    const revisitor = await this.revisitor
    void revisitor.run()
  }

  /**
   * 改了来源开关之后：关掉的来源排队的消息作废，开着的来源从有到无时取消本轮评估；第一次使用（从没读过来源）时问要不要回看最近 24 小时，
   * 打开的来源都不能从指定时间读起时（收件箱）不问。读一轮由调用方触发。
   */
  private async runningChanged(store: Store, was: boolean): Promise<void> {
    const now = isRunning(state(store))
    if (was && !now) (await this.evaluator).pause()
    await dropClosed(store)
    if (was || !now || state(store).lastPollAt !== null) return
    const feeds = this.feeds.rewindable(state(store).settings), at = Date.now()
    await patchState(store, { lastPollAt: at, ...feeds.length ? { lookback: { since: at - CATCH_UP_MS, feeds } } : {} })
    this.changed()
  }

  /**
   * 项目里有认得的远程的仓库自动勾上：没给用户看过的（不在 `knownRepos`）加进勾选，用户取消勾选的不再勾回。
   * 第一次记（`knownRepos` 为 null）时，已经勾过仓库的旧数据只记下现有的、不改选择。
   */
  private async syncRepos(): Promise<void> {
    const store = await this.store
    const { platforms } = state(store)
    const usable = (await this.usableRepos()).map(repo => repo.path)
    let changed = false, first = false
    await patchState(store, current => {
      const known = new Set(current.knownRepos ?? (current.settings.repos.length ? usable : []))
      const fresh = usable.filter(path => !known.has(path))
      const knownRepos = [...new Set([...known, ...usable])]
      if (!fresh.length && current.knownRepos && knownRepos.length === current.knownRepos.length) return {}
      changed = fresh.length > 0
      first = !current.knownRepos
      return { knownRepos, settings: { ...current.settings, repos: [...current.settings.repos, ...fresh.map(path => ({ path }))] } }
    })
    // 第一次认完、或新认出了平台时也推：页面据此结束「连接中」、去掉不支持的仓库
    if (changed || first || state(store).platforms !== platforms) this.changed()
    if (changed) void this.refreshHosts().catch(() => {})
  }

  /** 新事件写进存储之后：交给评估。 */
  private onTriggers(triggers: Trigger[]): void {
    this.home.logger.info(`superagent: ${triggers.length} new trigger(s)`)
    this.changed()
    void this.evaluator.then(evaluator => evaluator.kick(), () => {})
  }

  /** 重算勾选仓库用到的地址的连接状态，查完一个推一个。 */
  private refreshHosts(): Promise<readonly GitHostView[]> {
    return this.git.refreshHosts(() => this.changed())
  }

  /** 记录变了：通知界面，按记录排执行（新工单、转来的事件、改了同时执行的数量）。 */
  private changed(): void {
    for (const listener of this.listeners) listener()
    void this.executor.then(executor => executor.pump(), () => {})
    this.speak()
  }

  /**
   * 页面的状态：先推一份，之后每次记录变化推一份（可能合并连续的多次变化）。
   * @param signal - 流的生命周期。
   */
  @Remote({ mode: 'stream' })
  async *watch(signal: AbortSignal): AsyncIterable<SnapshotUpdate> {
    const store = await this.store
    const chat = await this.chat, executor = await this.executor
    const changes = changesOnly()
    let dirty = true
    let wake: (() => void) | undefined
    const changed = (): void => { dirty = true; wake?.() }
    this.listeners.add(changed)
    signal.addEventListener('abort', changed, { once: true })
    try {
      while (!signal.aborted) {
        if (dirty) {
          dirty = false
          yield changes(snapshot(store, this.git.views, this.feedList(store), chat.view(), id => executor.step(id), this.tokens.requests()))
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      this.listeners.delete(changed)
      signal.removeEventListener('abort', changed)
    }
  }

  /**
   * 用户打开主动助理页：打开当前账户的主对话，好了之后随状态推过去。
   * @throws RemoteError `superagent/chat-failed`：会话起不来。
   */
  @Remote
  async openChat(): Promise<void> {
    try {
      await (await this.chat).open()
    } catch (error) {
      this.home.logger.warn(`superagent: open chat failed: ${String(error)}`)
      throw new RemoteError('superagent/chat-failed', 'could not open the conversation', {})
    }
  }

  /** 用户打开了一张工单的对话，`null` 是离开了：开着时它的进展不另外说，收起了的也能接着聊。续上会话要一会儿，记下就返回，界面好接着报下一件。 */
  @Remote
  async viewing(id: string | null): Promise<void> {
    void (await this.executor).view(id).catch((error: unknown) => this.home.logger.warn(`superagent: view ticket failed: ${String(error)}`))
  }

  /**
   * 用户在页面上改完说明。
   * @throws RemoteError `superagent/memory`：超过长度，或写不进去。
   */
  @Remote
  async saveInstructions(text: string): Promise<void> {
    if (text.trim().length > MEMORY_MAX) throw new RemoteError('superagent/memory', 'too long', { reason: 'too-long' })
    try {
      await this.account.memory.save(await this.account.slot(), text)
    } catch (error) {
      this.home.logger.warn(`superagent: save instructions failed: ${String(error)}`)
      throw new RemoteError('superagent/memory', 'could not save', { reason: 'failed' })
    }
    await (await this.chat).refresh()
  }

  /** 用户正在改说明（`false` 是改完了）：期间助理不能改，免得互相覆盖。 */
  @Remote
  async editingInstructions(on: boolean): Promise<void> { this.account.memory.setEditing(await this.account.slot(), on) }

  /** 页面上对工单的操作；状态不对时报 `superagent/action-failed`。 */
  @Remote
  async ticketAction(id: string, action: TicketAction): Promise<void> {
    if (!TICKET_ACTIONS.includes(action)) throw new RemoteError('superagent/action-failed', `unknown action ${String(action)}`, { action })
    const executor = await this.executor
    try {
      await executor[action](id)
    } catch (error) {
      throw new RemoteError('superagent/action-failed', String(error instanceof Error ? error.message : error), { action, ...error instanceof Paused ? { reason: 'paused' } : {} })
    }
  }

  /** 主对话里点选并确认的选项（`index` 是 `ChatView.options` 里的下标）；选项已变或没送到时报 `superagent/chat-answer`。 */
  @Remote
  async chatAnswer(index: number): Promise<void> {
    try {
      await (await this.chat).answer(index)
    } catch (error) {
      throw new RemoteError('superagent/chat-answer', String(error instanceof Error ? error.message : error), {})
    }
  }

  /** 页面上点选并确认的回复选项（`index` 是工单 `options` 里的下标）；选项已变或状态不对时报 `superagent/action-failed`。 */
  @Remote
  async ticketAnswer(id: string, index: number): Promise<void> {
    const executor = await this.executor
    try {
      await executor.answer(id, index)
    } catch (error) {
      throw new RemoteError('superagent/action-failed', String(error instanceof Error ? error.message : error), { action: 'answer' })
    }
  }

  /**
   * 设置与能勾选的仓库（已登记的工作区）。只带本机就有的，页面拿到就画：要联网的两样不在这里等——
   * 托管地址的连接状态在推给页面的状态里，这里只顺手重校一次（变了随状态推过去）；默认模型由 {@link defaultModels} 另取。
   */
  @Remote
  async settingsView(): Promise<SettingsView> {
    const store = await this.store
    // 要联网的都不等，结果随推给页面的状态到：地址连不上时要等好几秒，不能让整页跟着等
    void this.syncRepos().catch(() => {})
    void this.refreshHosts().catch(() => {})
    const [models, repos] = await Promise.all([this.models(), this.repoCandidates(host => this.git.knownPlatform(host))])
    return { settings: state(store).settings, repos, models }
  }

  /** 用户没选时评估、执行实际用的模型（开发者给的默认），要问配置中心，设置页画出来之后再取。 */
  @Remote
  async defaultModels(): Promise<DefaultModels> {
    const [models, assess, execute] = await Promise.all([this.models(), defaultModel(this.home, 'assess'), defaultModel(this.home, 'execute')])
    // 默认模型按清单里的名字显示；清单里没有时（刚好在刷新）照 id 显示
    const option = (choice: ModelChoice | null): ModelOption | null => choice && (models.find(model => model.provider === choice.provider && model.model === choice.model)
      ?? { provider: choice.provider, providerName: choice.provider, model: choice.model, name: choice.model })
    return { assess: option(assess), execute: option(execute) }
  }

  /**
   * 来源一个选项的候选（设置页打开选择框时取）。
   * @throws RemoteError `superagent/feed-choices`：来源或选项不在，或来源取候选失败。
   */
  @Remote
  async feedChoices(feed: string, key: string): Promise<FeedChoice[]> {
    try {
      const choices = await this.feeds.choices(feed, key, AbortSignal.timeout(30_000))
      if (choices) return choices
    } catch (error) {
      this.home.logger.warn(`superagent: feed ${feed} choices failed: ${String(error)}`)
    }
    throw new RemoteError('superagent/feed-choices', `no choices for ${feed}.${key}`, { feed, key })
  }

  /** 整份换掉设置；形状不对时报 `superagent/invalid-settings`。 */
  @Remote
  async saveSettings(input: Settings): Promise<Settings> {
    const settings = validateSettings(input)
    const store = await this.store
    const was = isRunning(state(store))
    const prints = await this.fingerprints()
    await patchState(store, current => switched(current, settings, prints))
    this.changed()
    await this.runningChanged(store, was)
    // 刚打开的来源立刻读一轮（关着的跳过）
    this.feeds.tick()
    // 勾选的仓库变了，用到的地址随之变
    void this.refreshHosts().catch(() => {})
    return settings
  }

  /**
   * 页面上移除一个来源（用户已确认）：收件箱子来源连文件夹一起删，插件来源不再列出、不再读，可以再添加。
   * @throws RemoteError `superagent/source-remove`：来源不在，或文件删不掉。
   */
  @Remote
  async removeSource(id: string): Promise<void> {
    try {
      if (this.subSources.has(id)) await this.removeInbox(id)
      else {
        const store = await this.store, was = isRunning(state(store))
        await patchState(store, current => ({ settings: { ...current.settings, feeds: Object.fromEntries(Object.entries(current.settings.feeds).filter(([key]) => key !== id)) } }))
        this.changed()
        await this.runningChanged(store, was)
        await this.dropTickets(id)
      }
    } catch (error) {
      this.home.logger.warn(`superagent: remove ${id} failed: ${String(error)}`)
      throw new RemoteError('superagent/source-remove', `could not remove ${id}`, { id })
    }
  }

  /**
   * 页面上确认一个改过的收件箱子来源（用户点了「继续使用」），按此刻的内容继续读。
   * @throws RemoteError `superagent/source-approve`：来源不在。
   */
  @Remote
  async approveSource(id: string): Promise<void> {
    const sub = this.subSources.get(id)
    if (!sub) throw new RemoteError('superagent/source-approve', `no inbox source ${id}`, { id })
    await this.approve(id, await sourceFingerprint(sub.folder))
    // 在跑的一轮可能是按旧记录判的：等它完再读，提示才会消失
    await this.feeds.poll(id)
    await this.feeds.poll(id)
  }

  /**
   * 对话里令牌弹框的回答：`token` 为 null 是用户关掉。
   * @throws RemoteError `superagent/source-token`：令牌不合规。
   */
  @Remote
  async answerToken(id: string, token: string | null): Promise<void> {
    if (!await this.tokens.answer(id, token)) throw new RemoteError('superagent/source-token', 'bad token', { reason: 'invalid' })
  }

  /** 只改模式：页面上的快捷切换用，不必先取整份设置；设置页随推来的状态跟上。 */
  @Remote
  async setMode(mode: Mode): Promise<void> {
    if (mode !== 'observe' && mode !== 'auto') return
    const store = await this.store
    await patchState(store, current => ({ settings: { ...current.settings, mode } }))
    this.changed()
  }

  /**
   * 校验并存下一个托管地址的只读令牌（`read_api`），存进凭据、不给界面回读。
   * @throws RemoteError `superagent/git-token`：令牌无效、不是认得的平台或连不上。
   */
  @Remote
  async setGitToken(host: string, token: string): Promise<GitHostView> {
    try {
      const user = await this.git.setToken(host, token)
      // 设置页的连接状态读推过去的状态：先推一份新的再返回
      const hosts = await this.refreshHosts().catch(() => [])
      return hosts.find(item => item.host === host)
        ?? { host, platform: (await this.git.client(host))?.platform ?? null, account: user.username, source: 'token', cliLogin: false, error: null }
    } catch (error) {
      if (error instanceof HostError) throw new RemoteError('superagent/git-token', error.message, { reason: error.code })
      throw error
    }
  }

  /**
   * 界面一半告诉宿主一半应用界面的语言（打开时与用户切换语言时）。宿主拿不到界面语言，评估要按它写给用户看的标题与打算。
   * 不认识的值忽略。
   */
  @Remote
  async setLocale(locale: UiLocale): Promise<void> {
    if (!UI_LOCALES.includes(locale)) return
    const store = await this.store
    if (state(store).locale !== locale) await patchState(store, { locale })
  }

  /** 删掉自己存的令牌；本机命令行工具登录过时改用它的。 */
  @Remote
  async clearGitToken(host: string): Promise<GitHostView[]> {
    await this.git.clearToken(host)
    return [...await this.refreshHosts()]
  }

  /** 主对话能交代任务的项目：应用里的工作区，加上勾选的仓库。 */
  private async projects(): Promise<{ path: string; title: string }[]> {
    const workspaces = await this.home.workspaceRegistry.list()
    const projects = new Map(workspaces.map(workspace => [workspace.path, workspace.title]))
    for (const { path } of state(await this.store).settings.repos) if (!projects.has(path)) projects.set(path, basename(path))
    return [...projects].map(([path, title]) => ({ path, title }))
  }

  private async models(): Promise<ModelOption[]> {
    const providers = await this.home.llm.listProviders()
    const lists = await Promise.all(providers.map(async provider => (await this.home.llm.listModels(provider.id).catch(() => []))
      .map(model => ({ provider: provider.id, providerName: provider.name, model: model.id, name: model.name }))))
    return lists.flat()
  }

  /**
   * 评估与开工单可用的本地仓库：勾选的，加上应用里根目录有 `.git` 的项目（不往子目录或别处找）。路径 → 项目路径。
   * 读不出项目列表时只给勾选的。
   */
  private async localRepos(store: Store): Promise<Map<string, string>> {
    const workspaces = await this.home.workspaceRegistry.list().catch(() => [])
    const paths = new Set([...state(store).settings.repos.map(repo => repo.path), ...workspaces.map(workspace => workspace.path).filter(path => existsSync(join(path, '.git')))])
    return new Map(await Promise.all([...paths].map(async path => [path, (await repoRemote(path))?.project ?? ''] as const)))
  }

  /** 用户应用里不是 Git 仓库的项目（路径 → 名字），给评估判断本机有没有相关内容。 */
  private async localProjects(): Promise<Map<string, string>> {
    const workspaces = await this.home.workspaceRegistry.list().catch(() => [])
    return new Map(workspaces.filter(workspace => !existsSync(join(workspace.path, '.git'))).map(workspace => [workspace.path, workspace.title] as const))
  }

  /** 应用里的项目与它们的远程；`platformOf` 默认会联网识别没见过的地址。 */
  private async repoCandidates(platformOf = (host: string) => this.git.platformOf(host)): Promise<RepoCandidate[]> {
    const workspaces = await this.home.workspaceRegistry.list()
    return Promise.all(workspaces.map(async workspace => {
      const remote = await repoRemote(workspace.path)
      const platform = remote ? await platformOf(remote.host) : null
      return { path: workspace.path, title: workspace.title, host: remote?.host ?? null, project: remote?.project ?? null, platform }
    }))
  }
}

export default Superagent
