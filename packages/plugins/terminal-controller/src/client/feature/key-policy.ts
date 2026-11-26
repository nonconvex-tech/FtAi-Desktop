import { isMac } from './platform.ts'

/**
 * 终端焦点下的按键分流策略（纯函数，无 xterm 与界面框架依赖，便于单测）。
 *
 * 背景：应用快捷键在 Windows/Linux 上 mod = Ctrl，与 shell 的控制键（Ctrl+C 中断、
 * Ctrl+D EOF、Ctrl+[ = ESC 等）重叠；此前对任何已注册组合都让位给应用，shell 永远收不到。
 * 这里沿用「已注册组合应用优先」（与 VS Code 默认一致），但硬保留一组 shell 关键键，
 * 并在 IME 合成期间一律不拦截。
 */

/** 按键事件里策略需要读取的字段；测试可用普通对象构造。 */
export type TerminalKeyEvent = Pick<KeyboardEvent, 'type' | 'isComposing' | 'keyCode'>

export type TerminalKeyAction =
  /** 交给 xterm 处理（发给 PTY 或由 xterm 内部消费） */
  | 'xterm'
  /** xterm 不处理，事件按浏览器默认流程冒泡到应用层（全局快捷键 / 原生 copy 事件） */
  | 'bypass'
  /** 复制当前选区（Windows/Linux 的 Ctrl+Shift+C） */
  | 'copySelection'
  /** 从剪贴板粘贴（Windows/Linux 的 Ctrl+Shift+V） */
  | 'paste'
  /** 打开终端内查找条 */
  | 'openSearch'
  /** 向 PTY 发送 ESC CR：备用屏上的 TUI 用它表示 Shift+Enter（换行而非提交） */
  | 'escapeEnter'

export interface TerminalKeyPolicyInput {
  event: TerminalKeyEvent
  /** 按应用快捷键的写法序列化的组合（公开入口的 `keyCombo`），如 `mod+c`；不可识别的按键为 null。 */
  combo: string | null
  hasSelection: boolean
  /** 当前是否在备用屏（全屏 TUI 如 Claude Code / Codex 运行其上，shell 不会） */
  altScreen: boolean
  /** 应用是否已协商 kitty 键盘协议；协商后 xterm 自己会把 Shift+Enter 编码成 CSI 13;2u */
  kittyKeyboardActive: boolean
  isRegisteredCombo: (combo: string) => boolean
}

/** Control 修饰在 mac 上序列化为 ctrl、其他平台即 mod（与应用的快捷键写法一致）。 */
const CONTROL = isMac ? 'ctrl' : 'mod'

/**
 * 终端焦点下永远交给 shell 的组合：中断、EOF、挂起、ESC（vim/TUI 必需）、SIGQUIT。
 * 用户即使把应用动作绑到这些键，在终端里也不生效。
 */
const SHELL_RESERVED_COMBOS: ReadonlySet<string> = new Set(
  ['c', 'd', 'z', '[', '\\'].map((key) => `${CONTROL}+${key}`),
)

export function resolveTerminalKey({
  event,
  combo,
  hasSelection,
  altScreen,
  kittyKeyboardActive,
  isRegisteredCombo,
}: TerminalKeyPolicyInput): TerminalKeyAction {
  if (event.type !== 'keydown') return 'xterm'
  // IME 合成期间的按键属于 xterm 的 CompositionHelper，任何拦截都会打断候选确认（keyCode 229 是合成键的约定值）
  if (event.isComposing || event.keyCode === 229) return 'xterm'
  if (!combo) return 'xterm'

  if (combo === 'mod+f') return 'openSearch'
  // Claude Code 只对白名单里的 TERM_PROGRAM 启用 kitty 协议，在我们这里 Shift+Enter 默认就是 Enter。
  // 未协商时按 Orca / VS Code `/terminal-setup` 的约定发 ESC CR；只在备用屏生效，普通屏的 shell 不受影响
  if (combo === 'shift+enter') return altScreen && !kittyKeyboardActive ? 'escapeEnter' : 'xterm'
  // mac 上 ⌘C/⌘V 由浏览器原生 copy/paste 事件完成，xterm 自带监听；其他平台没有对应组合，补上 Ctrl+Shift+C/V
  if (!isMac) {
    if (combo === 'mod+shift+c') return hasSelection ? 'copySelection' : 'xterm'
    if (combo === 'mod+shift+v') return 'paste'
  }

  if (SHELL_RESERVED_COMBOS.has(combo)) {
    // 非 mac 的 Ctrl+C 身兼中断与复制：有选区时放行，浏览器的 copy 事件会冒泡到 xterm 完成复制（Orca 同策略）；
    // mac 的 ⌃C 恒为中断
    return !isMac && combo === 'mod+c' && hasSelection ? 'bypass' : 'xterm'
  }

  return isRegisteredCombo(combo) ? 'bypass' : 'xterm'
}
