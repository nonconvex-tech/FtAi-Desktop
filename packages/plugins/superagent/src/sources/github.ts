/**
 * GitHub 来源（REST API，github.com 与 GitHub Enterprise 同一套）：按托管地址各一份经典令牌，轮询通知与进行中工单所在 Issue、PR 的新评论。
 * 只读：插件里没有任何写 GitHub 的请求。
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { FeedEvent } from '@ftai/plugin-sdk/host'
import { FAILED_JOBS_MAX, hostEvent, HostError, isTransient, logTail, logUnavailable, parseThread, threadOf, type Fetch, type HostClient, type HostRead, type HostUser, type PipelineView, type ThreadView } from './hosting.ts'

/** 凭据的引用名：环境变量的写法，按托管地址各一个。 */
export const tokenRef = (host: string) => `SUPERAGENT_GITHUB_${host.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

/** API 地址：github.com 是 `api.github.com`，GitHub Enterprise 是 `<地址>/api/v3`。 */
export const apiBase = (host: string) => host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`

/**
 * 本机 gh 的令牌：先读配置 `hosts.yml` 的 `oauth_token`，gh 把令牌存进钥匙串时配置里没有，再试 `gh auth token -h <地址>`。都取不到时为 null。
 * 配置在 `$GH_CONFIG_DIR`、`$XDG_CONFIG_HOME/gh`、`~/.config/gh` 或（Windows）`%APPDATA%/GitHub CLI`。
 */
export async function ghToken(host: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const dirs = [env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, 'gh'), join(homedir(), '.config', 'gh'), env.APPDATA && join(env.APPDATA, 'GitHub CLI')]
  for (const dir of dirs) {
    if (!dir) continue
    const text = await readFile(join(dir, 'hosts.yml'), 'utf8').catch(() => null)
    const token = text === null ? null : ghConfigToken(text, host)
    if (token) return token
  }
  // 没装 gh 或没登录这个地址时命令失败，当作没有
  const output = await promisify(execFile)('gh', ['auth', 'token', '-h', host], { timeout: 5000 }).catch(() => null)
  return output?.stdout.trim() || null
}

