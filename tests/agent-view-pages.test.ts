// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentViewOverlay } from '@/components/react/chat/AgentView'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { HostedChatActions } from '@/components/react/layout/workspace-view'
import { hostSession } from './helpers/react-application'
import { renderFixture } from './helpers/react-render'
import { viewFeature } from './helpers/view-feature'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals() })

/** 停在托管会话 b 的功能页上，b 有一张画出了画面的画中画卡片。 */
async function fixture() {
  const f = await renderFixture()
  cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  f.registry.register(viewFeature('hosted', { session: () => 'b' }))
  f.shell.openView('hosted')
  const card: AgentViewCard = {
    id: 'tab', label: 'example.com', aspect: 1.6, activeAt: 1, done: false, cursor: null, focus() {},
    mount(container, onPicture) { const video = document.createElement('video'); container.append(video); onPicture(video); return () => video.remove() },
  }
  await act(async () => { f.app.agentView.addSource({ watch(id, listener) { listener(id === 'b' ? [card] : []); return () => {} } }) })
  return f
}

it('托管会话的页面上照常显示画中画，对话没露着时撤掉', async () => {
  const f = await fixture(), area = document.createElement('div')
  area.getBoundingClientRect = () => new DOMRect(0, 0, 900, 700)
  const ref = { current: area }, overlay = (hidden: boolean) => h(AgentViewOverlay, { view: f.app.agentView, area: ref, sessionId: 'b', hidden })
  await f.render(overlay(false))
  expect(f.el.querySelector('.agent-view-layer')).not.toBeNull()
  await f.render(overlay(true))
  expect(f.el.querySelector('.agent-view-layer')).toBeNull()
})

it('托管会话的画中画隐藏后，页面顶栏给出重新显示的入口', async () => {
  const f = await fixture(), show = vi.spyOn(f.app.agentView, 'showSession').mockResolvedValue(undefined as never)
  await f.render(h(HostedChatActions))
  expect(f.el.querySelector('button')).toBeNull()
  await act(async () => { f.app.agentView.store.setState({ indicators: new Set(['b']) }) })
  await act(async () => { f.el.querySelector('button')!.click() })
  expect(show).toHaveBeenCalledWith('b')
})
