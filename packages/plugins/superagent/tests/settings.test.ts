import { describe, expect, it } from 'vitest'
import { originUrl, parseRemote } from '../src/repos.ts'
import { DEFAULT_SETTINGS, isFeedOn, isRunning, validateSettings, withAdded } from '../src/settings.ts'
import { feedTimes } from '../src/feed-on.ts'
import { state } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

describe('设置校验', () => {
  it('去重仓库与来源选项，丢掉旧版本的准备命令与规则', () => {
    const settings = validateSettings({
      ...DEFAULT_SETTINGS,
      rules: [{ name: '文案', instruction: '改文案', enabled: false }],
      feedOptions: { chat: { groups: ['g1', 'g1'] } },
      repos: [{ path: '/a', prepare: 'pnpm i' }, { path: '/a' }],
    })
    expect(settings).not.toHaveProperty('rules')
    expect(settings.feedOptions).toEqual({ chat: { groups: ['g1'] } })
    expect(settings.repos).toEqual([{ path: '/a' }])
  })
  it('超出范围的值报出错的字段', () => {
    expect(() => validateSettings({ ...DEFAULT_SETTINGS, mode: 'off' })).toThrow(expect.objectContaining({ code: 'superagent/invalid-settings', details: { field: 'mode' } }))
    // 新接入的接在后面、关着，已有的位置与开关不变；记满了不再加，免得整份设置过不了校验
    expect(Object.entries(withAdded({ z: true, a: false }, ['b', 'a']))).toEqual([['z', true], ['a', false], ['b', false]])
    const full = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`f${index}`, false]))
    expect(withAdded(full, ['b'])).toEqual(full)
    expect(validateSettings({ ...DEFAULT_SETTINGS, feeds: { chat: true, 'my-mail': false } }).feeds).toEqual({ chat: true, 'my-mail': false })
    for (const feeds of [undefined, { Bad: true }, { chat: 'yes' }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}`, true]))]) {
      expect(() => validateSettings({ ...DEFAULT_SETTINGS, feeds })).toThrow(expect.objectContaining({ details: { field: 'feeds' } }))
    }
  })
})

describe('来源默认与迁移', () => {
  it('没设过的来源一律关着，一个都没开时不干活', () => {
    expect(['git', 'chat', 'inbox', 'inbox-mail'].map(id => isFeedOn(DEFAULT_SETTINGS, id))).toEqual([false, false, false, false])
    const known = { chat: {} }
    expect(isRunning({ settings: DEFAULT_SETTINGS, knownFeeds: known })).toBe(false)
    expect(isRunning({ settings: { feeds: { chat: false, git: true } }, knownFeeds: known })).toBe(true)
    expect(isRunning({ settings: { feeds: { 'inbox-mail': true } }, knownFeeds: known })).toBe(true)
    expect(isRunning({ settings: { feeds: { chat: true } }, knownFeeds: known })).toBe(true)
    // 残留的旧 id 与设置页不列的收件箱根目录不算：界面上全关了就不干活
    expect(isRunning({ settings: { feeds: { gitlab: true, inbox: true } }, knownFeeds: known })).toBe(false)
  })
  it('原来总开关开着的，Git 与注册过的非收件箱来源没设过时补成开着；关着的全写成关着、开关项留着，已迁移的不动', () => {
    const store = memoryStore()
    const value = store.global.get()
    const stored = (settings: Record<string, unknown>) => {
      void store.global.set({ ...value, knownFeeds: { chat: { name: 'Chat', provider: null }, 'inbox-mail': { name: 'Mail', provider: null } }, settings: { ...DEFAULT_SETTINGS, ...settings } as never })
      return state(store).settings
    }
    const migrated = stored({ active: true, feeds: { chat: false } })
    expect(migrated.feeds).toEqual({ chat: false, git: true })
    expect(migrated).not.toHaveProperty('active')
    expect(stored({ active: false, feeds: {} }).feeds).toEqual({})
    // 原来关着却手动开过来源的，升级后不能被自动启动
    const off = stored({ active: false, feeds: { chat: true, git: true, 'inbox-mail': true } })
    expect(off.feeds).toEqual({ chat: false, git: false, 'inbox-mail': false })
    expect(off).not.toHaveProperty('active')
    expect(stored({ feeds: { chat: true } }).feeds).toEqual({ chat: true })
  })
})

describe('开关来源时的记录', () => {
  it('打开时间在从关到开时记下，一直开着的照旧、没记过的不补，关掉时去掉', () => {
    const before = { settings: { feeds: { git: true, chat: true, mail: true } }, feedsOnAt: { git: 1, mail: 2 } }
    expect(feedTimes(before, { feeds: { git: true, chat: true, mail: false, news: true } }, 9)).toEqual({ git: 1, news: 9 })
  })
})

describe('远程地址', () => {
  it('认出 scp、ssh 与 https 写法，带子组的项目路径', () => {
    expect(parseRemote('git@gitlab.example.com:ftai/desktop.git')).toEqual({ host: 'gitlab.example.com', project: 'ftai/desktop' })
    expect(parseRemote('ssh://git@gitlab.com:2222/a/b/c.git')).toEqual({ host: 'gitlab.com', project: 'a/b/c' })
    expect(parseRemote('https://GitLab.com/a/b/')).toEqual({ host: 'gitlab.com', project: 'a/b' })
    expect(parseRemote('/local/path')).toBeNull()
    expect(parseRemote('https://gitlab.com/solo')).toBeNull()
  })
  it('git 配置里先取 origin', () => {
    expect(originUrl('[remote "up"]\n\turl = git@a:x/y.git\n[remote "origin"]\n\turl = git@b:x/y.git\n')).toBe('git@b:x/y.git')
    expect(originUrl('[remote "up"]\n\turl = git@a:x/y.git\n')).toBe('git@a:x/y.git')
    expect(originUrl('[core]\n\tbare = false\n')).toBeNull()
  })
})
