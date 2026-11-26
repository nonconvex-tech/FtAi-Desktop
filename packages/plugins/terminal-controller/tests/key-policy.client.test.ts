/**
 * 终端焦点下的按键分流：shell 保留键、应用快捷键让位、复制粘贴与查找、Shift+Enter。
 * 组合由应用按它的快捷键写法给出（公开入口的 `keyCombo`），这里直接给组合，只测分流本身。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalKeyEvent, TerminalKeyPolicyInput } from '../src/client/feature/key-policy.ts'

/** 平台判定在模块加载时固化，按 mac / 非 mac 分别重新加载策略模块。 */
async function loadPolicy(isMac: boolean) {
  vi.resetModules()
  vi.doMock('../src/client/feature/platform.ts', () => ({ isMac }))
  return (await import('../src/client/feature/key-policy.ts')).resolveTerminalKey
}

function keydown(overrides: Partial<TerminalKeyEvent> = {}): TerminalKeyEvent {
  return { type: 'keydown', isComposing: false, keyCode: 0, ...overrides }
}

function input(
  combo: string | null,
  { event = keydown(), hasSelection = false, altScreen = false, kitty = false, registered = [] as string[] } = {},
): TerminalKeyPolicyInput {
  return {
    event,
    combo,
    hasSelection,
    altScreen,
    kittyKeyboardActive: kitty,
    isRegisteredCombo: (candidate) => registered.includes(candidate),
  }
}

afterEach(() => {
  vi.doUnmock('../src/client/feature/platform.ts')
})

describe('终端按键分流策略（Windows/Linux：mod = Ctrl）', () => {
  it('IME 合成期间任何组合都交给 xterm', async () => {
    const resolve = await loadPolicy(false)
    expect(resolve(input('mod+b', { event: keydown({ isComposing: true }), registered: ['mod+b'] }))).toBe('xterm')
    expect(resolve(input('enter', { event: keydown({ keyCode: 229 }) }))).toBe('xterm')
  })

  it('非 keydown、裸键与不可识别的按键一律交给 xterm', async () => {
    const resolve = await loadPolicy(false)
    expect(resolve(input('mod+c', { event: keydown({ type: 'keyup' }) }))).toBe('xterm')
    expect(resolve(input('a'))).toBe('xterm')
    expect(resolve(input(null))).toBe('xterm')
  })

  it('shell 保留键即使被绑成应用快捷键也交给 shell', async () => {
    const resolve = await loadPolicy(false)
    const registered = ['mod+c', 'mod+d', 'mod+z', 'mod+[', 'mod+\\']
    expect(resolve(input('mod+d', { registered }))).toBe('xterm')
    expect(resolve(input('mod+z', { registered }))).toBe('xterm')
    // Ctrl+[ 是 vim / TUI 的 ESC，默认绑定 goBack 也不能抢
    expect(resolve(input('mod+[', { registered }))).toBe('xterm')
    expect(resolve(input('mod+\\', { registered }))).toBe('xterm')
  })

  it('Ctrl+C 无选区发中断，有选区放行给浏览器 copy 事件', async () => {
    const resolve = await loadPolicy(false)
    expect(resolve(input('mod+c'))).toBe('xterm')
    expect(resolve(input('mod+c', { hasSelection: true }))).toBe('bypass')
  })

  it('已注册的应用快捷键让位，未注册的交给 xterm', async () => {
    const resolve = await loadPolicy(false)
    expect(resolve(input('mod+b', { registered: ['mod+b'] }))).toBe('bypass')
    expect(resolve(input('mod+b'))).toBe('xterm')
  })

  it('Ctrl+Shift+C/V 复制粘贴，Ctrl+F 打开查找', async () => {
    const resolve = await loadPolicy(false)
    expect(resolve(input('mod+shift+c', { hasSelection: true }))).toBe('copySelection')
    expect(resolve(input('mod+shift+c'))).toBe('xterm')
    expect(resolve(input('mod+shift+v'))).toBe('paste')
    expect(resolve(input('mod+f'))).toBe('openSearch')
  })
})

describe('Shift+Enter：备用屏 TUI 发 ESC CR，普通屏与 kitty 协商后交给 xterm', () => {
  it('只在备用屏且未协商 kitty 时发 ESC CR', async () => {
    const resolve = await loadPolicy(false)
    expect(resolve(input('shift+enter', { altScreen: true }))).toBe('escapeEnter')
    expect(resolve(input('shift+enter', { altScreen: false }))).toBe('xterm')
    expect(resolve(input('shift+enter', { altScreen: true, kitty: true }))).toBe('xterm')
    // IME 候选确认期间不能插手
    expect(resolve(input('shift+enter', { event: keydown({ isComposing: true }), altScreen: true }))).toBe('xterm')
  })
})

describe('终端按键分流策略（macOS：mod = ⌘，⌃ 独立）', () => {
  it('⌃C 恒为中断，⌘C 走浏览器原生复制（xterm 自带监听）', async () => {
    const resolve = await loadPolicy(true)
    expect(resolve(input('ctrl+c', { hasSelection: true, registered: ['ctrl+c'] }))).toBe('xterm')
    expect(resolve(input('mod+c', { hasSelection: true }))).toBe('xterm')
  })

  it('⌘⇧C 不做特殊处理，⌘F 打开查找，⌘B 让位给应用', async () => {
    const resolve = await loadPolicy(true)
    expect(resolve(input('mod+shift+c', { hasSelection: true }))).toBe('xterm')
    expect(resolve(input('mod+f'))).toBe('openSearch')
    expect(resolve(input('mod+b', { registered: ['mod+b'] }))).toBe('bypass')
  })
})
