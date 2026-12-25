import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { ghConfigToken, GithubClient } from '../src/sources/github.ts'
import { GitFeed } from '../src/sources/git-feed.ts'
import type { Fetch } from '../src/sources/hosting.ts'
import { state } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Promise.resolve({ ok: status < 400, status, json: async () => body, text: async () => typeof body === 'string' ? body : JSON.stringify(body), headers: { get: (name: string) => headers[name] ?? null } })
const me = { id: 1, username: 'me', name: 'Me' }
const since = Date.parse('2026-11-17T00:00:00Z')
const at = (hour: number) => `2026-11-17T0${hour}:00:00Z`

describe('GitHub', () => {
  it('从 gh 配置里取这个地址的令牌', () => {
    const config = 'github.com:\n    oauth_token: aaa\n    user: me\n    users:\n        me:\n            oauth_token: zzz\nghe.example.com:\n    git_protocol: https\n    oauth_token: "bbb"\n'
    expect(ghConfigToken(config, 'github.com')).toBe('aaa')
    expect(ghConfigToken(config, 'ghe.example.com')).toBe('bbb')
    expect(ghConfigToken(config, 'example.com')).toBeNull()
  })

  it('通知按评论成事件；没有新评论的指派与 CI 用通知本身；别的仓库、别的类型不读；之后带 If-Modified-Since，遵守轮询间隔', async () => {
    const headers: Record<string, string>[] = []
    let now = since
    const fetch: Fetch = (url, init) => {
      const path = url.replace('https://ghe.example.com/api/v3', '')
      headers.push(init.headers)
      if (path.startsWith('/notifications')) {
        if (init.headers['if-modified-since']) return reply(null, 304)
        return reply([
          { id: 'n1', reason: 'review_requested', updated_at: at(3), repository: { full_name: 'ft/app' }, subject: { title: '加缓存', url: 'https://ghe.example.com/api/v3/repos/ft/app/pulls/7', type: 'PullRequest' } },
          { id: 'n2', reason: 'assign', updated_at: at(2), repository: { full_name: 'ft/app' }, subject: { title: '修崩溃', url: 'https://ghe.example.com/api/v3/repos/ft/app/issues/3', type: 'Issue' } },
          { id: 'n3', reason: 'ci_activity', updated_at: at(1), repository: { full_name: 'ft/app' }, subject: { title: 'CI failed', url: null, type: 'CheckSuite' } },
          { id: 'n4', reason: 'subscribed', updated_at: at(1), repository: { full_name: 'ft/app' }, subject: { title: 'v1', url: 'https://x/releases/1', type: 'Release' } },
          { id: 'n5', reason: 'mention', updated_at: at(1), repository: { full_name: 'ft/other' }, subject: { title: '别处', url: 'https://x/issues/1', type: 'Issue' } },
        ], 200, { 'last-modified': 'Tue, 17 Nov 2026 03:00:00 GMT', 'x-poll-interval': '120' })
      }
      if (path.startsWith('/repos/ft/app/issues/7/comments')) return reply([
        { id: 70, user: { login: 'li' }, body: '看下这里', html_url: 'https://h/c70', created_at: at(3) },
        { id: 71, user: { login: 'me' }, body: '自己的', html_url: 'https://h/c71', created_at: at(3) },
        { id: 72, user: { login: 'li' }, body: '改过的旧评论', html_url: 'https://h/c72', created_at: '2026-11-16T00:00:00Z' },
      ])
      if (path.startsWith('/repos/ft/app/pulls/7/comments')) return reply([{ id: 80, user: { login: 'li' }, body: '这行', html_url: 'https://h/r80', created_at: at(2) }])
      if (path.startsWith('/repos/ft/app/pulls/7/reviews')) return reply([
        { id: 90, user: { login: 'li' }, body: '', state: 'CHANGES_REQUESTED', html_url: 'https://h/v90', submitted_at: at(3) },
        { id: 91, user: { login: 'li' }, body: '', state: 'COMMENTED', html_url: 'https://h/v91', submitted_at: at(3) },
      ])
      return reply([])
    }
    const client = new GithubClient('ghe.example.com', 't', fetch, () => now)
    const read = await client.events(['ft/app'], me, since)
    expect(read.events.map(event => [event.id, event.thread, event.kind])).toEqual([
      ['git:ghe.example.com:review-comment:80', 'git:ghe.example.com:ft/app!7', 'review_requested'],
      ['git:ghe.example.com:comment:70', 'git:ghe.example.com:ft/app!7', 'review_requested'],
      ['git:ghe.example.com:review:90', 'git:ghe.example.com:ft/app!7', 'review_requested'],
      ['git:ghe.example.com:notification:n2:' + Date.parse(at(2)), 'git:ghe.example.com:ft/app#3', 'assign'],
      ['git:ghe.example.com:notification:n3:' + Date.parse(at(1)), 'git:ghe.example.com:ft/app:ci:n3', 'ci_activity'],
    ])
    expect(read.events[2]!.text).toBe('changes requested')
    expect(read.events[3]!.url).toBe('https://ghe.example.com/ft/app/issues/3')
    expect(read.latest).toBe(Date.parse(at(3)))
    expect(headers[0]!.authorization).toBe('Bearer t')
    // 不到 X-Poll-Interval 不请求；到了带 If-Modified-Since，304 时没有事件、游标不动
    const count = headers.length
    now += 60_000
    expect(await client.events(['ft/app'], me, since)).toEqual({ events: [], latest: null, skipped: true })
    expect(headers.length).toBe(count)
    now += 60_000
    expect(await client.events(['ft/app'], me, since)).toEqual({ events: [], latest: null })
    expect(headers.at(-1)!['if-modified-since']).toBe('Tue, 17 Nov 2026 03:00:00 GMT')
  })

  it('工单线程：没更新的不读评论；合并标结束；自己的评论标为本人', async () => {
    const calls: string[] = []
    const fetch: Fetch = url => {
      const path = url.replace('https://api.github.com', '')
      calls.push(path)
      if (path === '/repos/ft/app/issues/5') return reply({ number: 5, title: '旧的', state: 'open', html_url: 'https://github.com/ft/app/issues/5', body: '', updated_at: '2026-11-16T00:00:00Z', closed_at: null })
      if (path === '/repos/ft/app/issues/7') return reply({ number: 7, title: '加缓存', state: 'closed', html_url: 'https://github.com/ft/app/pull/7', body: '', updated_at: at(4), closed_at: at(4), closed_by: { login: 'li' }, pull_request: { merged_at: at(4) } })
      if (path.startsWith('/repos/ft/app/issues/7/comments')) return reply([
        { id: 1, user: { login: 'me' }, body: '合了', html_url: 'https://h/1', created_at: at(4) },
        { id: 2, user: { login: 'li' }, body: '好', html_url: 'https://h/2', created_at: at(4) },
      ])
      return reply([])
    }
    const client = new GithubClient('github.com', 't', fetch)
    const read = await client.threadNotes(['git:github.com:ft/app#5', 'git:github.com:ft/app!7', 'git:gitlab.com:ft/app#1'], me, since)
    expect(read.events.map(event => [event.id, event.kind, event.ends])).toEqual([
      ['git:github.com:comment:1', 'own', undefined],
      ['git:github.com:comment:2', 'comment', undefined],
      [`git:github.com:state:ft/app#7:${Date.parse(at(4))}`, 'state', true],
    ])
    expect(read.events[2]).toMatchObject({ text: 'merged', author: 'li' })
    expect(read.latest).toBe(Date.parse(at(4)))
    expect(calls.filter(path => path.startsWith('/repos/ft/app/issues/5/'))).toEqual([])
  })

  it('令牌缺通知权限（细粒度令牌）时校验不过；限流不算令牌失效', async () => {
    const fetch = vi.fn<Fetch>(url => url.endsWith('/user') ? reply({ id: 1, login: 'me' }) : reply({}, 403))
    await expect(new GithubClient('github.com', 't', fetch).user()).rejects.toMatchObject({ code: 'unauthorized' })
    fetch.mockImplementation(() => reply({}, 403, { 'x-ratelimit-remaining': '0' }))
    await expect(new GithubClient('github.com', 't', fetch).user()).rejects.toMatchObject({ code: 'unreachable' })
  })

  it('拉评论中途失败不提前记 Last-Modified，新增仓库时清掉 Last-Modified，仓库匹配忽略大小写', async () => {
    let now = since
    let failComments = true
    const ifModified: (string | null)[] = []
    const fetch: Fetch = (url, init) => {
      const path = url.replace('https://api.github.com', '')
      if (path.startsWith('/notifications')) {
        ifModified.push(init.headers['if-modified-since'] ?? null)
        if (init.headers['if-modified-since']) return reply(null, 304)
        return reply([
          { id: 'n1', reason: 'comment', updated_at: at(2), repository: { full_name: 'MyOrg/App' }, subject: { title: '修 bug', url: 'https://api.github.com/repos/MyOrg/App/issues/9', type: 'Issue' } },
        ], 200, { 'last-modified': 'Tue, 17 Nov 2026 02:00:00 GMT' })
      }
      if (path.startsWith('/repos/MyOrg/App/issues/9/comments')) {
        if (failComments) return reply({}, 502)
        return reply([{ id: 10, user: { login: 'li' }, body: 'hi', html_url: 'https://h/10', created_at: at(2) }])
      }
      return reply([])
    }
    const client = new GithubClient('github.com', 't', fetch, () => now)
    // 第一次拉评论 502 失败：报给调用方（游标不动），不记 Last-Modified
    expect(await client.events(['myorg/app'], me, since)).toMatchObject({ events: [], failed: ['MyOrg/App'] })
    failComments = false
    now += 60_000
    const retry = await client.events(['myorg/app'], me, since)
    expect(retry.events.map(event => event.id)).toEqual(['git:github.com:comment:10'])
    expect(ifModified).toEqual([null, null])
    // 同一仓库集合带上 If-Modified-Since；仓库集合变了则清掉
    now += 60_000
    await client.events(['myorg/app'], me, since)
    now += 60_000
    await client.events(['myorg/app', 'myorg/other'], me, since)
    expect(ifModified).toEqual([null, null, 'Tue, 17 Nov 2026 02:00:00 GMT', null])
  })

  it('一条通知的评论读不到不影响其余：404/403 跳过，5xx 报失败，401 仍抛出', async () => {
    let broken = 404
    const note = (number: number) => ({ id: `n${number}`, reason: 'comment', updated_at: at(2), repository: { full_name: 'ft/app' }, subject: { title: 't', url: `https://api.github.com/repos/ft/app/issues/${number}`, type: 'Issue' } })
    const fetch: Fetch = url => {
      if (url.includes('/notifications')) return reply([note(1), note(2)])
      if (url.includes('/issues/1/')) return reply({}, broken)
      return reply([{ id: 22, user: { login: 'li' }, body: 'ok', html_url: 'https://h/22', created_at: at(2) }])
    }
    const read = () => new GithubClient('github.com', 't', fetch).events(['ft/app'], me, since)
    for (const [status, failed] of [[404, undefined], [403, undefined], [502, ['ft/app']]] as const) {
      broken = status
      const result = await read()
      expect(result.events.map(event => event.id)).toEqual(['git:github.com:comment:22'])
      expect(result.failed).toEqual(failed)
    }
    broken = 401
    await expect(read()).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('工单线程里单条 404/403 跳过，不影响其余线程；401 仍抛出', async () => {
    const fetch: Fetch = url => {
      const path = url.replace('https://api.github.com', '')
      if (path === '/repos/ft/app/issues/1') return reply({}, 404)
      if (path === '/repos/ft/app/issues/2') return reply({ number: 2, title: '还在', state: 'open', html_url: 'https://github.com/ft/app/issues/2', body: '', updated_at: at(4), closed_at: null })
      if (path.startsWith('/repos/ft/app/issues/2/comments')) return reply([{ id: 22, user: { login: 'li' }, body: 'ok', html_url: 'https://h/22', created_at: at(4) }])
      if (path === '/repos/ft/app/issues/3') return reply({}, 401)
      return reply([])
    }
    const client = new GithubClient('github.com', 't', fetch)
    const read = await client.threadNotes(['git:github.com:ft/app#1', 'git:github.com:ft/app#2'], me, since)
    expect(read.events.map(event => event.id)).toEqual(['git:github.com:comment:22'])
    await expect(client.threadNotes(['git:github.com:ft/app#3'], me, since)).rejects.toMatchObject({ code: 'unauthorized' })
  })
})

describe('平台识别', () => {
  const home = { logger: { warn: vi.fn() }, credentials: { resolve: async () => null } } as unknown as Context

  it('公共地址直接认；自建地址探测一次记下；连不上的不记', async () => {
    const store = memoryStore()
    const calls: string[] = []
    let down = false
    const fetch: Fetch = url => {
      calls.push(url)
      if (down) return Promise.reject(new Error('offline'))
      if (url === 'https://gl.example.com/api/v4/version') return reply({}, 401)
      if (url === 'https://ghe.example.com/api/v3/meta') return reply({ installed_version: '3.12.0' })
      if (url === 'https://gitea.example.com/api/v3/meta') return reply('<html>', 200)
      return reply(null, 404)
    }
    const feed = new GitFeed(home, store, fetch)
    expect(await feed.platformOf('github.com')).toBe('github')
    expect(await feed.platformOf('gitlab.com')).toBe('gitlab')
    expect(calls).toEqual([])
    expect(await feed.platformOf('gl.example.com')).toBe('gitlab')
    expect(await feed.platformOf('ghe.example.com')).toBe('github')
    expect(await feed.platformOf('gitea.example.com')).toBe('unsupported')
    expect(state(store).platforms).toEqual({ 'gl.example.com': 'gitlab', 'ghe.example.com': 'github', 'gitea.example.com': 'unsupported' })
    const probed = calls.length
    expect(await feed.platformOf('ghe.example.com')).toBe('github')
    expect(calls.length).toBe(probed)
    down = true
    expect(await feed.platformOf('new.example.com')).toBeNull()
    expect(state(store).platforms['new.example.com']).toBeUndefined()
  })

  it('回看：没连上、限流间隔内没去读时起点留着；读的时候不因没有新通知而跳过更早的', async () => {
    let now = Date.parse(at(8)), online = false
    const reads: { since: string | null; conditional: boolean }[] = []
    const fetch: Fetch = (url, init) => {
      const { pathname, searchParams } = new URL(url)
      if (!online) return reply(null, 502)
      if (pathname === '/user') return reply({ id: 1, login: 'me', name: 'Me' })
      if (pathname === '/notifications' && searchParams.get('since')) {
        const conditional = 'if-modified-since' in init.headers
        reads.push({ since: searchParams.get('since'), conditional })
        return conditional ? reply(null, 304) : reply([], 200, { 'last-modified': 'Tue, 17 Nov 2026 03:00:00 GMT' })
      }
      // 工单线程见到的时间比回看起点晚得多
      if (pathname === '/repos/ft/app/issues/5') return reply({ number: 5, title: '缓存', state: 'open', html_url: 'https://github.com/ft/app/issues/5', body: '', updated_at: at(6), closed_at: null })
      return reply([])
    }
    const store = memoryStore()
    const credentials = { resolve: async () => ({ value: 't' }) }
    const feed = new GitFeed({ credentials, logger: { warn() {} } } as unknown as Context, store, fetch, () => now)
    feed.projectsByHost = async () => new Map([['github.com', ['ft/app']]])
    // 客户端的限流间隔按真实时钟算
    vi.useFakeTimers({ now, toFake: ['Date'] })
    try {
      const start = { since: since }
      // 没连上：起点换成这个地址自己的，下一轮还从那里读
      expect((await feed.poll({ '*': start })).cursor).toEqual({ 'github.com': start })
      online = true
      // 平时读过一次（之后带 If-Modified-Since），紧接着回看
      const later = { 'github.com': { since: Date.parse(at(7)) } }
      expect((await feed.poll(later)).cursor).toEqual(later)
      await store.table('tickets').put('t1', { id: 't1', status: 'running', threads: ['git:github.com:ft/app#5'], updatedAt: 0 } as never)
      const throttled = (await feed.poll({ '*': start })).cursor
      expect(throttled).toEqual({ 'github.com': start })
      expect(reads).toHaveLength(1)
      vi.setSystemTime(now += 60_000)
      await feed.poll(throttled)
      expect(reads[1]).toEqual({ since: new Date(since - 60_000).toISOString(), conditional: false })
    } finally { vi.useRealTimers() }
  })

  it('服务端临时出错（502）时不记成不支持，恢复后再探认出 GitLab', async () => {
    const store = memoryStore()
    let broken = true
    const fetch: Fetch = () => broken ? reply(null, 502) : reply({ version: '17.0.0' })
    const feed = new GitFeed(home, store, fetch)
    expect(await feed.platformOf('gl.example.com')).toBeNull()
    expect(state(store).platforms['gl.example.com']).toBeUndefined()
    broken = false
    expect(await feed.platformOf('gl.example.com')).toBe('gitlab')
  })
})
