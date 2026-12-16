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
const ZOOM_MIN = 0.5
const ZOOM_MAX = 3

/** 偏好属于应用实例；组件只发操作，不负责读取、安装系统监听或同步原生窗口。 */
export function createPreferences(persistence: PersistenceService, appearance: AppearanceService, messages: ApplicationMessages) {
  const lifetime = createLifetime(error => logger.error('[react:preferences] cleanup failed', error))
  const store = createStore(() => ({ theme: 'auto' as ThemePreference, dark: false, sidebarTranslucent: false, debugMode: false, zoomFactor: 1 }))
  let ready: Promise<void> | undefined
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
  /** 读取一项持久化偏好并应用；读取期间用户已改过则丢弃读到的旧值。 */
  function createSetting(key: string, fallback: unknown, unavailable: string, apply: (value: unknown) => void) {
    let revision = 0
    return {
      touch() { revision++ },
      load() {
        const started = revision
        return persistence.get<unknown>(key, fallback).then(value => {
          if (!lifetime.disposed && started === revision) apply(value)
        }).catch(error => { if (!lifetime.disposed) logger.warn(`[react:preferences] ${unavailable} unavailable`, error) })
      },
    }
  }
  const localeSetting = createSetting(LOCALE_KEY, 'system', 'locale', value => messages.apply(isLocalePreference(value) ? value : 'system'))
  const translucentSetting = createSetting(TRANSLUCENT_KEY, false, 'translucency', value => applyTranslucent(value === true))
  const debugModeSetting = createSetting(DEBUG_MODE_KEY, false, 'debug mode', value => applyDebugMode(value === true))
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
        ready = Promise.all([localeSetting.load(), translucentSetting.load(), debugModeSetting.load()]).then(() => undefined)
        return ready
      } catch (error) {
        lifetime.dispose()
        throw error
      }
    },
    setLocale(preference: LocalePreference): Promise<void> {
      if (lifetime.disposed) return Promise.resolve()
      localeSetting.touch()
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
      translucentSetting.touch()
      applyTranslucent(enabled)
      return persist(TRANSLUCENT_KEY, enabled)
    },
    setDebugMode(enabled: boolean): Promise<void> {
      if (lifetime.disposed) return Promise.resolve()
      debugModeSetting.touch()
      applyDebugMode(enabled)
      return persist(DEBUG_MODE_KEY, enabled)
    },
    setZoom(factor: number) {
      if (lifetime.disposed || !Number.isFinite(factor)) return
      const zoomFactor = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(factor * 10) / 10))
      store.setState({ zoomFactor })
      try { appearance.setZoom(zoomFactor) } catch (error) { logger.warn('[react:preferences] zoom failed', error) }
    },
    dispose() { lifetime.dispose(); clearTransition() },
  }
}