/** 只认 gh 写出的那种缩进：顶格的地址、四格的 `oauth_token:`。 */
export function ghConfigToken(config: string, host: string): string | null {
  let inHost = false
  for (const line of config.split(/\r?\n/)) {
    const hostLine = /^(\S[^:]*):\s*$/.exec(line)
    if (hostLine) { inHost = hostLine[1]!.trim().replace(/^["']|["']$/g, '').toLowerCase() === host; continue }
    const token = inHost && /^ {4}oauth_token:\s*["']?([^"'\s#]+)["']?/.exec(line)
    if (token) return token[1]!
  }
  return null
}

interface Notification {
  id: string
  reason: string
  updated_at: string
  repository: { full_name: string }
  subject: { title: string; url: string | null; type: string }
}
interface User { login?: string; name?: string | null }
interface Issue { number: number; title: string; state: string; html_url: string; body: string | null; updated_at: string; closed_at: string | null; closed_by?: User | null; pull_request?: { merged_at: string | null } }
/** 三种评论（普通评论、代码行评论、review）合成的一条时间线；`id` 带种类，三种的编号互不相干。 */
interface Comment { id: string; author: User | undefined; at: string; body: string; url: string }

/** 只有通知、没有新评论时也成事件的通知原因：指派、请求 review、@我（新 Issue、PR 的描述里）、CI 失败。其余（我发起的、参与过的）只看新评论。 */
const NOTIFICATION_ONLY = new Set(['assign', 'review_requested', 'mention', 'team_mention', 'ci_activity'])

export class GithubClient implements HostClient {
  readonly platform = 'github'
  /** 上一次通知请求的 `Last-Modified`：带上它没变化时回 304，不计配额。 */
  private lastModified: string | null = null
  /** 上一次通知请求时的仓库集合（小写排序）：勾选仓库变化时清掉 `lastModified`，避免 304 跳过新增仓库的通知。 */
  private lastProjectsKey: string | null = null
  /** 上一次通知请求从哪读起（毫秒）：这次更早（回看）时不带 `lastModified`，否则没有新通知就回 304，更早的读不到。 */
  private lastSince = 0
  /** `X-Poll-Interval` 要求的下一次通知请求时间（毫秒）；不到就跳过这一轮。 */
  private nextPoll = 0

  constructor(readonly host: string, private readonly token: string, private readonly fetch: Fetch, private readonly now: () => number = Date.now) {}

  private async request(path: string, signal?: AbortSignal, headers: Record<string, string> = {}) {
    try {
      return await this.fetch(`${apiBase(this.host)}${path}`, {
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...headers },
        ...signal ? { signal } : {},
      })
    } catch (error) {
      throw new HostError('unreachable', String(error))
    }
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.parse<T>(await this.request(path, signal))
  }

  private async parse<T>(response: Awaited<ReturnType<Fetch>>): Promise<T> {
    // 403 也可能是限流（带 x-ratelimit-remaining: 0），那时下一轮重试，不算令牌失效
    if (response.status === 403 && response.headers?.get('x-ratelimit-remaining') === '0') throw new HostError('unreachable', 'rate limited')
    if (response.status === 401 || response.status === 403) throw new HostError('unauthorized', `HTTP ${response.status}`)
    if (!response.ok) throw new HostError(response.status === 404 ? 'unsupported' : 'unreachable', `HTTP ${response.status}`)
    try {
      return await response.json() as T
    } catch {
      throw new HostError('unsupported', 'response is not JSON')
    }
  }

  /** 校验令牌：`/user` 有 `login` 才算；再读一次通知，细粒度令牌或缺 `notifications`、`repo` 权限时这里就报令牌无效。 */
  async user(signal?: AbortSignal): Promise<HostUser> {
    const user = await this.get<{ id?: number; login?: string; name?: string | null }>('/user', signal)
    if (typeof user?.login !== 'string' || typeof user.id !== 'number') throw new HostError('unsupported', 'no login')
    await this.get('/notifications?per_page=1', signal)
    return { id: user.id, username: user.login, name: user.name || user.login }
  }

  /**
   * 勾选仓库在 `since`（毫秒，服务器时间）之后的通知。Issue、PR 的通知按评论成事件（见 {@link comments}），一条评论一个，
   * `kind` 是通知原因；没有别人的新评论时，指派、请求 review 这类通知用通知本身成一个事件。CI 只看 `ci_activity`，其余类型（发布、讨论等）不读。
   * 一条通知的评论没读成不影响其余（见 {@link isTransient}）。不跳过 @我 的评论：GitHub 没有单独的 @我 一路。`latest` 取通知的 `updated_at` 里最新的。
   * ponytail: 只取第一页 50 条通知（新到旧），一轮新增超过 50 条时中间的会漏；1 分钟一轮碰不到
   */
  async events(projects: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead> {
    if (this.now() < this.nextPoll) return { events: [], latest: null, skipped: true }
    const normalized = projects.map(project => project.toLowerCase())
    const projectSet = new Set(normalized)
    const projectsKey = [...projectSet].sort().join('\u0000')
    const ifModifiedSince = this.lastProjectsKey === projectsKey && since >= this.lastSince ? this.lastModified : null
    const response = await this.request(`/notifications?all=true&per_page=50&since=${encodeURIComponent(new Date(since).toISOString())}`, signal, ifModifiedSince ? { 'if-modified-since': ifModifiedSince } : {})
    this.nextPoll = this.now() + Math.max(60, Number(response.headers?.get('x-poll-interval')) || 60) * 1000
    if (response.status === 304) return { events: [], latest: null }
    const notifications = (await this.parse<Notification[]>(response)).filter(item => Date.parse(item.updated_at) > since)
    const nextModified = response.headers?.get('last-modified') ?? null
    const latest = notifications.length ? Math.max(...notifications.map(item => Date.parse(item.updated_at))) : null
    const out: FeedEvent[] = [], failed: string[] = []
    for (const item of notifications.filter(item => projectSet.has(item.repository.full_name.toLowerCase()))) {
      const repo = item.repository.full_name
      if (item.subject.type === 'CheckSuite') {
        // CI 没有 Issue、PR 编号：线程按通知各一个，不会归到别的工单
        if (item.reason === 'ci_activity') out.push(hostEvent({ id: `git:${this.host}:notification:${item.id}:${Date.parse(item.updated_at)}`, thread: `git:${this.host}:${repo}:ci:${item.id}`, at: Date.parse(item.updated_at), author: '', title: `${repo} ${item.subject.title}`, text: item.subject.title, url: `${webBase(this.host)}/${repo}/actions`, kind: item.reason }))
        continue
      }
      const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(item.subject.url ?? '')?.[1])
      if ((item.subject.type !== 'Issue' && item.subject.type !== 'PullRequest') || !number) continue
      const pr = item.subject.type === 'PullRequest'
      let fresh: Comment[]
      try {
        fresh = (await this.comments(repo, pr, number, since, signal)).filter(comment => comment.author?.login !== me.username)
      } catch (error) {
        if (isTransient(error, signal)) failed.push(repo)
        continue
      }
      const title = `${repo} ${pr ? '!' : '#'}${number} ${item.subject.title}`
      for (const comment of fresh) out.push(commentEvent(this.host, repo, pr, number, title, comment, item.reason))
      if (!fresh.length && NOTIFICATION_ONLY.has(item.reason)) {
        // 同一个通知线程每次更新 id 不变：id 带上更新时间，下一次指派、请求 review 也成事件
        out.push(hostEvent({ id: `git:${this.host}:notification:${item.id}:${Date.parse(item.updated_at)}`, thread: threadOf(this.host, repo, pr, number), at: Date.parse(item.updated_at), author: '', title, text: item.reason, url: htmlUrl(this.host, repo, pr, number), kind: item.reason }))
      }
    }
    // 有评论临时没读成时不记 Last-Modified：下一轮重读才不会收到 304 而漏事件
    this.lastModified = failed.length ? null : nextModified
    this.lastProjectsKey = projectsKey
    this.lastSince = since
    return { events: out, latest, ...failed.length ? { failed } : {} }
  }

  /**
   * 进行中工单关联的 Issue、PR（线程键）在 `since` 之后的新评论（我自己写的 `kind` 是 `own`），与关闭、合并。先读 Issue 本身：`updated_at` 没过 `since` 的不再读评论。
   * 事件 id 与 {@link events} 相同，两路读到同一条评论时按 id 去重。不是这个地址的线程跳过。`latest` 取读到的 `updated_at` 里最新的。
   * ponytail: 每轮最多 20 个线程（调用方按优先顺序给）、每种评论取 100 条；不记「重新打开」与「被提交提到」，要补再读 issue events
   */
  async threadNotes(threads: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead> {
    const out: FeedEvent[] = [], failed: string[] = []
    let latest: number | null = null
    const mine = threads.map(parseThread).filter(thread => thread?.host === this.host).slice(0, 20)
    for (const { project, mr, iid } of mine as NonNullable<ReturnType<typeof parseThread>>[]) {
      try {
        const issue = await this.get<Issue>(`/repos/${project}/issues/${iid}`, signal)
        if (Date.parse(issue.updated_at) <= since) continue
        latest = Math.max(latest ?? 0, Date.parse(issue.updated_at))
        const title = `${project} ${mr ? '!' : '#'}${iid} ${issue.title}`
        for (const comment of await this.comments(project, mr, iid, since, signal)) {
          out.push(commentEvent(this.host, project, mr, iid, title, comment, comment.author?.login === me.username ? 'own' : 'comment'))
        }
        // 关闭与合并我自己操作的也留：工单是否已经做完由执行模型据此去核实
        const merged = issue.pull_request?.merged_at
        const ended = merged ?? issue.closed_at
        if (issue.state === 'closed' && ended && Date.parse(ended) > since) {
          out.push(hostEvent({ id: `git:${this.host}:state:${project}#${iid}:${Date.parse(ended)}`, thread: threadOf(this.host, project, mr, iid), at: Date.parse(ended), author: name(issue.closed_by), title, text: merged ? 'merged' : 'closed', url: issue.html_url, kind: 'state', ends: true }))
        }
      } catch (error) {
        if (isTransient(error, signal)) failed.push(project)
      }
    }
    return { events: out, latest, ...failed.length ? { failed } : {} }
  }

  /** 一个 Issue 或 PR 的标题、描述、状态与最近 30 条评论（PR 含代码行评论与 review，时间先后）。 */
  async thread(project: string, mr: boolean, iid: number, signal?: AbortSignal): Promise<ThreadView> {
    const issue = await this.get<Issue>(`/repos/${project}/issues/${iid}`, signal)
    const comments = (await this.comments(project, mr, iid, 0, signal)).slice(-30)
    const state = issue.pull_request?.merged_at ? 'merged' : issue.state
    return {
      title: issue.title, state, url: issue.html_url, description: issue.body ?? '', comments: comments.map(comment => ({ author: name(comment.author), at: comment.at, body: comment.body })),
      ...mr ? { pipeline: await this.pipeline(project, iid, signal) } : {},
    }
  }

  /**
   * PR 头提交的 check runs 当作一次流水线：有失败的算 failed，还有没跑完的算 running，否则 success；没有 check run 时为 null。
   * 失败的作业里，GitHub Actions 的读作业日志（check run 的 id 就是作业 id，接口跳转到存储地址下载），别的应用的取它报告的标题与摘要。
   * 读不了时给原因而不是抛错（线程本身已经读到了）；细粒度令牌读日志要 Actions 读权限。
   */
  private async pipeline(repo: string, number: number, signal?: AbortSignal): Promise<PipelineView | { error: string } | null> {
    type Run = { id: number; name: string; status: string; conclusion: string | null; html_url: string; app?: { slug?: string }; output?: { title?: string | null; summary?: string | null; text?: string | null } }
    try {
      const pull = await this.get<{ head: { sha: string }; html_url: string }>(`/repos/${repo}/pulls/${number}`, signal)
      const { check_runs: runs } = await this.get<{ check_runs: Run[] }>(`/repos/${repo}/commits/${pull.head.sha}/check-runs?per_page=100`, signal)
      if (!runs.length) return null
      const failed = runs.filter(run => run.conclusion !== null && FAILED.includes(run.conclusion))
      const status = failed.length ? 'failed' : runs.some(run => run.status !== 'completed') ? 'running' : 'success'
      const failedJobs = []
      for (const run of failed.slice(0, FAILED_JOBS_MAX)) {
        const log = run.app?.slug === 'github-actions'
          ? await this.request(`/repos/${repo}/actions/jobs/${run.id}/logs`, signal).then(async response => {
            if (!response.ok) throw new HostError('unauthorized', `HTTP ${response.status}`)
            return logTail(await response.text())
          }).catch((error: unknown) => {
            if (signal?.aborted) throw error
            return logUnavailable(error, 'Actions read permission')
          })
          : logTail([run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join('\n'))
        failedJobs.push({ name: run.name, url: run.html_url, log })
      }
      return { status, sha: pull.head.sha, url: `${pull.html_url}/checks`, failedJobs }
    } catch (error) {
      if (signal?.aborted) throw error
      return { error: `cannot read checks with the configured token: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /**
   * `since` 之后建的评论，时间先后：普通评论，PR 另加代码行评论与 review（只有「批准」「要求修改」或有正文的 review）。
   * ponytail: 每种取第一页 100 条（旧到新），一个线程超过 100 条时 `since` 之后的仍取得到（按 since 过滤），读整个线程时拿到的是最早的 100 条
   */
  private async comments(repo: string, pr: boolean, number: number, since: number, signal?: AbortSignal): Promise<Comment[]> {
    const after = since ? `&since=${encodeURIComponent(new Date(since).toISOString())}` : ''
    type Raw = { id: number; user?: User; body?: string | null; html_url: string; created_at?: string; submitted_at?: string; state?: string }
    const issue = await this.get<Raw[]>(`/repos/${repo}/issues/${number}/comments?per_page=100${after}`, signal)
    const lines = pr ? await this.get<Raw[]>(`/repos/${repo}/pulls/${number}/comments?per_page=100${after}`, signal) : []
    const reviews = pr ? (await this.get<Raw[]>(`/repos/${repo}/pulls/${number}/reviews?per_page=100`, signal)).filter(review => review.submitted_at && (review.body || review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED')) : []
    const all: Comment[] = [
      ...issue.map(raw => ({ id: `comment:${raw.id}`, author: raw.user, at: raw.created_at!, body: raw.body ?? '', url: raw.html_url })),
      ...lines.map(raw => ({ id: `review-comment:${raw.id}`, author: raw.user, at: raw.created_at!, body: raw.body ?? '', url: raw.html_url })),
      ...reviews.map(raw => ({ id: `review:${raw.id}`, author: raw.user, at: raw.submitted_at!, body: [raw.state === 'COMMENTED' ? '' : raw.state!.toLowerCase().replace('_', ' '), raw.body ?? ''].filter(Boolean).join(': '), url: raw.html_url })),
    ]
    // 评论的 since 按更新时间过滤：改过的旧评论也会回来，这里按建的时间再筛一次
    return all.filter(comment => Date.parse(comment.at) > since).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  }
}

const name = (user: User | null | undefined) => user?.name || user?.login || ''
const webBase = (host: string) => `https://${host}`
const htmlUrl = (host: string, repo: string, pr: boolean, number: number) => `${webBase(host)}/${repo}/${pr ? 'pull' : 'issues'}/${number}`

/** 一条评论的事件；通知与工单线程两路共用，id 相同才能去重。 */
function commentEvent(host: string, repo: string, pr: boolean, number: number, title: string, comment: Comment, kind: string): FeedEvent {
  return hostEvent({ id: `git:${host}:${comment.id}`, thread: threadOf(host, repo, pr, number), at: Date.parse(comment.at), author: name(comment.author), title, text: comment.body, url: comment.url, kind })
}

/** 算没通过的 check run 结论；`neutral`、`skipped`、`cancelled` 不算（取消多是被新推送顶掉）。 */
const FAILED = ['failure', 'timed_out', 'startup_failure', 'action_required']
