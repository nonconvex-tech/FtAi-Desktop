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
it('上层面板或审批期间隐藏提示，恢复后仍在；双语切换不重读或重复登记', async () => {
  const f = await fixture()
  f.app.workspace.updateMessages('a', () => [{ id: 'u', sessionId: 'a', role: 'user', content: 'proof', status: 'done', createdAt: 1 }])
  await f.render(h(SendStatus, { sessionId: 'a', hidden: true })); expect(f.el.querySelector('[data-send-status]')).toBeNull()
  await f.render(h(SendStatus, { sessionId: 'a' })); expect(f.el.querySelector('[data-mcp-startup-warning]')).not.toBeNull()
  await act(async () => f.app.foundation.preferences.setLocale('en-US')); expect(f.el.textContent).toContain(f.app.foundation.messages.t('chat.mcpStartupFailure.view'))
  await act(async () => f.events.interaction.emit(approval('approval', 'a'))); expect(f.el.querySelector('[data-send-status]')).toBeNull()
  expect(f.app.composer.startupFailures()).toHaveLength(4)
})
