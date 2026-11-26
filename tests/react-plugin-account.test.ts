// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppAccount, AppPermissionPreference } from '@ftai/plugin-sdk-internal/app'
import type { AccountSnapshot } from '@/services/auth.service'
import { useAccount, usePermissionPreference } from '@/internal-api'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { createApplication } from '@/stores/react/application'
import { applicationFixture } from './helpers/react-application'
const auth = vi.hoisted(() => ({ updateSignature: vi.fn(async (_signature: string) => {}) }))
vi.mock('@/services', () => ({ authService: auth, persistenceService: { get: vi.fn(), set: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  auth.updateSignature.mockReset().mockResolvedValue(undefined)
  const f = applicationFixture(),
    app = createApplication(f.services)
  await app.ready
  const element = document.createElement('div'),
    root = createRoot(element)
  let account!: AppAccount, preference!: AppPermissionPreference
  function Consumer() {
    account = useAccount()
    preference = usePermissionPreference()
    return null
  }
  const render = (active: boolean) =>
    act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(ApplicationProvider, { application: app }, active ? createElement(Consumer) : null),
        ),
      ),
    )
  await render(true)
  cleanups.push(async () => {
    await act(async () => root.unmount())
    app.dispose()
  })
  const setAccount = (company = 'c') =>
    act(async () =>
      f.events.account.emit({
        user: {
          id: 'u',
          name: 'Name',
          email: 'x',
          activeCompanyId: company,
          signature: 's',
          avatar: 'avatar',
          unknownSecret: 'private',
        },
        internal: true,
        signIn: null,
        modelsFailure: null,
      } as AccountSnapshot),
    )
  return { ...f, app, render, account: () => account, preference: () => preference, setAccount }
}
it('账号只给必要标量，保存签名沿用服务；换公司和卸载后的旧操作拒绝调用', async () => {
  const f = await fixture()
  await f.setAccount()
  const first = f.account()
  expect(Object.keys(first.user!).sort()).toEqual([
    'activeCompanyId',
    'avatar',
    'email',
    'id',
    'name',
    'signature',
  ])
  await first.updateSignature('proof')
  expect(auth.updateSignature).toHaveBeenCalledExactlyOnceWith('proof')
  await f.setAccount('other')
  await expect(first.updateSignature('stale')).rejects.toThrow()
  expect(auth.updateSignature).toHaveBeenCalledTimes(1)
  const next = f.account()
  await f.render(false)
  await expect(next.updateSignature('late')).rejects.toThrow()
  expect(auth.updateSignature).toHaveBeenCalledTimes(1)
})
it('签名错误只交服务端说明；默认权限只落原键且不改已有会话', async () => {
  const f = await fixture()
  await f.setAccount()
  auth.updateSignature.mockRejectedValueOnce(
    Object.assign(new Error('private technical detail'), { serverMessage: 'server reason' }),
  )
  await expect(f.account().updateSignature('no')).rejects.toThrow('server reason')
  auth.updateSignature.mockRejectedValueOnce(new Error('private technical detail'))
  await expect(f.account().updateSignature('no')).rejects.toThrow(/^$/)
  expect(f.preference().ready).toBe(true)
  await act(async () => f.preference().remember('request'))
  expect(f.preference().mode).toBe('request')
  expect(f.services.foundation.persistence.set).toHaveBeenCalledWith('session:permission-mode', 'request')
  expect(f.services.session.setPermissionMode).not.toHaveBeenCalled()
  const old = f.preference()
  await f.render(false)
  await expect(old.remember('full')).rejects.toThrow()
  expect(f.app.workspace.store.getState().defaultPermission).toBe('request')
})
