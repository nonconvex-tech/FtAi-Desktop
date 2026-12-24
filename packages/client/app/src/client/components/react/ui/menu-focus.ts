/**
 * 菜单收起时，菜单项的动作已经把焦点交给了别处（查找框、改名框、评论框等），就不再还给触发处，
 * 否则刚打开的输入框会立刻失焦。菜单打开期间焦点锁在菜单里，这些输入框要等下一帧再聚焦。
 */
export function focusMovedAway(event: Event, trigger?: Element | null) {
  const content = event.target as Element,
    active = content.ownerDocument.activeElement
  return !!active && active !== content.ownerDocument.body && active !== trigger && !content.contains(active)
}
