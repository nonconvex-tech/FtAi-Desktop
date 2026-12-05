import type { HTMLAttributes } from "react"
import { cn } from "../lib/cn"

/*
 * 快捷键提示。键名用小写的语义名（mod、shift、enter、up …）传入，按平台换成显示文字：
 * - macOS 用符号（⌘ ⌥ ⇧ ↩），修饰键按菜单的固定顺序 ⌃ ⌥ ⇧ ⌘ 排；
 * - Windows / Linux 修饰键与功能键用英文词（Ctrl、Alt、Shift、Enter），按 Ctrl → Alt → Shift 排。
 * mod 是平台主修饰键：macOS 的 ⌘，其他平台的 Ctrl。也认键盘事件的 key 小写（arrowup、escape），应用存的组合键拆开就能传。
 */
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

const PLATFORM_KEYS: Record<string, string> = IS_MAC
  ? {
      mod: "⌘",
      cmd: "⌘",
      meta: "⌘",
      ctrl: "⌃",
      alt: "⌥",
      option: "⌥",
      shift: "⇧",
      enter: "↩",
      return: "↩",
      backspace: "⌫",
      delete: "⌦",
      tab: "⇥",
    }
  : {
      mod: "Ctrl",
      cmd: "Ctrl",
      meta: "Ctrl",
      ctrl: "Ctrl",
      alt: "Alt",
      option: "Alt",
      shift: "Shift",
      enter: "Enter",
      return: "Enter",
      backspace: "Backspace",
      delete: "Del",
      tab: "Tab",
    }

const COMMON_KEYS: Record<string, string> = {
  esc: "Esc",
  escape: "Esc",
  space: "Space",
  " ": "Space",
  plus: "+",
  up: "↑",
  arrowup: "↑",
  down: "↓",
  arrowdown: "↓",
  left: "←",
  arrowleft: "←",
  right: "→",
  arrowright: "→",
}

const MODIFIER_ORDER = IS_MAC
  ? ["ctrl", "alt", "option", "shift", "mod", "cmd", "meta"]
  : ["mod", "cmd", "meta", "ctrl", "alt", "option", "shift"]

// 非修饰键排在修饰键之后，彼此保持传入顺序（sort 是稳定的）
function modifierRank(key: string) {
  const index = MODIFIER_ORDER.indexOf(key.toLowerCase())
  return index === -1 ? MODIFIER_ORDER.length : index
}

/** 键名 → 显示文字：已知键换符号，单个字符转大写，其余原样（F5、PageUp）。 */
export function formatKey(key: string) {
  const name = key.toLowerCase()
  return PLATFORM_KEYS[name] ?? COMMON_KEYS[name] ?? (key.length === 1 ? key.toUpperCase() : key)
}

export interface KbdProps extends HTMLAttributes<HTMLElement> {
  /** 单个键，或一组同时按下的键，如 ["mod", "shift", "p"] */
  keys: string | string[]
}

/** 每个键一个小方块；组合键用嵌套的 <kbd> 表达（HTML 对组合键的标准写法）。 */
export function Kbd({ keys, className, ...props }: KbdProps) {
  const list = (Array.isArray(keys) ? [...keys] : [keys]).sort((a, b) => modifierRank(a) - modifierRank(b))
  return (
    <kbd className={cn("inline-flex shrink-0 items-center gap-0.5 align-middle", className)} {...props}>
      {list.map((key) => (
        <kbd
          key={key}
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-xs border border-border bg-surface px-1 font-mono text-caption text-muted-foreground"
        >
          {formatKey(key)}
        </kbd>
      ))}
    </kbd>
  )
}
