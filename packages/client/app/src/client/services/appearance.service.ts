import { hasDesktopBridge, setZoomFactor } from '@/lib/ipc'
import type { ThemePreference } from '@/types/appearance'
import { windowChromeService } from './window-chrome.service'

/** 主题沿用旧版写下的原始字符串存储，不能经 persistence 的命名空间另建一份。 */
const THEME_KEY = 'ftai-theme'

export interface AppearanceService {
  readTheme(): unknown
  writeTheme(theme: ThemePreference): void
  onThemeChanged(handler: (value: unknown) => void): () => void
  syncNativeTheme(theme: ThemePreference): Promise<void>
  setZoom(factor: number): void
}

export const appearanceService: AppearanceService = {
  readTheme: () => typeof localStorage === 'undefined' ? null : localStorage.getItem(THEME_KEY),
  writeTheme(theme) { if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_KEY, theme) },
  onThemeChanged(handler) {
    if (typeof window === 'undefined') return () => {}
    const onStorage = (event: StorageEvent) => {
      if ((event.key === THEME_KEY || event.key === null) && event.storageArea === localStorage) handler(event.newValue)
    }
    window.addEventListener('storage', onStorage)
    return () => { window.removeEventListener('storage', onStorage) }
  },
  async syncNativeTheme(theme) {
    if (hasDesktopBridge()) await windowChromeService.setNativeTheme(theme === 'auto' ? null : theme)
  },
  setZoom(factor) { if (hasDesktopBridge()) setZoomFactor(factor) },
}
