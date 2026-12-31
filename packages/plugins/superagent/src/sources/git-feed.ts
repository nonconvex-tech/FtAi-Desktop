/**
 * Git 的内置来源（id `git`）：按勾选仓库 origin 的托管地址读事件。勾选仓库按托管地址分组，每个地址认一个平台（{@link Platform}），
 * 各一份令牌与游标（`{ [地址]: { since } }`，毫秒）。
 *
 * - 一个地址第一次读（没有游标）：游标设为当前时间，之前已有的事件不处理。
 * - 睡眠后补跑：游标早于 24 小时前时只从 24 小时前读起。来源关掉再打开时游标已清掉（见 `lookback.ts` 的 `switched`），从打开那一刻读起。
 * - 一个地址读失败时只跳过它，游标不动；令牌失效时下一轮重新解析（可能换成了本机命令行工具的）。
 * 调度（每 60 秒、同时只跑一轮）在 `feeds.ts`。
 */
import type { Context } from 'cordis'
import type { FeedEvent, MessageFeed } from '@ftai/plugin-sdk/host'
import { CATCH_UP_MS } from '../feed-on.ts'
import { GithubClient, ghToken, tokenRef as githubTokenRef } from './github.ts'
import { GitlabClient, glabToken, tokenRef as gitlabTokenRef } from './gitlab.ts'
import { HostError, parseThread, type Fetch, type HostClient, type HostUser, type Platform } from './hosting.ts'
import { repoRemote } from '../repos.ts'
import { attachableTickets, lastActive } from '../routing.ts'
import { patchState, state, type Store } from '../store.ts'
import type { GitHostView } from '../types.ts'

/** 一个托管地址的游标：只处理这之后（毫秒）的事件。首次开启时是本机时间，之后是托管平台给的时间。 */
export type GitCursor = Record<string, { since: number }>
/** 回看时游标里不分地址的那一项，见 {@link GitFeed.poll}。 */
export const ANY_HOST = '*'

/** 每轮往回多读这么久：同一轮的几路请求有先后，中间来的消息只靠上一轮的最新时间会漏。读重的按事件 id 去重。 */
const OVERLAP_MS = 60_000
/** 助理按用户要求写托管平台时，放行前后这段时间里本人的评论算它代发的：审批要等一会儿，两边的时钟也有差。 */
const PUBLISH_BEFORE_MS = 60_000
const PUBLISH_AFTER_MS = 5 * 60_000
/** 一个地址从识别平台到校验账号的总时限，到了按连不上算（产品约束）：否则不响应的地址一直没有结果，页面停在「连接中」，这一轮读取也卡住。 */
export const CONNECT_TIMEOUT_MS = 10_000

/** 一个托管地址的令牌与账号：`source` 是令牌从哪来（自己存的或本机命令行工具的）；`cliLogin` 见 {@link GitHostView.cliLogin}。 */
type HostAuth = { client: HostClient; user: HostUser; source: 'token' | 'cli'; cliLogin: boolean } | { error: HostError['code'] | 'no-token' }

/** 每个平台怎么建客户端、令牌存在哪、本机命令行工具的令牌怎么取。 */
interface PlatformKit {
  client(host: string, token: string, fetch: Fetch): HostClient
  tokenRef(host: string): string
  cliToken(host: string): Promise<string | null>
}

const PLATFORMS: Record<Platform, PlatformKit> = {
  gitlab: { client: (host, token, fetch) => new GitlabClient(host, token, fetch), tokenRef: gitlabTokenRef, cliToken: host => glabToken(host) },
  github: { client: (host, token, fetch) => new GithubClient(host, token, fetch), tokenRef: githubTokenRef, cliToken: host => ghToken(host) },
}

/** 公共地址直接认；其余地址的探测结果记在存储里。 */
const KNOWN: Record<string, Platform> = { 'github.com': 'github', 'gitlab.com': 'gitlab' }

