import { useId, useState, type KeyboardEvent } from 'react'

/**
 * 检索框组合框的虚拟高亮：焦点始终留在检索框，高亮靠 aria-activedescendant。
 * 没有手动移动过时高亮 `initial`（打开时的已选项），不在候选里就落到第一项；候选变化后原高亮不在了同样回落。
 * 方向键到头不循环，Home/End 跳到首尾，回车选中高亮项，Tab 关闭。悬停只移高亮、移出不清除。
 */
export function useComboboxHighlight({ ids, initial, onChoose, onClose }: {
  /** 可选候选的 id，按显示顺序。 */
  ids: readonly string[]
  initial?: string | null
  onChoose(id: string): void
  onClose(): void
}) {
  const listId = useId()
  const [active, setActive] = useState<string | null>(null)
  const highlighted = active && ids.includes(active) ? active : initial && ids.includes(initial) ? initial : ids[0] ?? null
  // id 可能含空格（如路径），元素 id 用候选序号，避免 aria-activedescendant 的 ID 列表被拆开。
  const optionId = (id: string) => `${listId}-${ids.indexOf(id)}`
  const move = (id: string | undefined) => {
    if (!id) return
    setActive(id)
    document.getElementById(optionId(id))?.scrollIntoView({ block: 'nearest' })
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const index = highlighted ? ids.indexOf(highlighted) : -1
    if (event.key === 'ArrowDown') move(ids[Math.min(index + 1, ids.length - 1)])
    else if (event.key === 'ArrowUp') move(ids[Math.max(index - 1, 0)])
    else if (event.key === 'Home') move(ids[0])
    else if (event.key === 'End') move(ids[ids.length - 1])
    else if (event.key === 'Enter') { if (highlighted) onChoose(highlighted) }
    else if (event.key === 'Tab') onClose()
    else return
    event.preventDefault()
  }
  return {
    listId,
    highlighted,
    optionId,
    /** 检索词变化或重新打开时调用：清掉手动高亮，回到 initial 或第一项。 */
    reset: () => setActive(null),
    hover: (id: string) => setActive(id),
    inputProps: {
      role: 'combobox' as const,
      'aria-expanded': true,
      'aria-controls': listId,
      'aria-autocomplete': 'list' as const,
      'aria-activedescendant': highlighted ? optionId(highlighted) : undefined,
      onKeyDown,
    },
  }
}
