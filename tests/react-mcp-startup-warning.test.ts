// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it } from 'vitest'
import { SendStatus } from '@/components/react/chat/SendControls'
import { renderFixture } from './helpers/react-render'
import { hostSession, approval } from './helpers/react-application'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture() {
  const f = await renderFixture(); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { permissionMode: 'request' })], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  f.app.composer.ensureConnected()
  f.services.composer.mcp.list.mockResolvedValue(['one', 'two', 'three', 'four'].map(name => ({ name, config: { command: name }, state: 'failed', tools: [], authStatus: 'unsupported' })))
  await f.app.composer.refresh()
  return f
}
it('还没发出第一条消息的新对话不显示；已有会话合并最多三个名字和总数，查看打开 MCP，忽略落原偏好键', async () => {
  const f = await fixture(); let viewed = 0
  await act(async () => { f.app.workspace.newChat() })
  const fresh = f.app.workspace.store.getState().currentSessionId!
  expect(f.app.workspace.getSession(fresh)?.pending).toBe(true)
  await f.render(h(SendStatus, { sessionId: fresh })); expect(f.el.querySelector('[data-mcp-startup-warning]')).toBeNull()
  // 只按 pending 判断新对话，宿主上的会话即使还没载入消息也提示。
  await f.render(h(SendStatus, { sessionId: 'a', onViewMcp: () => { viewed++ } }))
  const warning = f.el.querySelector('[data-mcp-startup-warning]')!
  expect(warning.textContent).toContain('one'); expect(warning.textContent).toContain('three'); expect(warning.textContent).not.toContain('four'); expect(warning.textContent).toContain('4')
  await act(async () => [...warning.querySelectorAll('button')].find(button => button.textContent === '查看')!.click()); expect(viewed).toBe(1)
  await act(async () => warning.querySelector<HTMLButtonElement>('[aria-label="忽略"]')!.click())
  expect(f.el.querySelector('[data-mcp-startup-warning]')).toBeNull()
  expect(f.services.foundation.persistence.set).toHaveBeenCalledWith('mcp:ignored-startup-failures', ['one', 'two', 'three', 'four'])
})
it('上层面板或审批期间隐藏提示，恢复后仍在；双语切换不重读或重复登记', async () => {
  const f = await fixture()
  f.app.workspace.updateMessages('a', () => [{ id: 'u', sessionId: 'a', role: 'user', content: 'proof', status: 'done', createdAt: 1 }])
  await f.render(h(SendStatus, { sessionId: 'a', hidden: true })); expect(f.el.querySelector('[data-send-status]')).toBeNull()
  await f.render(h(SendStatus, { sessionId: 'a' })); expect(f.el.querySelector('[data-mcp-startup-warning]')).not.toBeNull()
  await act(async () => f.app.foundation.preferences.setLocale('en-US')); expect(f.el.textContent).toContain(f.app.foundation.messages.t('chat.mcpStartupFailure.view'))
  await act(async () => f.events.interaction.emit(approval('approval', 'a'))); expect(f.el.querySelector('[data-send-status]')).toBeNull()
  expect(f.app.composer.startupFailures()).toHaveLength(4)
})
