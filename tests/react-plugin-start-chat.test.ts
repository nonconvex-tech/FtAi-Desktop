// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { usePluginStartChat } from '@/composables/react/usePluginChat'
import { ShellProvider } from '@/composables/react/useShell'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createFeatureRegistry } from '@/stores/react/features'
import { createShell } from '@/stores/react/shell'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren() })

async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = applicationFixture(), application = createApplication(f.services)
  await application.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  application.workspace.selectSession('a')
  const shell = createShell(application, createFeatureHost(createFeatureRegistry(), application), async () => {})
  let start!: (content: string, options?: { readonly autoSend?: boolean }) => boolean
  const Probe = () => { start = usePluginStartChat(); return null }
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  await act(async () => root.render(h(ApplicationProvider, { application }, h(ShellProvider, { shell }, h(Probe)))))
  cleanups.push(async () => { await act(async () => root.unmount()); application.dispose() })
  return { application, start: () => start }
}

it('默认只填入输入框并聚焦，不自动发送以避免静默产生费用', async () => {
  const { application, start } = await fixture()
  const submit = vi.spyOn(application.composer, 'requestSubmit')
  await act(async () => { expect(start()('帮我做一个站点')).toBe(true) })
  const id = application.workspace.store.getState().currentSessionId!
  expect(id).not.toBe('a')
  expect(submit).not.toHaveBeenCalled()
  expect(application.workspace.drafts.get(id).draft).toBe('帮我做一个站点')
  expect(application.threads.store.getState().focusRequest?.sessionId).toBe(id)
})

it('显式 autoSend 为真时直接发送；发不出去时内容留在输入框，这次点击不落空', async () => {
  const { application, start } = await fixture()
  const submit = vi.spyOn(application.composer, 'requestSubmit').mockResolvedValue(false)
  await act(async () => { expect(start()('今天有谁找我', { autoSend: true })).toBe(true) })
  const id = application.workspace.store.getState().currentSessionId!
  expect(submit).toHaveBeenCalledWith(id, { content: '今天有谁找我' })
  expect(application.workspace.drafts.get(id).draft).toBe('今天有谁找我')
})

it('空内容不新开对话', async () => {
  const { application, start } = await fixture()
  expect(start()('   ')).toBe(false)
  expect(application.workspace.store.getState().currentSessionId).toBe('a')
})
