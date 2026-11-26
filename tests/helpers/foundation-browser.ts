import { vi } from 'vitest'
import { isMac } from '@/lib/platform-info'

/** 不引入 DOM 模拟库；只替换本轮控制器实际拥有的浏览器事件与根节点状态。 */
export function foundationBrowser(languages = ['zh-CN']) {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const mediaListeners = new Set<() => void>()
  const classes = new Set<string>()
  const frames = new Map<number, FrameRequestCallback>()
  const storage = new Map<string, string>()
  let frameId = 0
  const media = {
    matches: false,
    addEventListener: (_type: string, handler: () => void) => { mediaListeners.add(handler) },
    removeEventListener: (_type: string, handler: () => void) => { mediaListeners.delete(handler) },
  }
  const emit = (type: string, event: unknown = {}) => { for (const listener of listeners.get(type) ?? []) listener(event) }
  const root = {
    lang: '',
    classList: {
      add: (name: string) => { classes.add(name) },
      remove: (name: string) => { classes.delete(name) },
      toggle: (name: string, enabled: boolean) => { if (enabled) classes.add(name); else classes.delete(name) },
    },
  }
  const window = {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(listener)
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => { listeners.get(type)?.delete(listener) },
    matchMedia: () => media,
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
  }
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
  }
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', { documentElement: root })
  vi.stubGlobal('navigator', { languages, language: languages[0] ?? 'en-US' })
  vi.stubGlobal('localStorage', localStorage)
  return {
    listeners, mediaListeners, classes, frames, storage, root, localStorage, emit,
    setDark(dark: boolean) { media.matches = dark; for (const listener of mediaListeners) listener() },
    setLanguages(languages: string[]) { vi.stubGlobal('navigator', { languages, language: languages[0] }); emit('languagechange') },
    flushFrames() {
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(0)
    },
    key(combo: Partial<KeyboardEvent> = {}) {
      const event = {
        code: 'KeyN', key: 'n', ctrlKey: !isMac, metaKey: isMac, altKey: false, shiftKey: false,
        isComposing: false, repeat: false, defaultPrevented: false, target: null,
        preventDefault: vi.fn(() => { event.defaultPrevented = true }), ...combo,
      }
      emit('keydown', event)
      return event
    },
  }
}

export async function flushFoundation() { for (let i = 0; i < 12; i++) await Promise.resolve() }
