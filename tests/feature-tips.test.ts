// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFeatureTips, pendingFeatureTips, type FeatureTipsPort } from '@/stores/react/feature-tips'
import { openDialogs } from '@/lib/open-dialogs'
import { FeatureTipLayer } from '@/components/react/feature-tips/FeatureTipLayer'
import { Dialog, DialogContent, DialogTitle } from '@/components/react/ui/Dialog'
import { renderFixture, settleRender } from './helpers/react-render'

const tips = [{ id: 'a', since: '0.14.10' }, { id: 'b', since: '0.14.10' }, { id: 'c', since: '0.14.9' }]

describe('pendingFeatureTips', () => {
  it('只给升级上来的用户：开始使用的版本早于引导的版本、引导的版本不晚于当前版本，且没看过', () => {
    const ids = (firstVersion: unknown, current = '0.14.10', seen: string[] = []) => pendingFeatureTips(tips, firstVersion, current, new Set(seen)).map(tip => tip.id)
    // 记录开始前就用着的机器记为 0，所有已发布的引导都出
    expect(ids('0')).toEqual(['a', 'b', 'c'])
    expect(ids('0.14.9')).toEqual(['a', 'b'])
    // 全新安装：开始版本就是当前版本，什么都不出
    expect(ids('0.14.10')).toEqual([])
    // 没记下开始版本（偏好写不了）按全新安装处理
    expect(ids(null)).toEqual([])
    expect(ids('')).toEqual([])
    // 还没发布到这个版本的引导不出
    expect(ids('0', '0.14.9')).toEqual(['c'])
    expect(ids('0', '0.14.10', ['a'])).toEqual(['b', 'c'])
  })
})

function harness(options: { firstVersion?: unknown; seen?: unknown } = {}) {
  const saved = new Map<string, unknown>([['app:first-version', options.firstVersion ?? '0'], ['feature-tips:seen', options.seen ?? []]])
  const listeners = new Set<() => void>()
  let idle = false
  const port: FeatureTipsPort = {
    persistence: {
      async get<T>(key: string, fallback: T) { return (saved.has(key) ? saved.get(key) : fallback) as T },
      async set<T>(key: string, value: T) { saved.set(key, value) },
    },
    version: '0.14.10',
    idle: () => idle,
    subscribeIdle(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    warn: vi.fn(),
  }
  const runtime = createFeatureTips(tips, port, { startDelay: 3_000, gap: 5_000, perLaunch: 2 })
  return {
    runtime, saved, port,
    current: () => runtime.store.getState().current,
    setIdle(next: boolean) { idle = next; for (const listener of listeners) listener() },
  }
}

describe('createFeatureTips', () => {
  afterEach(() => { vi.useRealTimers() })

  it('第一次空闲后等启动延时才出第一条；不空闲时收起、不算看过，再空闲时直接出', async () => {
    vi.useFakeTimers()
    const t = harness()
    await t.runtime.start()
    expect(t.current()).toBeNull()
    // 停在登录页的时间不算进启动延时
    vi.advanceTimersByTime(60_000)
    expect(t.current()).toBeNull()
    t.setIdle(true)
    vi.advanceTimersByTime(2_999)
    expect(t.current()).toBeNull()
    vi.advanceTimersByTime(1)
    expect(t.current()).toBe('a')
    // 对话框打开或窗口失焦：收起，不记为看过
    t.setIdle(false)
    expect(t.current()).toBeNull()
    expect(t.saved.get('feature-tips:seen')).toEqual([])
    t.setIdle(true)
    expect(t.current()).toBe('a')
  })

  it('关掉一条记为看过并落盘，隔一段时间出下一条；每次启动最多出两条', async () => {
    vi.useFakeTimers()
    const t = harness()
    await t.runtime.start()
    t.setIdle(true)
    vi.advanceTimersByTime(3_000)
    // 只认当前这条，迟到的重复关闭不影响下一条
    t.runtime.dismiss('b')
    expect(t.current()).toBe('a')
    t.runtime.dismiss('a')
    expect(t.current()).toBeNull()
    expect(t.saved.get('feature-tips:seen')).toEqual(['a'])
    vi.advanceTimersByTime(4_999)
    expect(t.current()).toBeNull()
    vi.advanceTimersByTime(1)
    expect(t.current()).toBe('b')
    t.runtime.dismiss('b')
    vi.advanceTimersByTime(60_000)
    // 第三条留到下次启动
    expect(t.current()).toBeNull()
    expect(t.saved.get('feature-tips:seen')).toEqual(['a', 'b'])

    const next = harness({ seen: t.saved.get('feature-tips:seen') })
    await next.runtime.start()
    next.setIdle(true)
    vi.advanceTimersByTime(3_000)
    expect(next.current()).toBe('c')
  })

  it('全新安装不出；读不到偏好时这次不出', async () => {
    vi.useFakeTimers()
    const fresh = harness({ firstVersion: '0.14.10' })
    await fresh.runtime.start()
    fresh.setIdle(true)
    vi.advanceTimersByTime(10_000)
    expect(fresh.current()).toBeNull()

    const broken = harness()
    broken.port.persistence.get = () => Promise.reject(new Error('read failed'))
    await broken.runtime.start()
    broken.setIdle(true)
    vi.advanceTimersByTime(10_000)
    expect(broken.current()).toBeNull()
    expect(broken.port.warn).toHaveBeenCalled()
  })
})

describe('FeatureTipLayer', () => {
  it('画在锚点旁、给锚点加光圈；去看看关掉这条并打开插件市场；对话框打开时登记', async () => {
    const f = await renderFixture()
    const anchor = document.createElement('button')
    anchor.setAttribute('data-feature-tip', 'rail:plugins')
    // jsdom 不做布局，补一个布局盒让锚点算作在屏幕上
    anchor.getClientRects = () => [{}] as unknown as DOMRectList
    document.body.append(anchor)
    const runtime = createFeatureTips([{ id: 'plugin-market', since: '0.14.10' }], {
      persistence: { get: async <T,>(key: string, fallback: T) => (key === 'app:first-version' ? '0' : fallback) as T, set: async () => {} },
      version: '0.14.10', idle: () => true, subscribeIdle: () => () => {}, warn: vi.fn(),
    }, { startDelay: 0, gap: 0, perLaunch: 2 })
    const open = vi.spyOn(f.shell, 'openCapabilities').mockImplementation(() => {})
    await runtime.start()
    await f.render(h(FeatureTipLayer, { tips: runtime, shell: f.shell }))
    await settleRender()

    const card = document.querySelector('.feature-tip-card')!
    expect(card.textContent).toContain('新增插件市场')
    expect(anchor.hasAttribute('data-feature-tip-active')).toBe(true)
    // 不抢焦点
    expect(card.contains(document.activeElement)).toBe(false)

    const action = [...card.querySelectorAll('button')].find(button => button.textContent === '去看看')!
    await act(async () => action.click())
    expect(open).toHaveBeenCalledWith({ tab: 'plugins' })
    expect(runtime.store.getState().current).toBeNull()
    expect(document.querySelector('.feature-tip-card')).toBeNull()
    expect(anchor.hasAttribute('data-feature-tip-active')).toBe(false)

    expect(openDialogs.count()).toBe(0)
    await f.render(h(Dialog, { open: true }, h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'dialog'))))
    expect(openDialogs.count()).toBe(1)
    await f.render(h(Dialog, { open: false }, h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'dialog'))))
    await settleRender()
    expect(openDialogs.count()).toBe(0)

    anchor.remove()
    runtime.dispose()
    await f.dispose()
  })
})
