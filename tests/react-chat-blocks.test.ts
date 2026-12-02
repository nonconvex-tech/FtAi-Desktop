// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ErrorCard } from '@/components/react/chat/Blocks'
import { Markdown } from '@/components/react/chat/Markdown'
import { failureError } from '@/lib/chat-error'
import { renderFixture } from './helpers/react-render'

// 核对消息块实际渲染的结构与文案。
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals(); document.body.replaceChildren() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }
const text = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
it('额度用尽且会话走 FtAi 托管路由时显示「查看额度」，打开账户页', async () => {
  const f = await fixture(), open = vi.spyOn(f.shell, 'openSettings'), quota = failureError({ code: 'QUOTA', message: 'Insufficient Balance', status: 402 })
  const seed = (providerName: string) => act(async () => f.app.workspace.store.setState(state => ({ sessions: new Map(state.sessions).set('s', { id: 's', selectedProviderName: providerName } as never) })))
  await seed('ftai')
  await f.render(h(ErrorCard, { error: quota, sessionId: 's' }))
  const button = [...f.el.querySelectorAll('button')].find(entry => text(entry) === f.app.foundation.messages.t('chat.error.card.openQuotaSettings'))!
  await act(async () => button.click())
  expect(open).toHaveBeenCalledWith('account')
  await seed('openai')
  await f.render(h(ErrorCard, { error: quota, sessionId: 's' }))
  expect(text(f.el)).not.toContain(f.app.foundation.messages.t('chat.error.card.openQuotaSettings'))
})

it('正文链接悬停时在上方浮出真实地址，移开即撤下', async () => {
  const f = await fixture()
  await f.render(h(Markdown, { source: '[docs](https://example.test/guide)' }))
  const link = f.el.querySelector('a[data-resource-href]')!
  await act(async () => link.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
  expect([...document.querySelectorAll('[role=tooltip]')].map(text)).toContain('https://example.test/guide')
  await act(async () => link.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })))
  expect(document.querySelector('[role=tooltip]')).toBeNull()
})
