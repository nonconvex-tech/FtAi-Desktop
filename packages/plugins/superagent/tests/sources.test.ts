import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { GitlabClient, glabConfigToken, glabToken, tokenRef } from '../src/sources/gitlab.ts'
import type { Fetch } from '../src/sources/hosting.ts'
import { Feeds } from '../src/feeds.ts'
import { GitFeed, type GitCursor } from '../src/sources/git-feed.ts'
import { patchState, state, type Store } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

/** 来源开关都开着的存储（新用户默认全关，关着的来源不读）。 */
function feedStore(): Store {
  const store = memoryStore()
  const value = store.global.get()
  void store.global.set({ ...value, settings: { ...value.settings, feeds: { git: true, chat: true, mail: true } } })
  return store
}

const json = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body })
const ctx = (credentials: Record<string, string> = {}) => ({
  logger: { warn: vi.fn(), info: vi.fn() },
  credentials: {
    resolve: async (ref: string) => credentials[ref] ? { value: credentials[ref], source: 'plugin' } : null,
    set: async (ref: string, value: string) => { credentials[ref] = value },
    unset: async (ref: string) => { delete credentials[ref] },
  },
}) as unknown as Context


describe('GitLab', () => {
  it('从 glab 配置里取这个地址的令牌', () => {
    const config = 'git_protocol: ssh\nhosts:\n  gitlab.com:\n    token: aaa\n    api_host: gitlab.com\n  gitlab.example.com:\n    token: "bbb"\nother: 1\n'
    expect(glabConfigToken(config, 'gitlab.example.com')).toBe('bbb')
    expect(glabConfigToken(config, 'gitlab.com')).toBe('aaa')
    expect(glabConfigToken(config, 'example.com')).toBeNull()
  })

  it('待办只要勾选项目里、游标之后的；评论去掉系统、自己的与 @我 的', async () => {
    const calls: string[] = []
    const fetch: Fetch = (url) => {
      calls.push(url.replace('https://gitlab.example.com/api/v4', ''))
      if (url.includes('/todos')) return json([
        { id: 1, project: { path_with_namespace: 'ft/app' }, action_name: 'mentioned', target_type: 'MergeRequest', target: { iid: 7, title: '修复' }, target_url: 'u1', body: '@me 看下', created_at: '2026-11-17T10:00:00+08:00', author: { name: '李四' } },
        { id: 2, project: { path_with_namespace: 'ft/other' }, action_name: 'assigned', target_type: 'Issue', target: { iid: 1 }, created_at: '2026-11-17T10:00:00Z' },
        { id: 3, project: { path_with_namespace: 'ft/app' }, action_name: 'assigned', target_type: 'Issue', target: { iid: 2 }, created_at: '2026-11-16T00:00:00Z' },
      ])
      if (url.includes('/issues?')) return json([{ iid: 3, title: '问题', web_url: 'https://g/i/3', updated_at: '2026-11-17T04:00:00Z' }])
      if (url.includes('/merge_requests?')) return json([])
      return json([
        { id: 10, body: '我看了', system: false, created_at: '2026-11-17T03:00:00Z', author: { username: 'li', name: '李四' } },
        { id: 11, body: '自己的', system: false, created_at: '2026-11-17T03:00:00Z', author: { username: 'me' } },
        { id: 12, body: 'cc @me', system: false, created_at: '2026-11-17T03:00:00Z', author: { username: 'li' } },
        { id: 13, body: 'changed label', system: true, created_at: '2026-11-17T03:00:00Z', author: { username: 'li' } },
        { id: 14, body: '旧的', system: false, created_at: '2026-11-15T03:00:00Z', author: { username: 'li' } },
      ])
    }
    const client = new GitlabClient('gitlab.example.com', 't', fetch)
    const since = Date.parse('2026-11-17T00:00:00Z')
    const todos = await client.todos(new Set(['ft/app']), since)
    expect(todos.events.map(todo => [todo.id, todo.thread, todo.kind])).toEqual([['git:gitlab.example.com:todo:1', 'git:gitlab.example.com:ft/app!7', 'mentioned']])
    // 游标取服务器时间：未勾选项目的新待办也算见过
    expect(todos.latest).toBe(Date.parse('2026-11-17T10:00:00Z'))
    const notes = await client.notes(['ft/app'], { id: 9, username: 'me', name: 'Me' }, since)
    expect(notes.events.map(note => [note.id, note.thread, note.url])).toEqual([['git:gitlab.example.com:note:10', 'git:gitlab.example.com:ft/app#3', 'https://g/i/3#note_10']])
    expect(notes.latest).toBe(Date.parse('2026-11-17T04:00:00Z'))
    expect(calls).toContain('/projects/ft%2Fapp/issues?author_id=9&state=opened&updated_after=2026-11-17T00%3A00%3A00.000Z&order_by=updated_at&sort=asc&per_page=20')
    // 评论新到旧取，多于一页时拿到最新的
    expect(calls).toContain('/projects/ft%2Fapp/issues/3/notes?order_by=created_at&sort=desc&per_page=100')
  })

  it('macOS 上能从 Library/Application Support/glab-cli 读到令牌；单项目/单线程 404 不影响其余', async () => {
    const home = mkdtempSync(join(tmpdir(), 'superagent-glab-'))
    const dir = join(home, 'Library', 'Application Support', 'glab-cli')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.yml'), 'hosts:\n  gitlab.example.com:\n    token: mac-token\n')
    expect(await glabToken('gitlab.example.com', {}, 'darwin', home)).toBe('mac-token')

    const since = Date.parse('2026-11-17T00:00:00Z')
    const me = { id: 9, username: 'me', name: 'Me' }
    const fetch: Fetch = (url) => {
      const path = url.replace('https://gitlab.example.com/api/v4', '')
      if (path.includes('/projects/ft%2Fgone/')) return json({}, 404)
      if (path.includes('/projects/ft%2Fapp/issues?')) return json([{ iid: 3, title: '问题', web_url: 'https://g/i/3', updated_at: '2026-11-17T04:00:00Z' }])
      if (path.includes('/projects/ft%2Fapp/issues/3/notes')) return json([{ id: 10, body: 'hi', system: false, created_at: '2026-11-17T03:00:00Z', author: { username: 'li', name: '李四' } }])
      if (path === '/projects/ft%2Fapp/issues/3') return json({ iid: 3, title: '问题', web_url: 'https://g/i/3' })
      return json([])
    }
    const client = new GitlabClient('gitlab.example.com', 't', fetch)
    expect((await client.notes(['ft/gone', 'ft/app'], me, since)).events.map(e => e.id)).toEqual(['git:gitlab.example.com:note:10'])
    expect((await client.threadNotes(['git:gitlab.example.com:ft/gone#1', 'git:gitlab.example.com:ft/app#3'], me, since)).events.map(e => e.id)).toEqual(['git:gitlab.example.com:note:10'])
  })
})

