// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer } from '@/components/react/chat/Composer'
import { ComposerToolbar } from '@/components/react/chat/ComposerToolbar'
import type { ReactApplication } from '@/stores/react/application'
import type { Session } from '@/types'
import { renderFixture, settleRender } from './helpers/react-render'
import { approval, deferred, hostSession } from './helpers/react-application'
import { registerSubscriptionProvider } from '@/lib/subscription-providers'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals() })

const PLAIN = { name: 'plain', displayName: 'Plain', models: [{ id: 'm', name: 'M', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] }] }
const SUB = { name: 'sub', displayName: 'Sub', subscription: true, models: [{ id: 's', name: 'S', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }] }
/** `session` 直接改在界面的会话上：这里只看工具条按会话与目录显示什么。 */
async function toolbar(session: Partial<Session> = {}) {
  const f = await renderFixture(); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  const patch = (value: Partial<Session>) => act(async () => f.app.workspace.store.setState((state) => ({ sessions: new Map(state.sessions).set('a', { ...state.sessions.get('a')!, ...value }) })))
  await act(async () => f.app.workspace.store.setState((state) => ({ models: { ...state.models, providers: [PLAIN, SUB] as never } })))
  await patch({ selectedProviderName: 'plain', selectedModel: 'm', reasoningEffort: 'medium', permissionMode: 'autoReview', ...session })
  const opened: string[] = [], onAddMenu = (open: boolean) => { opened.push(`add:${open}`) }, onMenu = (open: boolean) => { opened.push(`menu:${open}`) }
  const t = f.app.foundation.messages.t
  const button = (key: string, params?: Record<string, unknown>) => f.el.querySelector<HTMLElement>(`[aria-label="${t(`chat.composer.${key}`, params ?? {})}"]`)!
  const open = async (trigger: HTMLElement) => { await act(async () => { trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) }); await settleRender() }
  const rows = () => [...document.querySelectorAll<HTMLElement>('[role^=menuitem]')].map((row) => (row.hasAttribute('data-disabled') ? '(不可选)' : '') + (row.querySelector('.font-medium') ?? row).textContent)
  return { ...f, t, patch, opened, button, open, rows, show: () => f.render(h(ComposerToolbar, { sessionId: 'a', attach() {}, onAddMenu, onMenu })) }
}
const running = (app: ReactApplication) => act(async () => app.chat.store.setState((state) => ({ sessions: new Map(state.sessions).set('a', { ...state.sessions.get('a')!, running: true }) })))

it('选着订阅：强度只有服务商给的几档，不能选替我审批；跑着时换不了模型', async () => {
  cleanup.push(registerSubscriptionProvider({
    provider: 'sub', isReady: () => true, isAvailable: () => true, subscribe: () => () => {}, detailTitle: () => '订阅', pickerLabel: () => '我的订阅',
    SummaryRow: () => null, DetailView: () => null, Usage: () => h('p', { 'data-usage': '' }), ErrorRecovery: () => null,
  }))
  const f = await toolbar({ selectedProviderName: 'sub', selectedModel: 's' })
  await f.show()
  // 会话记着的「中等」订阅不提供，按模型的默认档显示
  expect(f.button('chooseModel').textContent).toBe(`Sub /S${f.t('chat.composer.effortHigh')}`)
  await f.open(f.button('selectPermissionModeCurrent', { mode: f.t('chat.composer.requestApproval') }))
  expect(f.rows()).toEqual([f.t('chat.composer.requestApproval'), `(不可选)${f.t('chat.composer.autoReview')}`, f.t('chat.composer.fullAccess')])
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }); await settleRender()
  await running(f.app)
  await f.open(f.button('chooseModel'))
  expect(document.querySelector('[role=slider]')?.getAttribute('aria-valuemax')).toBe('1')
  expect(document.querySelector('[data-usage]')).not.toBeNull()
  await act(async () => document.querySelector<HTMLElement>('[role=menu] [role=menuitem]')!.click())
  expect(f.rows()).toEqual(['(不可选)M', '(不可选)S'])
  expect(document.querySelector('[role=menu]')?.textContent).toContain('我的订阅')
})

it('远程设备上的对话：「+」只有附件，权限不能改，模型列那台设备的', async () => {
  const f = await toolbar({ device: 'box', selectedProviderName: undefined, selectedModel: undefined })
  await act(async () => {
    f.app.identity.setState({ account: { internal: false, user: { id: 'u' } } as never })
    f.app.workspace.store.setState({ deviceModels: new Map([['box', { models: { providers: [{ name: 'far', displayName: 'Far', models: [{ id: 'x', name: 'X', reasoningEfforts: [] }] }] }, selection: { providerName: 'far', model: 'x' } } as never]]) })
  })
  await f.show()
  expect(f.button('chooseModel').textContent).toContain('Far /X')
  expect(f.button('selectPermissionModeCurrent', { mode: f.t('chat.composer.autoReview') }).hasAttribute('disabled')).toBe(true)
  await f.open(f.button('addContent'))
  expect(f.rows()).toEqual([f.t('chat.composer.attachFile')])
  expect(document.querySelector('[role=menu] [role=switch]')).toBeNull()
})

it('强度没改成时，滑杆回到实际生效的一档', async () => {
  const f = await toolbar(), answer = deferred<boolean>()
  vi.spyOn(f.app.workspace, 'selectEffort').mockReturnValue(answer.promise)
  await f.show(); await f.open(f.button('chooseModel'))
  const slider = document.querySelector<HTMLElement>('[role=slider]')!
  await act(async () => { slider.focus(); slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
  answer.resolve(false); await settleRender()
  expect(f.app.workspace.selectEffort).toHaveBeenCalledWith('a', 'high')
  expect(slider.getAttribute('aria-valuetext')).toBe(f.t('chat.composer.effortMedium'))
  expect(f.app.foundation.notices.store.getState().notice).not.toBeNull()
})

it('菜单开着时工具条被审批卡换掉，会报一次收起；换回来时菜单不自己弹出', async () => {
  const f = await toolbar()
  await f.show(); await f.open(f.button('addContent'))
  expect(f.opened).toEqual(['add:true'])
  await f.render(null)
  expect(f.opened).toEqual(['add:true', 'add:false'])
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! })); await settleRender()
  await f.open(f.button('addContent'))
  await act(async () => f.events.interaction.emit(approval('approval', 'a')))
  await act(async () => f.app.interactions.dismissSession('a')); await settleRender()
  expect(f.el.querySelector('[data-composer-editor]')).not.toBeNull()
  expect(document.querySelector('[role=menu]')).toBeNull()
})
