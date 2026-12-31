import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { GitlabClient, glabConfigToken, glabToken, tokenRef } from '../src/sources/gitlab.ts'
import type { Fetch } from '../src/sources/hosting.ts'
import { Evaluator } from '../src/eval.ts'
import type { MessageFeedEntry, ReservedFeedIds } from '@ftai/plugin-sdk-internal/host'
import { collectFeeds, Feeds } from '../src/feeds.ts'
import { GitFeed, type GitCursor } from '../src/sources/git-feed.ts'
import { patchState, state, type Store } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

/** 来源开关都开着的存储（来源默认全关，关着的不读）。 */
function feedStore(): Store {
  const store = memoryStore()
  const value = store.global.get()
  void store.global.set({ ...value, settings: { ...value.settings, feeds: { git: true, chat: true, mail: true } } })
  return store
}

const json = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body, text: async () => typeof body === 'string' ? body : JSON.stringify(body) })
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

  it('一个仓库临时出错：别的照常读，游标不动，好了之后补读', async () => {
    const store = feedStore(), seen: string[] = []
    let broken = true
    const note = (id: number, at: string) => ({ id, body: '看下', system: false, created_at: at, author: { username: 'li', name: '李四' } })
    const fetch: Fetch = (url) => {
      const path = url.replace('https://gitlab.example.com/api/v4', '')
      if (path === '/user') return json({ id: 9, username: 'me', name: 'Me' })
      if (broken && path.includes('ft%2Fa/')) return Promise.reject(new Error('timeout'))
      if (path.includes('/issues?')) return json([{ iid: 1, title: 'T', web_url: 'https://g/1', updated_at: '2026-11-17T10:05:00Z' }])
      if (path.includes('/issues/1/notes')) return json([path.includes('ft%2Fa/') ? note(1, '2026-11-17T10:02:00Z') : note(2, '2026-11-17T10:05:00Z')])
      return json([])
    }
    const poller = new GitFeed(ctx({ [tokenRef('gitlab.example.com')]: 't' }), store, fetch, () => clock)
    poller.projectsByHost = async () => new Map([['gitlab.example.com', ['ft/a', 'ft/b']]])
    const since = clock = Date.parse('2026-11-17T10:00:00Z')
    await round(store, poller, seen)
    clock = since + 6 * 60_000
    await round(store, poller, seen)
    expect(seen).toEqual(['git:gitlab.example.com:note:2'])
    expect(gitlabCursor(store)).toEqual({ since })
    broken = false
    await round(store, poller, seen)
    expect(seen).toContain('git:gitlab.example.com:note:1')
    expect(gitlabCursor(store)).toEqual({ since: Date.parse('2026-11-17T10:05:00Z') })
  })

  it('进行中工单的 GitLab 线程读新评论，自己的标为本人、助理代发的不读；与「我发起的」重叠的只一个事件，已结束工单的不读', async () => {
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
        { id: 25, body: '助理代发的', system: false, created_at: '2026-11-17T01:00:30Z', author: { username: 'me' } },
        { id: 22, body: 'cc @me', system: false, created_at: '2026-11-17T05:00:00Z', author: { username: 'li' } },
        { id: 23, body: 'changed label', system: true, created_at: '2026-11-17T05:00:00Z', author: { username: 'li' } },
        { id: 24, body: '旧的', system: false, created_at: '2026-11-15T05:00:00Z', author: { username: 'li' } },
      ])
      return json([{ id: 10, body: '我看了', system: false, created_at: '2026-11-17T03:00:00Z', author: { username: 'li', name: '李四' } }])
    }
    const poller = new GitFeed(ctx({ [tokenRef('gitlab.example.com')]: 't' }), store, fetch, () => clock)
    poller.projectsByHost = async () => new Map([['gitlab.example.com', ['ft/app']]])
    const ticket = (id: string, status: string, threads: string[]) => ({ id, status, threads, updatedAt: 0, publishedAt: Date.parse('2026-11-17T01:00:00Z') }) as never
    await store.table('tickets').put('t1', ticket('t1', 'running', ['git:gitlab.example.com:ft/app#5', 'git:gitlab.example.com:ft/app#3', 'git:gitlab.example.com:ft/other#1', 'chat:g']))
    await store.table('tickets').put('t2', ticket('t2', 'done', ['git:gitlab.example.com:ft/app#8']))
    await patchState(store, { cursors: { git: { 'gitlab.example.com': { since: Date.parse('2026-11-17T00:00:00Z') } } } })
    clock = Date.parse('2026-11-17T06:00:00Z')
    await round(store, poller, seen)
    expect(seen.sort()).toEqual(['git:gitlab.example.com:note:10', 'git:gitlab.example.com:note:20', 'git:gitlab.example.com:note:21'])
    expect(store.table('triggers').get('git:gitlab.example.com:note:21')).toMatchObject({ kind: 'own', priority: 'low' })
    const trigger = store.table('triggers').get('git:gitlab.example.com:note:20')
    expect(trigger).toMatchObject({ thread: 'git:gitlab.example.com:ft/app#5', title: 'ft/app #5 别人的', url: 'https://g/i/5#note_20', kind: 'note' })
    // 已结束工单与未勾选项目的线程不读；游标取三路里最新的服务器时间
    expect(calls.some(path => path.includes('/issues/8') || path.includes('ft%2Fother'))).toBe(false)
    expect(gitlabCursor(store)).toEqual({ since: Date.parse('2026-11-17T05:00:00Z') })
  })

  it('会话只能读用户自己仓库的托管地址，别的地址一个请求也不发', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'superagent-repo-'))
    mkdirSync(join(repo, '.git'))
    writeFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = git@gitlab.com:ft/app.git\n')
    const asked: string[] = []
    const git = new GitFeed(ctx({ [tokenRef('gitlab.com')]: 't' }), feedStore(), url => { asked.push(new URL(url).host); return json({ id: 1, username: 'me', name: 'Me' }) })
    expect(await git.clientForRepos('data.evil.example', [repo])).toBeNull()
    expect(asked).toEqual([])
    expect(await git.clientForRepos('gitlab.com', [repo])).not.toBeNull()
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
  it('没设过的来源（注册来源与收件箱）一律不读；打开的读，关掉的不读', async () => {
    const store = memoryStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    // 读一轮游标加一：看游标就知道读没读，不数调用次数
    const poll = async (cursor: unknown) => ({ events: [], cursor: (typeof cursor === 'number' ? cursor : 0) + 1 })
    feeds.add({ id: 'chat', name: 'Chat', threadIsTask: false, poll })
    feeds.add({ id: 'inbox-mail', name: 'Mail', threadIsTask: false, poll }, true)
    const read = async (...ids: string[]) => { await Promise.all(ids.map(id => feeds.poll(id))); return [state(store).cursors.chat, state(store).cursors['inbox-mail']] }
    expect(await read('chat', 'inbox-mail')).toEqual([undefined, undefined])
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { chat: true } } }))
    expect(await read('chat', 'inbox-mail')).toEqual([1, undefined])
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { chat: false } } }))
    expect(await read('chat')).toEqual([1, undefined])
  })

  it('回看：给了 since 的开着的来源换成从那时读起的游标，再读一轮', async () => {
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const poll = vi.fn(async (cursor: number | null) => ({ events: [], cursor: cursor ?? 100 }))
    const plain = vi.fn(async () => ({ events: [], cursor: 7 }))
    feeds.add({ id: 'chat', name: 'Chat', threadIsTask: false, poll, since: at => at / 1000 })
    feeds.add({ id: 'mail', name: 'Mail', threadIsTask: false, poll: plain })
    await Promise.all([feeds.poll('chat'), feeds.poll('mail')])
    await feeds.rewind(5000, ['chat', 'mail'])
    await Promise.all([feeds.poll('chat'), feeds.poll('mail')])
    expect(poll).toHaveBeenLastCalledWith(5, expect.any(AbortSignal), {})
    expect(plain).toHaveBeenLastCalledWith(7, expect.any(AbortSignal), {})
  })
})