/** GitLab 来源的时钟：测试里改它。 */
let clock = 0
/** 经调度跑 GitLab 来源一轮（加入时跑的那一轮）。 */
async function round(store: Store, feed: GitFeed, seen: string[] = []) {
  const feeds = new Feeds(ctx(), Promise.resolve(store), triggers => seen.push(...triggers.map(trigger => trigger.id)))
  feeds.add(feed, true)
  await feeds.poll('git')
  feeds.dispose()
}
const gitlabCursor = (store: Store) => (state(store).cursors.git as GitCursor)['gitlab.example.com']

describe('轮询', () => {
  it('GitLab 首次只设游标；之后游标取服务器给的最新时间，没有新的不动', async () => {
    const store = feedStore()
    let todos: unknown[] = []
    const fetch: Fetch = (url) => {
      if (url.endsWith('/user')) return json({ id: 9, username: 'me', name: 'Me' })
      if (url.includes('/todos')) return json(todos)
      return json([])
    }
    const poller = new GitFeed(ctx({ [tokenRef('gitlab.example.com')]: 't' }), store, fetch, () => clock)
    poller.projectsByHost = async () => new Map([['gitlab.example.com', ['ft/app']]])
    const now = Date.parse('2026-11-17T10:00:00Z')
    clock = now
    await round(store, poller)
    expect(gitlabCursor(store)).toEqual({ since: now })
    // 本机时钟快了 5 分钟：游标不跳到本机的 now，按服务器给的时间走
    todos = [{ id: 1, project: { path_with_namespace: 'ft/app' }, action_name: 'mentioned', target_type: 'Issue', target: { iid: 2 }, created_at: '2026-11-17T10:00:30Z' }]
    clock = now + 300_000
    await round(store, poller)
    expect(gitlabCursor(store)).toEqual({ since: Date.parse('2026-11-17T10:00:30Z') })
    todos = []
    clock = now + 360_000
    await round(store, poller)
    expect(gitlabCursor(store)).toEqual({ since: Date.parse('2026-11-17T10:00:30Z') })
  })

  it('进行中工单的 GitLab 线程读别人的新评论；与「我发起的」重叠的只一个事件，已结束工单的不读', async () => {
    const store = feedStore()
    const seen: string[] = []
    const calls: string[] = []
    const fetch: Fetch = (url) => {
      const path = url.replace('https://gitlab.example.com/api/v4', '')
      calls.push(path)
      if (path === '/user') return json({ id: 9, username: 'me', name: 'Me' })
      if (path.includes('/todos')) return json([])
      // 「我发起的」里也有 #3，读到同一条评论 10
      if (path.includes('/issues?')) return json([{ iid: 3, title: '问题', web_url: 'https://g/i/3', updated_at: '2026-11-17T04:00:00Z' }])
      if (path.includes('/merge_requests?')) return json([])
      if (path.includes('/resource_state_events')) return json([])
      if (path === '/projects/ft%2Fapp/issues/5') return json({ iid: 5, title: '别人的', web_url: 'https://g/i/5' })
      if (path.startsWith('/projects/ft%2Fapp/issues/5/notes')) return json([
        { id: 20, body: '补充一下', system: false, created_at: '2026-11-17T05:00:00Z', author: { username: 'li', name: '李四' } },
        { id: 21, body: '自己的', system: false, created_at: '2026-11-17T05:00:00Z', author: { username: 'me' } },
        { id: 22, body: 'cc @me', system: false, created_at: '2026-11-17T05:00:00Z', author: { username: 'li' } },
        { id: 23, body: 'changed label', system: true, created_at: '2026-11-17T05:00:00Z', author: { username: 'li' } },
        { id: 24, body: '旧的', system: false, created_at: '2026-11-15T05:00:00Z', author: { username: 'li' } },
      ])
      return json([{ id: 10, body: '我看了', system: false, created_at: '2026-11-17T03:00:00Z', author: { username: 'li', name: '李四' } }])
    }
    const poller = new GitFeed(ctx({ [tokenRef('gitlab.example.com')]: 't' }), store, fetch, () => clock)
    poller.projectsByHost = async () => new Map([['gitlab.example.com', ['ft/app']]])
    const ticket = (id: string, status: string, threads: string[]) => ({ id, status, threads, updatedAt: 0 }) as never
    await store.table('tickets').put('t1', ticket('t1', 'running', ['git:gitlab.example.com:ft/app#5', 'git:gitlab.example.com:ft/app#3', 'git:gitlab.example.com:ft/other#1', 'chat:g']))
    await store.table('tickets').put('t2', ticket('t2', 'done', ['git:gitlab.example.com:ft/app#8']))
    await patchState(store, { cursors: { git: { 'gitlab.example.com': { since: Date.parse('2026-11-17T00:00:00Z') } } } })
    clock = Date.parse('2026-11-17T06:00:00Z')
    await round(store, poller, seen)
    expect(seen.sort()).toEqual(['git:gitlab.example.com:note:10', 'git:gitlab.example.com:note:20'])
    const trigger = store.table('triggers').get('git:gitlab.example.com:note:20')
    expect(trigger).toMatchObject({ thread: 'git:gitlab.example.com:ft/app#5', title: 'ft/app #5 别人的', url: 'https://g/i/5#note_20', kind: 'note' })
    // 已结束工单与未勾选项目的线程不读；游标取三路里最新的服务器时间
    expect(calls.some(path => path.includes('/issues/8') || path.includes('ft%2Fother'))).toBe(false)
    expect(gitlabCursor(store)).toEqual({ since: Date.parse('2026-11-17T05:00:00Z') })
  })

  it('工单线程的状态变化与「被提到」的系统备注成事件（我自己操作的也算），其他系统备注不成', async () => {
    const store = feedStore()
    const seen: string[] = []
    const fetch: Fetch = (url) => {
      const path = url.replace('https://gitlab.example.com/api/v4', '')
      if (path === '/user') return json({ id: 9, username: 'me', name: 'Me' })
      if (path === '/projects/ft%2Fapp/issues/5') return json({ iid: 5, title: '别人的', web_url: 'https://g/i/5' })
      if (path.startsWith('/projects/ft%2Fapp/issues/5/notes')) return json([
        { id: 31, body: 'mentioned in commit abc123', system: true, created_at: '2026-11-17T05:00:00Z', author: { username: 'me' } },
        { id: 32, body: 'changed label', system: true, created_at: '2026-11-17T05:00:00Z', author: { username: 'li' } },
      ])
      if (path.startsWith('/projects/ft%2Fapp/issues/5/resource_state_events')) return json([
        { id: 40, state: 'closed', created_at: '2026-11-17T05:30:00Z', source_commit: null, source_merge_request_id: 7, user: { username: 'li', name: '李四' } },
        { id: 41, state: 'reopened', created_at: '2026-11-15T05:00:00Z', source_commit: null, source_merge_request_id: null, user: { username: 'me' } },
      ])
      return json([])
    }
    const poller = new GitFeed(ctx({ [tokenRef('gitlab.example.com')]: 't' }), store, fetch, () => clock)
    poller.projectsByHost = async () => new Map([['gitlab.example.com', ['ft/app']]])
    await store.table('tickets').put('t1', { id: 't1', status: 'suggested', threads: ['git:gitlab.example.com:ft/app#5'], updatedAt: 0 } as never)
    await patchState(store, { cursors: { git: { 'gitlab.example.com': { since: Date.parse('2026-11-17T00:00:00Z') } } } })
    clock = Date.parse('2026-11-17T06:00:00Z')
    await round(store, poller, seen)
    expect(seen.sort()).toEqual(['git:gitlab.example.com:note:31', 'git:gitlab.example.com:state:40'])
    expect(store.table('triggers').get('git:gitlab.example.com:state:40')).toMatchObject({ kind: 'state', text: 'closed via a merge request', author: '李四', url: 'https://g/i/5', threadIsTask: true, ends: true })
    expect(store.table('triggers').get('git:gitlab.example.com:note:31')).toMatchObject({ kind: 'state', text: 'mentioned in commit abc123' })
    // 状态变化也推游标
    expect(gitlabCursor(store)).toEqual({ since: Date.parse('2026-11-17T05:30:00Z') })
  })

  it('令牌先用自己存的，没有时用 glab 的；校验失败的不缓存', async () => {
    const fetch = vi.fn<Fetch>(() => json({ id: 1, username: 'me', name: 'Me' }))
    const credentials = { [tokenRef('gitlab.com')]: 'stored' }
    const poller = new GitFeed(ctx(credentials), feedStore(), fetch)
    const auth = await poller.authOf('gitlab.com')
    expect(auth).toMatchObject({ source: 'token', user: { username: 'me' } })
    expect(fetch.mock.calls[0]![1].headers['PRIVATE-TOKEN']).toBe('stored')
    fetch.mockImplementation(() => json({}, 401))
    await expect(poller.setToken('example.com', 'bad')).rejects.toMatchObject({ code: 'unauthorized' })
    expect(credentials[tokenRef('example.com')]).toBeUndefined()
  })
})

