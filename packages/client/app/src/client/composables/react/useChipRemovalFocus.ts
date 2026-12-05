import { useRef } from 'react'

/**
 * 输入框上的芯片被移除后，把焦点交回输入框（设计系统约定：移除后的焦点由持有芯片列表的一方安排）。
 * - 焦点在容器里的芯片上时交回：芯片本体上按 Backspace / Delete，或用键盘按的移除键；
 * - 鼠标点的移除键不抢焦点：按钮被点时也会拿到焦点，但不匹配 :focus-visible；
 * - 详情浮层里的逐条删除挂在 body 上、不在容器里，不受影响。
 * `container` 挂在芯片列表的外层元素上，`wrap` 包住传给芯片的删除回调。
 */
export function useChipRemovalFocus<T extends HTMLElement>(focusInput: () => void) {
  const container = useRef<T>(null)
  function wrap<A extends unknown[]>(remove: (...args: A) => void) {
    return (...args: A) => {
      // 移除前判断：芯片卸载后焦点已经掉到 body，看不出原来在哪
      const active = document.activeElement
      const handBack =
        active instanceof HTMLElement &&
        !!container.current?.contains(active) &&
        (!(active instanceof HTMLButtonElement) || active.matches(':focus-visible'))
      remove(...args)
      if (handBack) focusInput()
    }
  }
  return { container, wrap }
}
