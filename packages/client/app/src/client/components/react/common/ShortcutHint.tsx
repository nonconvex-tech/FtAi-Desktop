import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { formatShortcut, type KeybindingId } from '@/lib/keybinding-utils'
import { cn } from '@ftai/design-system'

/**
 * 快捷键提示：放在提示气泡或菜单项尾部，显示动作当前生效的组合键。
 * 读 keybindings 的生效键而非默认值，用户改绑后实时跟随；页面内固定键用 `keys`。没有键时不渲染。
 */
export function ShortcutHint({ actionId, keys, className }: { actionId?: KeybindingId; keys?: string; className?: string }) {
  const app = useApplication()
  const bound = useStore(app.foundation.keybindings.store, state => actionId ? state.effective.get(actionId) : undefined)
  const combo = keys ?? bound
  if (!combo) return null
  return <kbd className={cn('inline-flex min-w-5 items-center justify-center rounded-full bg-muted px-1.5 py-0.5 font-sans text-2xs font-medium leading-none text-muted-foreground', className)}>{formatShortcut(combo)}</kbd>
}
