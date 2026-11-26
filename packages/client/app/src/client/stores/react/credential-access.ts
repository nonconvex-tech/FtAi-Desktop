import { createStore } from 'zustand/vanilla'
import type { CredentialAccessEntry, CredentialAccessService, CredentialAccessSnapshot } from '@/services/credential-access.service'
import type { NoticeController } from './notices'
import { logger } from '@/lib/logger'

/** 一条允许或请求的键（插件名里可能有 `/`，两者都没有 NUL）：提示的去重与按条的忙碌状态都按它。 */
export const credentialAccessKey = (entry: CredentialAccessEntry) => `${entry.plugin}\0${entry.reference}`

/**
 * 插件的凭据访问在界面的投影：跟随宿主的允许与请求。请求第一次出现时提示一次（同一个插件与引用名在这个窗口里只提示一次，宿主
 * 也只在这次运行里记它），提示上能直接允许；没顾上点的留在「功能与插件」页，在那里允许或撤销。
 */
export function createCredentialAccess(
  service: CredentialAccessService,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    snapshot: { grants: [], requests: [] } as CredentialAccessSnapshot,
    /** 正在允许或撤销的条目（{@link credentialAccessKey}），按条禁用按钮。 */
    busy: new Set<string>() as ReadonlySet<string>,
  }))
  const prompted = new Set<string>()
  let stop: (() => void) | undefined
  let disposed = false

  function setBusy(key: string, busy: boolean) {
    store.setState(state => {
      const next = new Set(state.busy)
      if (busy) next.add(key)
      else next.delete(key)
      return { busy: next }
    })
  }

  async function change(entry: CredentialAccessEntry, allow: boolean) {
    const key = credentialAccessKey(entry)
    if (disposed || store.getState().busy.has(key)) return false
    setBusy(key, true)
    try {
      await (allow ? service.allow(entry) : service.revoke(entry))
      if (!disposed) notices.showNotice('success', t(allow ? 'settings.pluginManager.credentials.allowed' : 'settings.pluginManager.credentials.revoked', { ...entry }))
      return true
    } catch (error) {
      logger.warn('[react:credential-access] change failed', error)
      if (!disposed) notices.showNotice('error', t('settings.pluginManager.credentials.saveFailed'))
      return false
    } finally {
      if (!disposed) setBusy(key, false)
    }
  }

  function prompt(entry: CredentialAccessEntry) {
    notices.showNotice('success', t('settings.pluginManager.credentials.requestNotice', { ...entry }), {
      actions: [{ get label() { return t('settings.pluginManager.credentials.allow') }, onClick: () => { void change(entry, true) } }],
    })
  }

  return {
    store,
    allow: (entry: CredentialAccessEntry) => change(entry, true),
    revoke: (entry: CredentialAccessEntry) => change(entry, false),
    connect() {
      if (disposed || stop) return
      stop = service.watch(snapshot => {
        if (disposed) return
        store.setState({ snapshot })
        for (const entry of snapshot.requests) {
          const key = credentialAccessKey(entry)
          if (prompted.has(key)) continue
          prompted.add(key)
          prompt(entry)
        }
      })
    },
    dispose() {
      disposed = true
      stop?.()
      stop = undefined
    },
  }
}

export type ReactCredentialAccess = ReturnType<typeof createCredentialAccess>