export class GitFeed implements MessageFeed<GitCursor> {
  readonly id = 'git'
  readonly name = 'Git'
  /** 同一 Issue、MR 或 PR 的后续事件直接归到已在处理它的工单。 */
  readonly threadIsTask = true
  /** 声明出来，关掉 Git 后两个会话都不能再用用户的登录读它（见 `Feeds.blockedTools`）。 */
  readonly tools = ['superagent_git_read']
  readonly hint = 'Read the Issue, merge request or pull request of a git event with superagent_git_read and its thread key.'
  /** 托管地址 → 已校验的令牌与账号；令牌换了或校验失败时重新解析。 */
  private readonly auth = new Map<string, Promise<HostAuth>>()
  /** 进行中的探测：同一地址同时只探一次。 */
  private readonly probes = new Map<string, Promise<Platform | 'unsupported' | null>>()

  /** 勾选仓库用到的地址的连接状态，见 {@link refreshHosts}；第一次检查还没出结果的不在里面。 */
  views: readonly GitHostView[] = []
  /** 最近一次 {@link refreshHosts} 的序号：只有最新的一次能写结果。 */
  private run = 0

  constructor(private readonly home: Context, private readonly store: Store | Promise<Store>, private readonly fetch: Fetch = globalThis.fetch as Fetch, private readonly now: () => number = Date.now) {}

  /** 不联网就知道的平台：公共地址，与以前探测记下的；还没认出时为 null。 */
  async knownPlatform(host: string): Promise<Platform | 'unsupported' | null> {
    return KNOWN[host] ?? state(await this.store).platforms[host] ?? null
  }

  /**
   * 这个地址的平台：公共地址直接认，其余地址不带令牌探测一次并记进存储（只发往用户自己仓库的地址）。
   * `/api/v4/version` 回 401 或 JSON 是 GitLab；否则 `/api/v3/meta` 回带 `installed_version` 的 JSON 是 GitHub Enterprise；都不是记 `unsupported`。
   * 连不上、或任一接口回 5xx / 429 时为 null，不记，下次再探。
   */
  async platformOf(host: string): Promise<Platform | 'unsupported' | null> {
    const known = await this.knownPlatform(host)
    if (known) return known
    let pending = this.probes.get(host)
    if (!pending) {
      pending = this.probe(host).finally(() => this.probes.delete(host))
      this.probes.set(host, pending)
    }
    return pending
  }

