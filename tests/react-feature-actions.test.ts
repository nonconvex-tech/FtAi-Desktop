import { expect, it, vi } from 'vitest'
import { createFeatureActions } from '@/stores/react/feature-actions'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { FeatureRegistration } from '@/stores/react/features'
import { deferred } from './helpers/react-application'
function fixture() {
  let mounted = true,
    visible = true,
    account = 'a',
    current = true
  const history = deferred<boolean>(),
    focus = vi.fn()
  const registration = {
    serial: 1,
    owner: undefined,
    feature: { id: 'sample', name: () => '', description: () => '' },
  } as FeatureRegistration
  const app = {
    store: { getState: () => ({ phase: 'ready' }) },
    identity: { getState: () => ({ account: { user: { id: account } } }) },
    chatNavigation: {
      openSession: vi.fn(() => {
        mounted = false
        return true
      }),
    },
    chat: { ensureHistory: () => history.promise },
    isSessionVisible: () => visible,
    threads: { requestFocus: focus },
    workspace: { getSession: () => ({ archived: false }) },
  } as unknown as ReactApplication
  const shell = {
    features: {
      registry: {
        store: {
          getState: () => ({ registrations: current ? [registration] : [] }),
        },
      },
    },
  } as unknown as ReactShell
  return {
    actions: createFeatureActions(app, shell, registration, {}, () => mounted),
    app,
    history,
    focus,
    change(reason: string) {
      if (reason === 'account') account = 'other'
      if (reason === 'withdraw') current = false
      if (reason === 'selection') visible = false
    },
  }
}
it('打开来源会话使发起页卸载，历史就绪后仍正确返回成功并交接焦点；旧句柄不能再发起导航', async () => {
  const f = fixture(),
    operation = f.actions.openSession('source')
  f.history.resolve(true)
  expect(await operation).toBe(true)
  expect(f.focus).toHaveBeenCalledExactlyOnceWith('source')
  expect(await f.actions.openSession('other')).toBe(false)
  expect(f.app.chatNavigation.openSession).toHaveBeenCalledOnce()
})
it.each(['account', 'withdraw', 'selection'])(
  '定位等待期间 %s 改变，不抢回焦点或把旧结果报成成功',
  async (reason) => {
    const f = fixture(),
      operation = f.actions.openSession('source')
    f.change(reason)
    f.history.resolve(true)
    expect(await operation).toBe(false)
    expect(f.focus).not.toHaveBeenCalled()
  },
)
