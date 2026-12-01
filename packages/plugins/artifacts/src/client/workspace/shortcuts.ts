/** 按键事件里面板关心的部分：宿主自己的 keydown 与内容 iframe 转发来的消息同形。 */
export interface KeyInput {
  readonly key: string
  readonly metaKey?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
}

/**
 * 面板快捷键都是不带修饰键的单键（Shift 不算，`+` 在多数键盘上要按 Shift）。
 * 带 ⌘/Ctrl/Alt 的组合一律放行给应用与系统：⌘/Ctrl 加 `+`/`-`/`0` 是「视图」菜单的整窗缩放，
 * ⌘C、⌘F 是复制与查找，面板不抢。返回 null 表示这次按键不归面板。
 */
export function panelKey(input: KeyInput): string | null {
  if (input.metaKey || input.ctrlKey || input.altKey) return null
  return input.key
}

export type ZoomAction = 'in' | 'out' | 'reset'

/** 两种产物共用的缩放键：`+`/`=` 放大、`-` 缩小、`0` 复位。 */
export function zoomAction(key: string): ZoomAction | null {
  if (key === '+' || key === '=') return 'in'
  if (key === '-') return 'out'
  if (key === '0') return 'reset'
  return null
}

/** 提示气泡里显示的键位，与上面的判断一一对应。 */
export const SHORTCUT_LABELS = {
  prev: '←',
  next: '→',
  zoomIn: '+',
  zoomOut: '-',
  zoomReset: '0',
  fullscreen: 'F',
  annotate: 'C',
} as const

/** 输入框、文本域与可编辑区里的按键属于输入本身，面板不处理。 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
}