describe('关着的来源的工具', () => {
  it('提供来源的插件撤了、工具还在时，按记下的工具名照样拦；开着的来源也声明的不拦', async () => {
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const poll = async () => ({ events: [], cursor: null })
    const off = feeds.add({ id: 'chat', name: 'Chat', threadIsTask: false, tools: ['chat_read', 'shared_read'], poll })
    feeds.add({ id: 'mail', name: 'Mail', threadIsTask: false, tools: ['shared_read'], poll })
    await feeds.poll('chat')
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { chat: false, mail: true } } }))
    off()
    expect([...feeds.blockedTools(store).keys()]).toEqual(['chat_read'])
  })

  it('Git 关着时评估会话里没有读它的工具，调用也拒绝；开着时才有', async () => {
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    const git = new GitFeed(ctx(), store)
    feeds.add({ id: 'git', name: 'Git', threadIsTask: true, tools: git.tools, poll: async () => ({ events: [], cursor: null }) }, true)
    feeds.add({ id: 'chat', name: 'Chat', threadIsTask: false, poll: async () => ({ events: [], cursor: null }) })
    await feeds.poll('chat')
    /** 开着这些来源时，评估会话里有没有读 Git 的工具（注册在会话上的不受白名单限制），关口拒不拒绝。 */
    const assess = async (on: Record<string, boolean>) => {
      await patchState(store, current => ({ settings: { ...current.settings, feeds: on } }))
      await store.table('triggers').put('e', { id: 'e', source: 'chat', thread: 'chat:c', at: 1, author: 'a', title: '', text: 'x', url: null, kind: 'mention', priority: 'high', threadIsTask: false, status: 'pending', ticketIds: [], rejectedBy: [], misses: 2 })
      const seen = Promise.withResolvers<{ listed: boolean; refused: boolean }>()
      const create = async ({ setup }: { setup(agent: unknown): void }) => {
        const registered: string[] = []
        setup({
          tools: {
            register: (tool: { name: string }) => { registered.push(tool.name) }, restrict() {},
            guard: (check: (execution: { name: string }) => unknown) => seen.resolve({ listed: registered.includes('superagent_git_read'), refused: check({ name: 'superagent_git_read' }) !== undefined }),
          },
          systemPrompt: { section() {} },
        })
        return { agent: { id: 'm', followup: async () => {}, whenIdle: async () => {} }, dispose: async () => {} }
      }
      const home = { logger: { warn() {} }, agents: { create, resume: create }, permissionPresets: { set: async () => {} }, ftaiConfiguredModels: { get: async () => null } } as unknown as Context
      const evaluator = new Evaluator(home, store, {
        memory: async () => '', git: async () => null, feedTools: () => feeds.tools(state(store).settings), blockedTools: () => feeds.blockedTools(store),
        hints: () => [], repos: async () => new Map(), projects: async () => new Map(), changed() {},
      })
      evaluator.kick()
      const result = await seen.promise
      await evaluator.dispose()
      return result
    }
    expect(await assess({ git: false, chat: true })).toEqual({ listed: false, refused: true })
    expect(await assess({ git: true, chat: true })).toEqual({ listed: true, refused: false })
  })
})

