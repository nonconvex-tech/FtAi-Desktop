// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it } from 'vitest'
import { Composer } from '@/components/react/chat/Composer'
import { renderFixture, settleRender } from './helpers/react-render'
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
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! }))
  const status = f.el.querySelector<HTMLElement>('[data-send-status]')!, warning = () => status.querySelector('[data-mcp-startup-warning]')
  expect(warning()).not.toBeNull(); expect(status.hidden).toBe(false)
  await act(async () => f.app.foundation.preferences.setLocale('en-US')); expect(warning()!.textContent).toContain(f.app.foundation.messages.t('chat.mcpStartupFailure.view'))
  // 「查看」打开 MCP 面板，状态区让位
  await act(async () => warning()!.querySelector('button')!.click()); await settleRender(); expect(status.hidden).toBe(true)
  await act(async () => f.events.interaction.emit(approval('approval', 'a'))); expect(status.hidden).toBe(true)
  await act(async () => f.app.interactions.dismissSession('a')); await act(async () => { document.querySelector('.react-mcp-status-panel')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }); await settleRender()
  expect(status.hidden).toBe(false); expect(warning()).not.toBeNull()
  expect(f.app.composer.startupFailures()).toHaveLength(4)
})
