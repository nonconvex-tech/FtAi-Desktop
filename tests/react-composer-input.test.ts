// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer } from '@/components/react/chat/Composer'
import { renderFixture, settleRender } from './helpers/react-render'
import { approval, hostSession } from './helpers/react-application'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals() })

it('组字途中弹出审批卡，处理完后回车照常发送', async () => {
  const f = await renderFixture(); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { permissionMode: 'request' })], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  f.app.composer.setText('a', '写到一半')
  const submit = vi.spyOn(f.app.composer, 'requestSubmit').mockReturnValue(false)
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! })); await settleRender()
  const editor = () => f.el.querySelector<HTMLElement>('[data-composer-editor]')
  await act(async () => { editor()!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
  await act(async () => f.events.interaction.emit(approval('approval', 'a')))
  expect(editor()).toBeNull()
  await act(async () => f.app.interactions.dismissSession('a'))
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  expect(submit).toHaveBeenCalledWith('a')
})
