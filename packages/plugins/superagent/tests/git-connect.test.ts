import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONNECT_TIMEOUT_MS, GitFeed } from '../src/sources/git-feed.ts'
import type { Fetch } from '../src/sources/hosting.ts'
import { patchState } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

const json = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body, text: async () => '', headers: { get: () => null } })
const hang = () => new Promise<never>(() => {})
const repo = (name: string, host: string) => {
  const path = join(mkdtempSync(join(tmpdir(), 'git-connect-')), name)
  mkdirSync(join(path, '.git'), { recursive: true })
  writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n\turl = git@${host}:ft/${name}.git\n`)
  return path
}
const home = { logger: { warn() {}, info() {} }, credentials: { resolve: async () => ({ value: 't' }) } } as unknown as Context

afterEach(() => { vi.restoreAllMocks() })

describe('Git 地址不响应', () => {
  it('校验账号一直没有响应时，到时限按连不上算', async () => {
    const limits: number[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      limits.push(ms)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 5)
      return controller.signal
    })
    const feed = new GitFeed(home, memoryStore(), hang as unknown as Fetch)
    expect(await feed.hostView('gitlab.com')).toMatchObject({ platform: 'gitlab', account: null, error: 'unreachable' })
    expect(limits).toContain(CONNECT_TIMEOUT_MS)
  })

  it('查完一个更新一个，不等连不上的；重查期间留着上次的结果；取消勾选的去掉', async () => {
    const store = memoryStore()
    const choose = (...paths: string[]) => patchState(store, current => ({ settings: { ...current.settings, repos: paths.map(path => ({ path })) } }))
    const good = repo('app', 'gitlab.com'), dead = repo('old', 'dead.example.com')
    await choose(dead, good)
    const fetch: Fetch = url => url.startsWith('https://gitlab.com') ? json({ id: 1, username: 'me', name: 'Me' }) : hang()
    const feed = new GitFeed(home, store, fetch)
    const changed = vi.fn()
    void feed.refreshHosts(changed)
    await vi.waitFor(() => expect(feed.views.map(view => [view.host, view.account])).toEqual([['gitlab.com', 'me']]))
    expect(changed).toHaveBeenCalledTimes(1)
    void feed.refreshHosts(changed)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(feed.views).toHaveLength(1)
    expect(changed).toHaveBeenCalledTimes(1)
    await choose(dead)
    void feed.refreshHosts(changed)
    await vi.waitFor(() => expect(feed.views).toEqual([]))
  })

  it('不联网就能给出已知的平台，没认过的为 null', async () => {
    const store = memoryStore()
    await patchState(store, { platforms: { 'gl.example.com': 'gitlab' } })
    const fetch = vi.fn(hang)
    const feed = new GitFeed(home, store, fetch as unknown as Fetch)
    expect(await Promise.all(['github.com', 'gl.example.com', 'dead.example.com'].map(host => feed.knownPlatform(host)))).toEqual(['github', 'gitlab', null])
    expect(fetch).not.toHaveBeenCalled()
  })
})