describe('来源调度', () => {
  it('事件加上来源前缀、缺字段的丢掉、链接只认 http(s)；出错时游标不动', async () => {
    const store = feedStore()
    const seen: string[] = []
    const feeds = new Feeds(ctx(), Promise.resolve(store), triggers => seen.push(...triggers.map(trigger => trigger.id)), () => {}, () => 7)
    let fail = false
    const poll = vi.fn(async (cursor: number | null) => {
      if (fail) throw new Error('down')
      return { events: [
        { id: 'a', text: 'hi', url: 'javascript:alert(1)', priority: 'low' as const },
        { id: 'b', text: 'yo', thread: 'room', url: 'https://x/b', at: 3 },
        { id: 'c' } as never,
      ], cursor: (cursor ?? 0) + 1 }
    })
    feeds.add({ id: 'chat', name: 'Chat', threadIsTask: false, poll })
    await feeds.poll('chat')
    expect(seen).toEqual(['chat:a', 'chat:b'])
    expect(store.table('triggers').get('chat:a')).toMatchObject({ source: 'chat', thread: 'chat:a', at: 7, url: null, priority: 'low', threadIsTask: false })
    expect(store.table('triggers').get('chat:b')).toMatchObject({ thread: 'chat:room', at: 3, url: 'https://x/b', priority: 'high' })
    expect(state(store).cursors.chat).toBe(1)
    fail = true
    await feeds.poll('chat')
    expect(state(store).cursors.chat).toBe(1)
    fail = false
    await feeds.poll('chat')
    expect(poll).toHaveBeenLastCalledWith(1, expect.any(AbortSignal), {})
  })

  it('id 不合法或已被占用时拒绝；撤销后同一个 id 能再注册，游标接着用', async () => {
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const feed = (id: string) => ({ id, name: id, threadIsTask: false, poll: vi.fn(async () => ({ events: [], cursor: 5 })) })
    expect(() => feeds.add(feed('Bad Id'))).toThrow()
    const off = feeds.add(feed('mail'))
    expect(() => feeds.add(feed('mail'))).toThrow()
    await feeds.poll('mail')
    off()
    expect(feeds.has('mail')).toBe(false)
    const again = feed('mail')
    feeds.add(again)
    await feeds.poll('mail')
    expect(again.poll).toHaveBeenCalledWith(5, expect.any(AbortSignal), {})
  })
})

