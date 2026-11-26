// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SubAgentService } from '@/services/sub-agent.service'
import { TabContent } from '@/components/react/panels/TabContent'
import { renderFixture } from './helpers/react-render'
import { applicationFixture, hostSession } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); vi.unstubAllGlobals(); document.body.replaceChildren() })

it('子 Agent标签有状态标题栏与刷新；首次加载、加载失败、空会话各有居中状态', async () => {
  const base = applicationFixture()
  let handlers: Parameters<SubAgentService['watchSession']>[2] | undefined
  vi.mocked(base.services.subAgent.watchSession).mockImplementation((_id, _cwd, next) => { handlers = next; return () => {} })
  const f = await renderFixture(base)
  cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { cwd: '/repo' })], sideChats: [] })
  f.app.workspace.selectSession('a')
  const t = f.app.foundation.messages.t
  await f.render(h(TabContent, { tab: { id: 'sub', kind: 'subAgent', sessionId: 'child', parentId: 'a', label: '', cwd: '/repo' }, visible: true }))
  const header = f.el.querySelector('[data-sub-agent-panel] header')!
  // 没有标签名时回退通用文案，状态写在名字后面
  expect(header.textContent).toContain(t('sidePanel.tabs.subAgent'))
  expect(header.textContent).toContain('· ' + t('sidePanel.subAgent.status.running'))
  expect(header.querySelector(`button[aria-label="${t('sidePanel.subAgent.refresh')}"]`)?.hasAttribute('disabled')).toBe(true)
  expect(f.el.textContent).toContain(t('sidePanel.subAgent.loading'))
  await act(async () => handlers!.failed())
  expect(f.el.querySelector('[role=alert]')?.textContent).toContain(t('sidePanel.subAgent.loadFailed'))
  await act(async () => handlers!.messages([]))
  expect(f.el.textContent).toContain(t('sidePanel.subAgent.emptyTitle'))
  expect(f.el.textContent).toContain(t('sidePanel.subAgent.emptyDescription'))
})
