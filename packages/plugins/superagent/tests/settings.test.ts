import { describe, expect, it } from 'vitest'
import { originUrl, parseRemote } from '../src/repos.ts'
import { DEFAULT_SETTINGS, isFeedOn, validateSettings } from '../src/settings.ts'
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
    expect(validateSettings({ ...DEFAULT_SETTINGS, feeds: { chat: true, 'my-mail': false } }).feeds).toEqual({ chat: true, 'my-mail': false })
    for (const feeds of [undefined, { Bad: true }, { chat: 'yes' }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}`, true]))]) {
      expect(() => validateSettings({ ...DEFAULT_SETTINGS, feeds })).toThrow(expect.objectContaining({ details: { field: 'feeds' } }))
    }
  })
})

describe('总开关与来源默认', () => {
  it('旧数据没有总开关时，打开过来源的算开着；没设过的 Git 与注册来源算开着，收件箱算关着', () => {
    const store = memoryStore()
    const value = store.global.get()
    const legacy = (feeds: Record<string, boolean>) => { const { active: _, ...settings } = { ...DEFAULT_SETTINGS, feeds }; void store.global.set({ ...value, settings: settings as never }) }
    legacy({ wecom: true })
    expect(state(store).settings.active).toBe(true)
    legacy({ wecom: false })
    expect(state(store).settings.active).toBe(false)
    expect(['git', 'wecom', 'inbox', 'inbox-mail'].map(id => isFeedOn(DEFAULT_SETTINGS, id))).toEqual([true, true, false, false])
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
