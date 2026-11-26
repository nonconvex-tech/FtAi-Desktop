// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { NoticeToast } from '@/components/react/NoticeToast'
import { renderFixture } from './helpers/react-render'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); vi.unstubAllGlobals(); document.body.replaceChildren() })

it('单条提示带 page 时在顶栏下方按内容撑宽，不带时仍在主界面顶部', async () => {
  const f = await renderFixture()
  cleanup.push(f.dispose)
  await f.render(h(NoticeToast, { application: f.app }))
  const notices = f.app.foundation.notices
  await act(async () => notices.showNotice('error', 'page', { page: true }))
  const toast = () => document.querySelector<HTMLElement>('[role=status].react-foundation-notice')!
  expect(toast().className).toContain('top-12')
  expect(toast().className).toContain('w-max')
  await act(async () => notices.showNotice('error', 'shell'))
  expect(toast().textContent).toBe('shell')
  expect(toast().className).toContain('top-4')
  expect(toast().className).not.toContain('top-12')
})

it('带操作的提示门户到 body 后自己退出拖窗才能点；纯提示不接收指针，下面照样能拖', async () => {
  const f = await renderFixture()
  cleanup.push(f.dispose)
  await f.render(h(NoticeToast, { application: f.app }))
  const notices = f.app.foundation.notices, toast = () => document.querySelector<HTMLElement>('[role=status].react-foundation-notice')!
  await act(async () => notices.showNotice('error', 'plain'))
  expect(toast().classList).not.toContain('window-no-drag')
  await act(async () => notices.showNotice('error', 'action', { actions: [{ label: 'retry', run: () => {} }] }))
  expect(toast().classList).toContain('window-no-drag')
})
