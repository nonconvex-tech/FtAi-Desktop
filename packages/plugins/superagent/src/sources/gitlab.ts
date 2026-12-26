/**
 * GitLab 来源（API v4，gitlab.com 与自建同一套）：按托管地址各一份令牌，轮询待办（To-Do）、我发起的 Issue、MR 的新评论与进行中工单所在 Issue、MR 的新评论。
 * 只读：插件里没有任何写 GitLab 的请求。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { FeedEvent } from '@ftai/plugin-sdk/host'
import { FAILED_JOBS_MAX, hostEvent, HostError, isTransient, logTail, logUnavailable, parseThread, threadOf, type Fetch, type HostClient, type HostRead, type HostUser, type PipelineView, type ThreadView } from './hosting.ts'

/** 凭据的引用名：环境变量的写法，按托管地址各一个。 */
export const tokenRef = (host: string) => `SUPERAGENT_GITLAB_${host.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

/**
 * 读本机 glab 的配置里这个地址的令牌（`hosts.<地址>.token`）。glab 把令牌存进钥匙串时配置里没有，读不到时为 null。
 * 配置在 `$GLAB_CONFIG_DIR`、`$XDG_CONFIG_HOME/glab-cli`、（macOS）`~/Library/Application Support/glab-cli`、`~/.config/glab-cli` 或（Windows）`%APPDATA%/glab-cli`。
 */
export async function glabToken(host: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): Promise<string | null> {
  const dirs = [
    env.GLAB_CONFIG_DIR,
    env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, 'glab-cli'),
    platform === 'darwin' && join(home, 'Library', 'Application Support', 'glab-cli'),
    join(home, '.config', 'glab-cli'),
    env.APPDATA && join(env.APPDATA, 'glab-cli'),
  ]
  for (const dir of dirs) {
    if (!dir) continue
    const text = await readFile(join(dir, 'config.yml'), 'utf8').catch(() => null)
    const token = text === null ? null : glabConfigToken(text, host)
    if (token) return token
  }
  return null
}

/** 只认 glab 写出的那种缩进：`hosts:` 下两格的地址、四格的 `token:`。 */
export function glabConfigToken(config: string, host: string): string | null {
  let inHosts = false, inHost = false
  for (const line of config.split(/\r?\n/)) {
    if (/^\S/.test(line)) { inHosts = /^hosts:\s*$/.test(line); inHost = false; continue }
    if (!inHosts) continue
    const hostLine = /^ {2}(\S[^:]*):\s*$/.exec(line)
    if (hostLine) { inHost = hostLine[1]!.trim().replace(/^["']|["']$/g, '').toLowerCase() === host; continue }
    const token = inHost && /^ {4}token:\s*["']?([^"'\s#]+)["']?/.exec(line)
    if (token) return token[1]!
  }
  return null
}

interface Todo {
  id: number
  project?: { path_with_namespace?: string }
  author?: { username?: string; name?: string }
  action_name: string
  target_type: string
  target?: { iid?: number; title?: string; web_url?: string; author?: { username?: string; name?: string } }
  target_url?: string
  body?: string
  created_at: string
}
interface Item { iid: number; title: string; web_url: string; updated_at: string }
interface Note { id: number; body: string; system: boolean; created_at: string; author?: { username?: string; name?: string } }
/** Issue / MR 的状态变化。GitLab 13.2 起关闭、合并、重新打开只记在这里，不再写系统备注。 */
interface StateEvent { id: number; state: string; created_at: string; source_commit: string | null; source_merge_request_id: number | null; user?: { username?: string; name?: string } }

export class GitlabClient implements HostClient {
  readonly platform = 'gitlab'
  constructor(readonly host: string, private readonly token: string, private readonly fetch: Fetch) {}

  private async request(path: string, signal?: AbortSignal) {
    let response
    try {
      response = await this.fetch(`https://${this.host}/api/v4${path}`, { headers: { 'PRIVATE-TOKEN': this.token, accept: 'application/json' }, ...signal ? { signal } : {} })
    } catch (error) {
      throw new HostError('unreachable', String(error))
    }
    if (response.status === 401 || response.status === 403) throw new HostError('unauthorized', `HTTP ${response.status}`)
    if (!response.ok) throw new HostError(response.status === 404 ? 'unsupported' : 'unreachable', `HTTP ${response.status}`)
    return response
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await this.request(path, signal)
    try {
      return await response.json() as T
    } catch {
      throw new HostError('unsupported', 'response is not JSON')
    }
  }

  /** 校验令牌，同时确认这是 GitLab：`/user` 有 `username` 才算。 */
  async user(signal?: AbortSignal): Promise<HostUser> {
    const user = await this.get<Partial<HostUser>>('/user', signal)
    if (typeof user?.username !== 'string' || typeof user.id !== 'number') throw new HostError('unsupported', 'no username')
    return { id: user.id, username: user.username, name: typeof user.name === 'string' ? user.name : user.username }
  }

  /**
   * 勾选项目里、`since`（毫秒，GitLab 服务器时间）之后建的待办。每个地址一次请求。
   * `latest` 是这一轮见到的最新时间（服务器时间），作下一轮的游标；没见到新的时为 null。
   * ponytail: 只取第一页 100 条（新到旧），一轮新增超过 100 条时中间的会漏；1 分钟一轮碰不到
   */
  async todos(projects: Set<string>, since: number, signal?: AbortSignal): Promise<HostRead> {
    const projectSet = new Set([...projects].map(project => project.toLowerCase()))
    const todos = (await this.get<Todo[]>('/todos?state=pending&per_page=100', signal)).filter(todo => Date.parse(todo.created_at) > since)
    const latest = todos.length ? Math.max(...todos.map(todo => Date.parse(todo.created_at))) : null
    const events = todos.filter(todo => projectSet.has((todo.project?.path_with_namespace ?? '').toLowerCase()) && todo.target?.iid !== undefined).map(todo => {
      const project = todo.project!.path_with_namespace!
      // 用户自己加的 To-Do（marked）的 author 是用户本人：改记 Issue / MR 的作者，免得执行模型说成是用户自己提的
      const author = todo.action_name === 'marked' ? todo.target?.author : todo.author
      return hostEvent({
        id: `git:${this.host}:todo:${todo.id}`,
        thread: threadOf(this.host, project, todo.target_type === 'MergeRequest', todo.target!.iid!),
        at: Date.parse(todo.created_at),
        author: author?.name ?? author?.username ?? '',
        title: `${project} ${todo.target_type === 'MergeRequest' ? '!' : '#'}${todo.target!.iid} ${todo.target?.title ?? ''}`.trim(),
        text: todo.body ?? '',
        url: todo.target_url ?? todo.target?.web_url ?? null,
        kind: todo.action_name,
      })
    })
    return { events, latest }
  }

  /** 待办与我发起的 Issue、MR 的新评论（见 {@link todos}、{@link notes}）；游标取两路里最新的。 */
  async events(projects: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead> {
    const todos = await this.todos(new Set(projects), since, signal)
    const notes = await this.notes(projects, me, since, signal)
    const latest = Math.max(todos.latest ?? 0, notes.latest ?? 0)
    return { events: [...todos.events, ...notes.events], latest: latest || null, ...notes.failed ? { failed: notes.failed } : {} }
  }

  /** 一个 Issue 或 MR 的标题、描述、状态与最近 30 条非系统评论（时间先后）。 */
  async thread(project: string, mr: boolean, iid: number, signal?: AbortSignal): Promise<ThreadView> {
    const base = `/projects/${encodeURIComponent(project)}/${mr ? 'merge_requests' : 'issues'}/${iid}`
    const item = await this.get<{ title: string; state: string; web_url: string; description: string | null }>(base, signal)
    const notes = await this.get<Note[]>(`${base}/notes?order_by=created_at&sort=desc&per_page=30`, signal)
    return {
      title: item.title, state: item.state, url: item.web_url, description: item.description ?? '',
      comments: notes.filter(note => !note.system).reverse().map(note => ({ author: note.author?.name ?? note.author?.username ?? '', at: note.created_at, body: note.body })),
      ...mr ? { pipeline: await this.pipeline(project, iid, signal) } : {},
    }
  }

  /**
   * MR 最近一次流水线与其中失败的作业（不含允许失败的）、作业日志末尾。读不了流水线（令牌缺 `read_api`）时给原因而不是抛错：
   * 线程本身已经读到了。单个作业的日志读不到时只在那个作业上说明。
   * ponytail: 下游流水线（trigger 作业）里失败的作业不展开，只看到 trigger 作业本身失败；要看再按 bridges 递归
   */
  private async pipeline(project: string, iid: number, signal?: AbortSignal): Promise<PipelineView | { error: string } | null> {
    const encoded = encodeURIComponent(project)
    type Pipeline = { id: number; status: string; sha: string; web_url: string }
    type Job = { id: number; name: string; web_url: string; allow_failure: boolean }
    try {
      const [latest] = await this.get<Pipeline[]>(`/projects/${encoded}/merge_requests/${iid}/pipelines?per_page=1`, signal)
      if (!latest) return null
      const jobs = (await this.get<Job[]>(`/projects/${encoded}/pipelines/${latest.id}/jobs?scope[]=failed&per_page=100`, signal)).filter(job => !job.allow_failure).slice(0, FAILED_JOBS_MAX)
      const failedJobs = []
      for (const job of jobs) {
        const log = await this.request(`/projects/${encoded}/jobs/${job.id}/trace`, signal).then(async response => logTail(await response.text()), (error: unknown) => {
          if (signal?.aborted) throw error
          return logUnavailable(error, 'read_api')
        })
        failedJobs.push({ name: job.name, url: job.web_url, log })
      }
      return { status: latest.status, sha: latest.sha, url: latest.web_url, failedJobs }
    } catch (error) {
      if (signal?.aborted) throw error
      // 项目关了流水线（404）：当作没有
      if (error instanceof HostError && error.code === 'unsupported') return null
      return { error: `cannot read pipelines with the configured token: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /**
   * 我发起的、还开着的 Issue 与 MR 在 `since` 之后的新评论：不含系统备注、我自己的与 @我 的（@我 的已经在待办里）。
   * `latest` 取这些 Issue / MR 的 `updated_at`（服务器时间）里最新的：我自己的评论、推送也会让游标往前走，不必每轮重读。
   * ponytail: 每个项目每轮最多 20 个 Issue 或 MR、每个取最新的 100 条评论；超出的会漏（只在睡醒补跑、或别的项目一直出错游标不动时可能碰到），要补再按项目记水位
   */
  async notes(projects: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead> {
    const out: FeedEvent[] = [], failed: string[] = []
    let latest: number | null = null
    for (const project of projects) {
      const encoded = encodeURIComponent(project)
      try {
        for (const [kind, mr] of [['issues', false], ['merge_requests', true]] as const) {
          const query = `author_id=${me.id}&state=opened&updated_after=${encodeURIComponent(new Date(since).toISOString())}&order_by=updated_at&sort=asc&per_page=20`
          const items = await this.get<Item[]>(`/projects/${encoded}/${kind}?${query}`, signal)
          for (const item of items) {
            const updated = Date.parse(item.updated_at)
            if (updated > (latest ?? 0)) latest = updated
            // 新到旧取：评论多于一页时拿到的是最新的，而不是最早的那些旧评论
            const notes = await this.get<Note[]>(`/projects/${encoded}/${kind}/${item.iid}/notes?order_by=created_at&sort=desc&per_page=100`, signal)
            for (const note of freshNotes(notes, me, since)) out.push(noteEvent(this.host, project, mr, item, note))
          }
        }
      } catch (error) {
        if (isTransient(error, signal)) failed.push(project)
      }
    }
    return { events: out, latest, ...failed.length ? { failed } : {} }
  }

  /**
   * 进行中工单关联的 Issue / MR（线程键）在 `since` 之后的新评论，规则与 {@link notes} 相同。
   * 我自己写的评论也读，`kind` 是 `own`：用户可能就在那里说了不用做、已经做了。
   * 工单常来自别人的 Issue（如指派给我），后续讨论不 @我 时没有待办，也不在「我发起的」里，只能按线程读。
   * 另外留下状态变化（关闭、合并、重新打开，读 `resource_state_events`）与「被提交或 MR 提到」的系统备注，我自己操作的也留：
   * 工单是否已经做完由执行模型据此去核实。每个线程因此每轮多一次请求。
   * 事件 id 与 {@link notes} 相同，两路读到同一条评论时按 id 去重。不是这个地址的线程跳过。
   * `latest` 取读到的 `since` 之后评论的 `created_at` 最大值（服务器时间）。
   * ponytail: 每轮最多 20 个线程（调用方按优先顺序给）、每个取最新的 100 条评论；超出的线程这一轮不读，游标照走，其间的评论会漏；要补再按线程记水位
   */
  async threadNotes(threads: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead> {
    const out: FeedEvent[] = [], failed: string[] = []
    let latest: number | null = null
    const mine = threads.map(parseThread).filter(thread => thread?.host === this.host).slice(0, 20)
    for (const { project, mr, iid } of mine as NonNullable<ReturnType<typeof parseThread>>[]) {
      const base = `/projects/${encodeURIComponent(project)}/${mr ? 'merge_requests' : 'issues'}/${iid}`
      try {
        const notes = (await this.get<Note[]>(`${base}/notes?order_by=created_at&sort=desc&per_page=100`, signal)).filter(note => Date.parse(note.created_at) > since)
        for (const note of notes) latest = Math.max(latest ?? 0, Date.parse(note.created_at))
        const fresh = freshNotes(notes, me, since)
        const own = notes.filter(note => !note.system && note.author?.username === me.username)
        const mentions = notes.filter(note => note.system && MENTION_NOTE.test(note.body))
        const states = (await this.get<StateEvent[]>(`${base}/resource_state_events?per_page=100`, signal)).filter(event => Date.parse(event.created_at) > since)
        for (const event of states) latest = Math.max(latest ?? 0, Date.parse(event.created_at))
        // 标题与链接只在有新事件时才去取，省掉大多数轮次的这次请求
        if (!fresh.length && !own.length && !mentions.length && !states.length) continue
        const item = { ...await this.get<Item>(base, signal), iid }
        for (const note of fresh) out.push(noteEvent(this.host, project, mr, item, note))
        for (const note of own) out.push(noteEvent(this.host, project, mr, item, note, 'own'))
        for (const note of mentions) out.push(noteEvent(this.host, project, mr, item, note, 'state'))
        for (const event of states) out.push(stateEvent(this.host, project, mr, item, event))
      } catch (error) {
        if (isTransient(error, signal)) failed.push(project)
      }
    }
    return { events: out, latest, ...failed.length ? { failed } : {} }
  }
}

/** 要成为事件的评论：`since` 之后的、非系统、不是我写的、没有 @我（@我 的已经在待办里，避免同一条在工单里出现两次）。 */
function freshNotes(notes: Note[], me: HostUser, since: number): Note[] {
  const mention = new RegExp(`(^|[^\\w.-])@${me.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'i')
  return notes.filter(note => !note.system && Date.parse(note.created_at) > since && note.author?.username !== me.username && !mention.test(note.body))
}

/** 说明有改动提到它的系统备注（GitLab 的英文原文）：mentioned in commit / merge request …。其余系统备注（改标签、指派等）不成事件。 */
export const MENTION_NOTE = /^mentioned in (commit|merge request)\b/

/** 一次状态变化的事件，`kind` 是 `state`，正文以 closed / merged / reopened 开头；关闭与合并标 `ends`（建议据此直接结束，见 `routing.ts`）。 */
function stateEvent(host: string, project: string, mr: boolean, item: Pick<Item, 'iid' | 'title' | 'web_url'>, event: StateEvent): FeedEvent {
  const via = event.source_commit ? ` via commit ${event.source_commit}` : event.source_merge_request_id ? ' via a merge request' : ''
  return hostEvent({
    id: `git:${host}:state:${event.id}`,
    thread: threadOf(host, project, mr, item.iid),
    at: Date.parse(event.created_at),
    author: event.user?.name ?? event.user?.username ?? '',
    title: `${project} ${mr ? '!' : '#'}${item.iid} ${item.title}`,
    text: `${event.state}${via}`,
    url: item.web_url,
    kind: 'state',
    ...event.state === 'closed' || event.state === 'merged' ? { ends: true } : {},
  })
}

/** 一条评论的事件；「我发起的」与「工单线程」两路共用，id 相同才能去重。「被提到」的系统备注 `kind` 是 `state`。 */
function noteEvent(host: string, project: string, mr: boolean, item: Pick<Item, 'iid' | 'title' | 'web_url'>, note: Note, kind = 'note'): FeedEvent {
  return hostEvent({
    id: `git:${host}:note:${note.id}`,
    thread: threadOf(host, project, mr, item.iid),
    at: Date.parse(note.created_at),
    author: note.author?.name ?? note.author?.username ?? '',
    title: `${project} ${mr ? '!' : '#'}${item.iid} ${item.title}`,
    text: note.body,
    url: `${item.web_url}#note_${note.id}`,
    kind,
  })
}

