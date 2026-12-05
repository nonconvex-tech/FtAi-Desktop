import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { formatShortcut, type KeybindingId } from '@/lib/keybinding-utils'

/**
 * 动作当前生效的快捷键，格式化成显示用的文字（如 `⌘N`），交给 Tooltip、菜单项的 `shortcut`。
 * 读 keybindings 的生效键而非默认值，用户改绑后实时跟随；没有绑定时返回 undefined，组件就不显示。
 */
export function useShortcutLabel(actionId: KeybindingId | undefined): string | undefined {
  const app = useApplication()
  const combo = useStore(app.foundation.keybindings.store, state => actionId ? state.effective.get(actionId) : undefined)
  return combo ? formatShortcut(combo) : undefined
}
