import { createStore } from 'zustand/vanilla'
import { isLocalePreference, type LocalePreference } from '@/i18n/locale'
import type { ApplicationMessages } from '@/i18n/react'
import type { AppearanceService } from '@/services/appearance.service'
import type { PersistenceService } from '@/types/persistence'
import { normalizeTheme, type ThemePreference } from '@/types/appearance'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'

const LOCALE_KEY = 'settings:locale'
const TRANSLUCENT_KEY = 'settings:sidebar-translucent'
const DEBUG_MODE_KEY = 'settings:debug-mode'

/** 偏好属于应用实例；组件只发操作，不负责读取、安装系统监听或同步原生窗口。 */
export function createPreferences(persistence: PersistenceService, appearance: AppearanceService, messages: ApplicationMessages) {
  const lifetime = createLifetime(error => logger.error('[react:preferences] cleanup failed', error))
  const store = createStore(() => ({ theme: 'auto' as ThemePreference, dark: false, sidebarTranslucent: false, debugMode: false, zoomFactor: 1 }))
  let ready: Promise<void> | undefined
  let localeRevision = 0
  let translucentRevision = 0
  let debugModeRevision = 0
  let transitionFrame: number | undefined
  let writes = Promise.resolve()
  let nativeWrites = Promise.resolve()

  function persist(key: string, value: unknown) {
    // 顺序写入，避免快速切换时旧请求晚落盘。销毁后尚未发出的写入直接跳过；已发出的请求没有取消参数。
    const request = writes.then(async () => { if (!lifetime.disposed) await persistence.set(key, value) })
    writes = request.catch(() => {})
    return request
  }
  function applyTheme(theme: ThemePreference, syncNative = true) {
    const dark = theme === 'dark' || (theme === 'auto' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    store.setState({ theme, dark })
    if (typeof document !== 'undefined') document.documentElement.classList.toggle('dark', dark)
    if (syncNative) nativeWrites = nativeWrites.then(async () => {
      if (!lifetime.disposed) await appearance.syncNativeTheme(theme)
    }).catch(error => { if (!lifetime.disposed) logger.warn('[react:preferences] native theme failed', error) })
  }
  function applyTranslucent(enabled: boolean) {
    store.setState({ sidebarTranslucent: enabled })
    if (typeof document !== 'undefined') document.documentElement.classList.toggle('sidebar-translucent-disabled', !enabled)
  }
  function applyDebugMode(enabled: boolean) {
    store.setState({ debugMode: enabled })
  }
  function syncLocale() {
    if (typeof document !== 'undefined') document.documentElement.lang = messages.locale()
  }
  function clearTransition() {
    if (transitionFrame !== undefined && typeof window !== 'undefined') window.cancelAnimationFrame(transitionFrame)
    transitionFrame = undefined
    if (typeof document !== 'undefined') document.documentElement.classList.remove('theme-no-transition')
  }

  return {
    store,
    connect(): Promise<void> {
      if (ready || lifetime.disposed) return ready ?? Promise.resolve()
      try {
        let theme: unknown
        try { theme = appearance.readTheme() } catch (error) { logger.warn('[react:preferences] theme unavailable', error) }
        applyTheme(normalizeTheme(theme))
        applyTranslucent(false)
        applyDebugMode(false)
        syncLocale()
        lifetime.add(messages.subscribe(syncLocale))
        lifetime.add(appearance.onThemeChanged(value => { if (!lifetime.disposed) applyTheme(normalizeTheme(value)) }))
        if (typeof window !== 'undefined') {
          const media = window.matchMedia('(prefers-color-scheme: dark)')
          const onTheme = () => { if (!lifetime.disposed && store.getState().theme === 'auto') applyTheme('auto', false) }
          const onLanguage = () => { if (!lifetime.disposed && messages.getSnapshot().preference === 'system') messages.apply('system') }
          media.addEventListener('change', onTheme)
          lifetime.add(() => { media.removeEventListener('change', onTheme) })
          window.addEventListener('languagechange', onLanguage)
          lifetime.add(() => { window.removeEventListener('languagechange', onLanguage) })
        }
        const revision = { locale: localeRevision, translucent: translucentRevision, debugMode: debugModeRevision }
        ready = Promise.all([
          persistence.get<unknown>(LOCALE_KEY, 'system').then(value => {
            if (!lifetime.disposed && revision.locale === localeRevision) messages.apply(isLocalePreference(value) ? value : 'system')
          }).catch(error => { if (!lifetime.disposed) logger.warn('[react:preferences] locale unavailable', error) }),
          persistence.get<unknown>(TRANSLUCENT_KEY, false).then(value => {
            if (!lifetime.disposed && revision.translucent === translucentRevision) applyTranslucent(value === true)
          }).catch(error => { if (!lifetime.disposed) logger.warn('[react:preferences] translucency unavailable', error) }),
          persistence.get<unknown>(DEBUG_MODE_KEY, false).then(value => {
            if (!lifetime.disposed && revision.debugMode === debugModeRevision) applyDebugMode(value === true)
          }).catch(error => { if (!lifetime.disposed) logger.warn('[react:preferences] debug mode unavailable', error) }),
        ]).then(() => undefined)
        return ready
      } catch (error) {
        lifetime.dispose()
        throw error
      }
    },
    setLocale(preference: LocalePreference): Promise<void> {
      if (lifetime.disposed) return Promise.resolve()
      localeRevision++
      messages.apply(preference)
      return persist(LOCALE_KEY, preference)
    },
    setTheme(theme: ThemePreference) {
      if (lifetime.disposed || store.getState().theme === theme) return
      clearTransition()
      if (typeof document !== 'undefined') document.documentElement.classList.add('theme-no-transition')
      applyTheme(theme)
      try { appearance.writeTheme(theme) } catch (error) { logger.warn('[react:preferences] saving theme failed', error) }
      if (typeof window !== 'undefined') transitionFrame = window.requestAnimationFrame(() => {
        transitionFrame = window.requestAnimationFrame(clearTransition)
      })
    },
    setSidebarTranslucent(enabled: boolean): Promise<void> {
      if (lifetime.disposed) return Promise.resolve()
      translucentRevision++
      applyTranslucent(enabled)
      return persist(TRANSLUCENT_KEY, enabled)
    },
    setDebugMode(enabled: boolean): Promise<void> {
      if (lifetime.disposed) return Promise.resolve()
      debugModeRevision++
      applyDebugMode(enabled)
      return persist(DEBUG_MODE_KEY, enabled)
    },
    setZoom(factor: number) {
      if (lifetime.disposed || !Number.isFinite(factor)) return
      const zoomFactor = Math.min(3, Math.max(0.5, Math.round(factor * 10) / 10))
      store.setState({ zoomFactor })
      try { appearance.setZoom(zoomFactor) } catch (error) { logger.warn('[react:preferences] zoom failed', error) }
    },
    dispose() { lifetime.dispose(); clearTransition() },
  }
}
