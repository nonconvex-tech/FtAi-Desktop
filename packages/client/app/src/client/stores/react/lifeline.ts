import { createStore } from 'zustand/vanilla'
import type { LifelineService } from '@/services/lifeline.service'
import { logger } from '@/lib/logger'
import { updateCheckRegistry } from '@/lib/update-check-registry'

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
  /**
   * 主界面在用、更新插件也在时，菜单的「检查更新」由应用内的更新弹窗接；停在登录页、启动失败时不接，主进程打开它自己的那一页。
   * `inUse` 是主界面此刻在不在用，`sources` 是它依据的 store。返回撤销。
   */
  function takeUpdateChecks(inUse: () => boolean, sources: readonly { subscribe(listener: () => void): () => void }[]) {
    let reported = false
    const report = (ready: boolean) => {
      if (ready === reported) return
      reported = ready
      run('setUpdateCheckReady', () => service.setUpdateCheckReady(ready))()
    }
    const refresh = () => report(inUse() && updateCheckRegistry.getState().open !== null)
    const stops = [...sources, updateCheckRegistry].map(source => source.subscribe(refresh))
    stops.push(service.onUpdateCheck(() => updateCheckRegistry.getState().open?.()))
    refresh()
    return () => { for (const stop of stops) stop(); report(false) }
  }
  return {
    store,
    takeUpdateChecks,
    checkForUpdates: run('checkForUpdates', service.checkForUpdates),
    reloadPage: run('reloadPage', service.reloadPage),
    exportDiagnostics: run('exportDiagnostics', service.exportDiagnostics),
    showSafeMode: run('showSafeMode', service.showSafeMode),
  }
}
