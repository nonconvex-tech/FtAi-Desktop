import { createStore } from 'zustand/vanilla'
import type { LifelineService } from '@/services/lifeline.service'
import { logger } from '@/lib/logger'

/** 主进程生命线页的入口。安全模式在这个页面的寿命里不变：主进程换了启动方式会重新加载页面。 */
export function createLifeline(service: LifelineService) {
  const store = createStore(() => ({ safeMode: false }))
  const run = (name: string, action: () => Promise<void>) => () => {
    void action().catch(error => logger.warn(`[react:lifeline] ${name} failed`, error))
  }
  void service.safeMode().then(
    safeMode => store.setState({ safeMode }),
    error => logger.warn('[react:lifeline] safe mode unavailable', error),
  )
  return {
    store,
    checkForUpdates: run('checkForUpdates', service.checkForUpdates),
    exportDiagnostics: run('exportDiagnostics', service.exportDiagnostics),
    showSafeMode: run('showSafeMode', service.showSafeMode),
  }
}