describe('来源开关', () => {
  it('关着的来源不读，打开后读', async () => {
    const store = memoryStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const poll = vi.fn(async () => ({ events: [], cursor: 1 }))
    feeds.add({ id: 'chat', name: 'Chat', threadIsTask: false, poll })
    await feeds.poll('chat')
    expect(poll).not.toHaveBeenCalled()
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { chat: true } } }))
    await feeds.poll('chat')
    expect(poll).toHaveBeenCalledTimes(1)
  })
})

describe('注册服务', () => {
  it('注册的来源进调度，内置来源的 id 不给用', async () => {
    const { Context } = await import('cordis')
    const { MessageFeeds } = await import('../src/feeds.ts')
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const service = new MessageFeeds(new Context(), feeds)
    const feed = (id: string) => ({ id, name: ` ${id} `, threadIsTask: false, poll: async () => ({ events: [{ id: '1', text: 'hi' }], cursor: null }) })
    expect(() => service.register(feed('inbox'))).toThrow()
    const off = service.register(feed('mail'))
    await feeds.poll('mail')
    expect(feeds.list(store)).toEqual([{ id: 'mail', name: 'mail', builtin: false, enabled: true, available: true, provider: null, options: [] }])
    expect(store.table('triggers').get('mail:1')).toMatchObject({ source: 'mail', text: 'hi' })
    off()
    // 撤销后记得它：设置页照样列出，开关灰掉
    expect(feeds.list(store)).toEqual([{ id: 'mail', name: 'mail', builtin: false, enabled: true, available: false, provider: null, options: [] }])
  })

  it('选项按声明的键传给 poll；工具与读法只算开着的来源；候选按来源取', async () => {
    const store = feedStore()
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { ...current.settings.feeds, off: false }, feedOptions: { chat: { groups: ['g1'], stale: ['x'] } } } }))
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const poll = vi.fn(async () => ({ events: [], cursor: 1 }))
    const choices = vi.fn(async () => [{ id: 'g1', label: '项目群' }, { id: 'g2', label: '闲聊群' }])
    const title = { 'zh-CN': '群', 'en-US': 'Groups' }
    feeds.add({ id: 'chat', name: 'Chat', provider: { 'zh-CN': '聊天', 'en-US': 'Chat app' }, threadIsTask: false, options: [{ key: 'groups', kind: 'multi-select', title, choices }], tools: ['chat_read', 'chat_search'], hint: ' Use chat_read. ', poll })
    feeds.add({ id: 'off', name: 'Off', threadIsTask: false, tools: ['off_read'], hint: 'Never shown.', poll: vi.fn(async () => ({ events: [], cursor: 1 })) })
    await feeds.poll('chat')
    expect(poll).toHaveBeenLastCalledWith(null, expect.any(AbortSignal), { groups: ['g1'] })
    const { settings } = state(store)
    expect(feeds.tools(settings)).toEqual(['chat_read', 'chat_search'])
    expect(feeds.hints(settings)).toEqual([{ id: 'chat', hint: 'Use chat_read.' }])
    expect(feeds.list(store).find(feed => feed.id === 'chat')).toMatchObject({ provider: { 'en-US': 'Chat app' }, options: [{ key: 'groups', title, chosen: 1 }] })
    expect(await feeds.choices('chat', 'groups', new AbortController().signal)).toEqual([{ id: 'g1', label: '项目群' }, { id: 'g2', label: '闲聊群' }])
    expect(await feeds.choices('chat', 'nope', new AbortController().signal)).toBeNull()
    expect(state(store).knownFeeds.chat).toEqual({ name: 'Chat', provider: { 'zh-CN': '聊天', 'en-US': 'Chat app' } })
  })

  it('声明里不合格的工具与选项丢掉，读法截断', () => {
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    feeds.add({
      id: 'chat', name: 'Chat', threadIsTask: false, poll: async () => ({ events: [], cursor: null }),
      tools: ['Bad Tool', 'chat_read'], hint: 'x'.repeat(600),
      options: [{ key: 'a', kind: 'multi-select', title: { 'zh-CN': '', 'en-US': '' }, choices: async () => [] }],
    })
    const { settings } = state(store)
    expect(feeds.tools(settings)).toEqual(['chat_read'])
    expect(feeds.hints(settings)[0]!.hint.length).toBeLessThanOrEqual(500)
    expect(feeds.list(store).find(feed => feed.id === 'chat')!.options).toEqual([])
  })
})