describe('注册服务', () => {
  it('宿主交来的来源进调度，撤销后还记得它', async () => {
    const store = feedStore()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {})
    // 宿主登记处的替身：来源的一轮读取经它回到提供来源的插件
    let deliver!: (entries: MessageFeedEntry[]) => void
    let reserved: ReservedFeedIds | undefined
    const calls: unknown[] = []
    const registry = {
      open: (ids: ReservedFeedIds, callback: typeof deliver) => { reserved = ids; deliver = callback; return () => {} },
      poll: async (feed: number, cursor: unknown, options: unknown) => { calls.push({ feed, cursor, options }); return { events: [{ id: '1', text: 'hi', at: 2000 }], cursor: 7 } },
      since: async (feed: number, at: number) => ({ feed, at }),
      choices: async () => [{ id: 'g1', label: ' 项目群 ' }],
    }
    collectFeeds({ messageFeedRegistry: registry, effect: () => () => {}, logger: { warn: vi.fn() } } as unknown as Context, feeds)
    // 内置来源与收件箱子来源的 id 不给别的插件用
    expect(reserved).toEqual({ ids: ['git', 'inbox'], prefixes: ['inbox-'] })

    const info = { name: ' mail ', threadIsTask: false, options: [{ key: 'groups', kind: 'multi-select', title: { 'zh-CN': '群', 'en-US': 'Groups' } }] }
    deliver([{ registration: 3, id: 'mail', rewindable: true, info }])
    await feeds.poll('mail')
    expect(calls[0]).toEqual({ feed: 3, cursor: null, options: { groups: [] } })
    expect(feeds.list(store)[0]).toMatchObject({ id: 'mail', name: 'mail', builtin: false, enabled: true, available: true })
    expect(store.table('triggers').get('mail:1')).toMatchObject({ source: 'mail', text: 'hi' })
    expect(await feeds.choices('mail', 'groups', new AbortController().signal)).toEqual([{ id: 'g1', label: '项目群' }])
    // 回看的游标由来源给，可能要等
    await feeds.rewind(1000, ['mail'])
    await feeds.poll('mail')
    expect(calls).toContainEqual({ feed: 3, cursor: { feed: 3, at: 1000 }, options: { groups: [] } })

    // 撤销后马上重新注册的是另一项登记，接着上次的游标读
    deliver([{ registration: 4, id: 'mail', rewindable: false, info }])
    await feeds.poll('mail')
    expect(calls.at(-1)).toEqual({ feed: 4, cursor: 7, options: { groups: [] } })
    deliver([])
    expect(feeds.list(store)[0]).toMatchObject({ id: 'mail', name: 'mail', enabled: true, available: false })
  })

  it('连续失败 3 轮才提示出错；成功一轮清掉', async () => {
    const store = feedStore()
    const changes = vi.fn()
    const feeds = new Feeds(ctx(), Promise.resolve(store), () => {}, changes)
    let failure: Error | null = new Error('boom')
    feeds.add({ id: 'mail', name: 'Mail', threadIsTask: false, poll: async () => { if (failure) throw failure; return { events: [], cursor: null } } })
    const error = () => feeds.list(store).find(feed => feed.id === 'mail')!.error
    await feeds.poll('mail')
    await feeds.poll('mail')
    expect(error()).toBeNull()
    await feeds.poll('mail')
    expect(error()).toBe('failing')
    failure = null
    await feeds.poll('mail')
    expect(error()).toBeNull()
    // 关着的来源不提示
    failure = new Error('boom')
    for (let round = 0; round < 3; round++) await feeds.poll('mail')
    expect(error()).toBe('failing')
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { mail: false } } }))
    expect(error()).toBeNull()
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
    expect([...feeds.blockedTools(store).keys()]).toEqual(['off_read'])
    expect(feeds.hints(settings)).toEqual([{ id: 'chat', hint: 'Use chat_read.' }])
    expect(feeds.list(store).find(feed => feed.id === 'chat')).toMatchObject({ provider: { 'en-US': 'Chat app' }, options: [{ key: 'groups', title, chosen: 1 }] })
    expect(await feeds.choices('chat', 'groups', new AbortController().signal)).toEqual([{ id: 'g1', label: '项目群' }, { id: 'g2', label: '闲聊群' }])
    expect(await feeds.choices('chat', 'nope', new AbortController().signal)).toBeNull()
    expect(state(store).knownFeeds.chat).toEqual({ name: 'Chat', provider: { 'zh-CN': '聊天', 'en-US': 'Chat app' }, tools: ['chat_read', 'chat_search'] })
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
