import { createStore } from 'zustand/vanilla'
import type { CredentialStoreImpact, CredentialStoreService, CredentialStoreState } from '@/services/credential-store.service'
import type { NoticeController } from './notices'
import { logger } from '@/lib/logger'

/** 登录与密钥这次存不存得下来，存不下来时的重试与重新保存。登录页与工作区共用一份。 */
export function createCredentialStore(
  service: CredentialStoreService,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    state: { kind: 'saved' } as CredentialStoreState,
    busy: false,
    /** 重新保存的确认框开着时，本机受影响的内容；没开时为 null。 */
    confirming: null as CredentialStoreImpact[] | null,
  }))
  let stop: (() => void) | undefined
  let disposed = false

  async function run(name: string, failed: string, action: () => Promise<void>) {
    if (store.getState().busy) return
    store.setState({ busy: true })
    try {
      await action()
    } catch (error) {
      logger.warn(`[react:credential-store] ${name} failed`, error)
      if (!disposed) notices.showNotice('error', t(failed))
    } finally {
      if (!disposed) store.setState({ busy: false })
    }
  }

  return {
    store,
    retry: () => run('retry', 'credentialStore.stillUnavailable', async () => {
      const state = await service.retry()
      if (disposed) return
      const saved = state.kind === 'saved'
      if (saved) store.setState({ confirming: null })
      notices.showNotice(saved ? 'success' : 'error', t(saved ? 'credentialStore.restored' : 'credentialStore.stillUnavailable'))
    }),
    /** 先查清影响再问。查不出来就不问，免得用户在不知情时确认。 */
    review: () => run('impact', 'credentialStore.failed', async () => {
      const impact = await service.impact()
      if (!disposed) store.setState({ confirming: impact })
    }),
    cancel: () => store.setState({ confirming: null }),
    startOver: () => run('startOver', 'credentialStore.failed', async () => {
      await service.startOver()
      if (!disposed) store.setState({ confirming: null })
    }),
    connect() {
      if (!disposed) stop ??= service.watch(state => { if (!disposed) store.setState({ state }) })
    },
    dispose() {
      disposed = true
      stop?.()
    },
  }
}

export type ReactCredentialStore = ReturnType<typeof createCredentialStore>