  private async probe(host: string): Promise<Platform | 'unsupported' | null> {
    const get = async (path: string) => {
      const response = await this.fetch(`https://${host}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) })
      return { status: response.status, body: response.ok ? await response.json().catch(() => null) as Record<string, unknown> | null : null }
    }
    try {
      const gitlab = await get('/api/v4/version')
      const meta = gitlab.status === 401 || gitlab.body ? null : await get('/api/v3/meta')
      const platform = gitlab.status === 401 || gitlab.body ? 'gitlab' : typeof meta?.body === 'object' && meta.body !== null && 'installed_version' in meta.body ? 'github' : 'unsupported'
      // 服务端临时出错（5xx、限流）时答案不算数：不记，下次再探，免得一次 502 把 GitLab / GitHub 地址永久记成不支持
      if (platform === 'unsupported' && [gitlab, meta].some(item => item && (item.status >= 500 || item.status === 429))) return null
      await patchState(await this.store, current => ({ platforms: { ...current.platforms, [host]: platform } }))
      return platform
    } catch {
      return null
    }
  }

  /** 勾选仓库按托管地址分组：地址 → 项目路径。认不出远程的仓库不算。 */
  async projectsByHost(): Promise<Map<string, string[]>> {
    const hosts = new Map<string, string[]>()
    for (const repo of state(await this.store).settings.repos) {
      const remote = await repoRemote(repo.path)
      if (remote) hosts.set(remote.host, [...hosts.get(remote.host) ?? [], remote.project])
    }
    return hosts
  }

  async poll(cursor: GitCursor | null, signal?: AbortSignal): Promise<{ events: FeedEvent[]; cursor: GitCursor }> {
    const store = await this.store
    // 回看（`since`）给的是不分地址的 `*`：先换成各地址自己的游标，没连上或没读成的地址下一轮还从那里读
    const { [ANY_HOST]: rewound, ...next }: GitCursor = { ...cursor }
    const events: FeedEvent[] = []
    const now = this.now()
    for (const [host, projects] of await this.projectsByHost()) {
      if (rewound) next[host] = rewound
      const auth = await this.authOf(host)
      if ('error' in auth) continue
      const current = next[host]
      // 首次开启只设游标（本机时间），之前已有的不处理
      if (!current) { next[host] = { since: now }; continue }
      try {
        const since = Math.max(current.since - OVERLAP_MS, now - CATCH_UP_MS)
        const mine = await auth.client.events(projects, auth.user, since, signal)
        // 还能接消息的工单所在的线程：别人的 Issue 上不 @我 的后续评论、用户自己写的评论只能这样读到；最近动过的工单先读（每轮有上限）。
        // 与上一路重叠的不排除，同一条评论按事件 id 去重；落在工单线程上的事件由评估前的准入直接转给工单
        const projectSet = new Set(projects.map(project => project.toLowerCase()))
        const live = attachableTickets(store, now)
        const threads = live.sort((a, b) => lastActive(b) - lastActive(a)).flatMap(ticket => ticket.threads)
          .filter(thread => { const parsed = parseThread(thread); return parsed?.host === host && projectSet.has(parsed.project.toLowerCase()) })
        const ticketNotes = await auth.client.threadNotes([...new Set(threads)], auth.user, since, signal)
        // 助理代发的评论也是用户的账号：不当成用户说的话
        const posted = (event: FeedEvent) => event.kind === 'own' && live.some(({ threads: on, publishedAt }) => publishedAt !== undefined
          && on.includes(event.thread!) && event.at! >= publishedAt - PUBLISH_BEFORE_MS && event.at! <= publishedAt + PUBLISH_AFTER_MS)
        events.push(...mine.events, ...ticketNotes.events.filter(event => !posted(event)))
        // 临时出错会自己恢复，用户也处理不了：不在页面上提示，只记日志
        const failed = new Set([...mine.failed ?? [], ...ticketNotes.failed ?? []])
        if (failed.size) this.home.logger.warn(`superagent: git poll ${host} could not read ${[...failed].join(', ')}, will retry`)
        // 游标用托管平台给的时间（这一轮见到的最新），不用本机时间：本机时钟比服务器快时，中间那段会漏。没见到新的就不动；
        // 通知这一轮没去读（限流间隔内）时也不动：工单那一路见到的时间可能更晚，推过去中间的通知就漏了。
        // 有仓库临时没读成时同样不动：游标是整个地址共用的，跟着别的仓库往前走会漏掉它这段时间的评论
        const latest = Math.max(mine.latest ?? 0, ticketNotes.latest ?? 0)
        if (!mine.skipped && !failed.size && latest > current.since) next[host] = { since: latest }
      } catch (error) {
        if (error instanceof HostError && error.code === 'unauthorized') this.auth.delete(host)
        this.home.logger.warn(`superagent: git poll ${host} failed: ${String(error)}`)
      }
    }
    return { events, cursor: next }
  }

  /** 先用自己存的令牌，没有时用本机命令行工具的；校验成功才算。 */
  authOf(host: string): Promise<HostAuth> {
    let pending = this.auth.get(host)
    if (!pending) {
      const signal = AbortSignal.timeout(CONNECT_TIMEOUT_MS)
      const expired = new Promise<HostAuth>(resolve => { signal.addEventListener('abort', () => resolve({ error: 'unreachable' }), { once: true }) })
      pending = Promise.race([this.resolveAuth(host, signal), expired])
      this.auth.set(host, pending)
      // 失败的不缓存：下一轮或用户填了令牌后重新解析
      void pending.then(auth => { if ('error' in auth && this.auth.get(host) === pending) this.auth.delete(host) })
    }
    return pending
  }

  /**
   * 给会话里的读取工具用的客户端：地址由模型给，可能是照着消息里的话写的，所以只认用户自己仓库（`repos`，本机路径）的托管地址，
   * 别的一个请求也不发（连探测平台都不发，主机名里能夹带数据）。不是这些地址或没连上时为 null。
   */
  async clientForRepos(host: string, repos: Iterable<string>): Promise<HostClient | null> {
    const remotes = await Promise.all([...repos].map(repoRemote))
    return remotes.some(remote => remote?.host === host) ? this.client(host) : null
  }

  /** 这个地址已校验的客户端；没连上时为 null。 */
  async client(host: string): Promise<HostClient | null> {
    const auth = await this.authOf(host)
    return 'error' in auth ? null : auth.client
  }

  private async resolveAuth(host: string, signal: AbortSignal): Promise<HostAuth> {
    const platform = await this.platformOf(host)
    if (!platform) return { error: 'unreachable' }
    if (platform === 'unsupported') return { error: 'unsupported' }
    const kit = PLATFORMS[platform]
    const stored = (await this.home.credentials.resolve(kit.tokenRef(host)).catch(() => null))?.value
    // 用着自己存的令牌也看一眼本机登录：设置页据此把「断开连接」换成「改回本机 gh 登录」（删掉令牌后会自动回到它）
    const cli = await kit.cliToken(host).catch(() => null)
    const token = stored ?? cli
    if (!token) return { error: 'no-token' }
    const client = kit.client(host, token, this.fetch)
    try {
      return { client, user: await client.user(signal), source: stored ? 'token' : 'cli', cliLogin: Boolean(stored && cli) }
    } catch (failure) {
      return { error: failure instanceof HostError ? failure.code : 'unreachable' }
    }
  }

  /** 校验并存下一个地址的令牌；校验失败时不存，抛出 {@link HostError}。 */
  async setToken(host: string, token: string): Promise<HostUser> {
    const platform = await this.platformOf(host)
    if (!platform) throw new HostError('unreachable', `${host} is unreachable`)
    if (platform === 'unsupported') throw new HostError('unsupported', `${host} is not a supported host`)
    const kit = PLATFORMS[platform]
    const client = kit.client(host, token.trim(), this.fetch)
    const user = await client.user()
    await this.home.credentials.set(kit.tokenRef(host), token.trim())
    const cli = await kit.cliToken(host).catch(() => null)
    this.auth.set(host, Promise.resolve({ client, user, source: 'token', cliLogin: Boolean(cli) }))
    return user
  }

  async clearToken(host: string): Promise<void> {
    const platform = await this.platformOf(host)
    if (platform && platform !== 'unsupported') await this.home.credentials.unset(PLATFORMS[platform].tokenRef(host))
    this.auth.delete(host)
  }

  /** 设置页的一个托管地址：平台、账号或问题。 */
  async hostView(host: string): Promise<GitHostView> {
    const [found, auth] = await Promise.all([this.platformOf(host), this.authOf(host)])
    const platform = found === 'unsupported' ? null : found
    return 'error' in auth ? { host, platform, account: null, source: null, cliLogin: false, error: auth.error }
      : { host, platform, account: auth.user.username, source: auth.source, cliLogin: auth.cliLogin, error: null }
  }

  /**
   * 重算勾选仓库用到的地址的连接状态（{@link views}），设置、令牌变了与每轮检查后调用。查完一个更新一个（变了才调 `changed`），
   * 连不上的不拖住别的；重查期间留着上次的结果。又开始了新的一次时旧的不再写：它可能是换令牌之前查的。同一地址进行中的检查是共用的，
   * 新的一次不会从头等。
   */
  async refreshHosts(changed: () => void): Promise<readonly GitHostView[]> {
    const run = ++this.run
    const names = [...(await this.projectsByHost()).keys()]
    const update = (checked: GitHostView[]) => {
      if (run !== this.run) return
      const all = new Map([...this.views, ...checked].map(view => [view.host, view]))
      const views = names.flatMap(name => all.get(name) ?? [])
      if (JSON.stringify(views) === JSON.stringify(this.views)) return
      this.views = views
      changed()
    }
    update([])
    await Promise.all(names.map(async name => update([await this.hostView(name)])))
    return this.views
  }
}
