import type { HTMLAttributes } from "react"
import { cn } from "@ftai/design-system"

/*
 * 快捷键提示。键名用小写的语义名（mod、shift、enter、up …）传入，按平台换成符号。
 * 目前只实现 macOS 符号；mod 表示平台主修饰键，Windows / Linux 上应渲染为 Ctrl，接入应用时补。
 */
const MAC_SYMBOLS: Record<string, string> = {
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
  esc: "Esc",
  escape: "Esc",
  space: "Space",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
}

// 修饰键按 macOS 菜单的固定顺序排：⌃ ⌥ ⇧ ⌘。调用方写成 ["shift", "mod", "k"] 也显示 ⇧⌘K，全应用一致
const MODIFIER_ORDER = ["ctrl", "alt", "option", "shift", "mod", "cmd", "meta"]

// 非修饰键排在修饰键之后，彼此保持传入顺序（sort 是稳定的）
function modifierRank(key: string) {
  const index = MODIFIER_ORDER.indexOf(key.toLowerCase())
  return index === -1 ? MODIFIER_ORDER.length : index
}

/** 键名 → 显示文字：已知键换符号，单个字符转大写，其余原样（F5、PageUp）。 */
export function formatKey(key: string) {
  return MAC_SYMBOLS[key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key)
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
