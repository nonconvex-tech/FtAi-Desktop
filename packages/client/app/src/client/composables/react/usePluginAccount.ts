import { useEffect, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import type { AppAccount, AppPermissionPreference } from '@ftai/plugin-sdk-internal/app'
import { authService } from '@/services'
import type { AccountSnapshot } from '@/services/auth.service'
import { useApplication } from './useApplication'

/** 账号身份键：用户、当前公司与内部标记任一变化都视为换了主体。 */
const accountKey = (account: AccountSnapshot | null | undefined) =>
  account?.user ? JSON.stringify([account.user.id, account.user.activeCompanyId ?? null, account.internal]) : null

export function usePluginAccount(): AppAccount {
  const app = useApplication(),
    account = useStore(app.identity, (state) => state.account),
    live = useRef(false)
  const key = accountKey(account)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [app])
  return useMemo(
    () => ({
      user: account?.user
        ? {
            id: account.user.id,
            name: account.user.name,
            email: account.user.email,
            activeCompanyId: account.user.activeCompanyId ?? null,
            ...(account.user.avatar === undefined ? {} : { avatar: account.user.avatar }),
            ...(account.user.signature === undefined ? {} : { signature: account.user.signature }),
          }
        : null,
      internal: account?.internal ?? false,
      async updateSignature(signature: string) {
        const current = app.identity.getState().account
        // 重新读取主体，旧页面保存下来的操作不能修改新账号；已发出的服务请求不伪造取消。
        if (
          !live.current ||
          !key ||
          key !== accountKey(current) ||
          app.store.getState().phase !== 'ready'
        )
          throw new Error('')
        try {
          await authService.updateSignature(signature)
        } catch (error) {
          // 只交出服务端解释，不引用具体宿主实现或把内部错误码直接展示给用户。
          throw new Error(
            error instanceof Error && 'serverMessage' in error && typeof error.serverMessage === 'string'
              ? error.serverMessage
              : '',
          )
        }
      },
      signIn() {
        if (!live.current || app.identity.getState().account?.user) return
        void app.personalSettings?.startLogin()
      },
    }),
    [app, account, key],
  )
}

export function usePluginPermission(): AppPermissionPreference {
  const app = useApplication(),
    mode = useStore(app.workspace.store, (state) => state.defaultPermission),
    ready = useStore(app.workspace.store, (state) => state.ready),
    live = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [app])
  return useMemo(
    () => ({
      mode,
      ready,
      async remember(value) {
        if (!live.current || app.store.getState().phase !== 'ready')
          throw new Error('permission_preference_detached')
        await app.workspace.rememberPermission(value)
      },
    }),
    [app, mode, ready],
  )
}
