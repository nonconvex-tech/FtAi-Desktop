import { useCallback, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { InputActions } from '@/stores/react/input-actions'
import { useApplication } from './useApplication'

type SuggestionKind = 'slash' | 'mention'

/** 光标前正在写的 `/查询词` 或 `@查询词`；`text` 是那一刻的整份正文。 */
export interface SuggestionTrigger {
  kind: SuggestionKind
  start: number
  end: number
  query: string
  text: string
}

/** 联想菜单里的一项。长什么样、选中后做什么都由来源给出，菜单不认来源。 */
export interface Suggestion {
  id: string
  /** 行首的图标或类别标签。 */
  leading: ReactNode
  label: string
  /** 标题是接口名这类标识符时用等宽字体。 */
  mono?: boolean
  /** 标出标题里命中查询词的部分。 */
  highlight?: boolean
  description?: string
  /** 说明紧跟标题；默认靠右。 */
  descriptionBeside?: boolean
  /** 行尾的 id。 */
  badge?: string
  /** 行尾的其他标签。 */
  trailing?: ReactNode
  /** 系统悬停提示，用来看完整路径。 */
  title?: string
  group?: string
  /** 选中后换掉 `/查询词` 或 `@查询词`；不给就不动正文。 */
  insert?: string
  /** 正文换好、菜单收起之后要做的事。 */
  run?(): void
}

export interface SuggestionMenuHandle {
  /** 返回 true 表示这个键归菜单用。 */
  keydown(event: KeyboardEvent): boolean
}

export type Suggestions = ReturnType<typeof useSuggestions>

function triggerAt(text: string, caret: number): SuggestionTrigger | null {
  const before = text.slice(0, caret),
    // 芯片在正文里以 `)` 结尾，紧跟在它后面也算
    slash = before.match(/(?:^|[\s)])\/(\S*)$/),
    query = (slash ?? before.match(/(?:^|[\s)])@([^\s@]*)$/u))?.[1]
  if (query === undefined) return null
  return { kind: slash ? 'slash' : 'mention', start: caret - query.length - 1, end: caret, query, text }
}

/**
 * 编辑区的联想：光标前写着 `/` 或 `@` 就开菜单，会话输入框与「编辑已发消息」共用。
 * 这里只管开合、替换正文和接线；有哪些候选由打开时才挂载的菜单组件决定，关着时不订阅任何数据。
 */
export function useSuggestions(
  input: Pick<InputActions, 'draft'>,
  sessionId: string,
  editor: RefObject<{ replace(from: number, to: number, text: string): void }>,
  kinds: readonly SuggestionKind[],
) {
  const { isSessionVisible } = useApplication()
  const [trigger, setTrigger] = useState<SuggestionTrigger | null>(null),
    [activeOption, setActiveOption] = useState<string>()
  const listId = useId(), menu = useRef<SuggestionMenuHandle>(null)
  const close = useCallback(() => setTrigger(null), [])
  return {
    trigger,
    listId,
    menu,
    setActiveOption,
    close,
    /** 光标位置变了；null 表示选着文字、正在组字或失去焦点，收起菜单。 */
    sync(caret: number | null) {
      const next = caret === null ? null : triggerAt(input.draft(sessionId)?.draft ?? '', caret)
      setTrigger((previous) =>
        !next || !kinds.includes(next.kind) ? null
          : previous && previous.text === next.text && previous.end === next.end ? previous : next)
    },
    keydown: (event: KeyboardEvent) => menu.current?.keydown(event) ?? false,
    pick(item: Suggestion) {
      // 菜单打开后会话被切走或正文在别处被改写，这些候选就过期了
      const current = trigger && isSessionVisible(sessionId) && input.draft(sessionId)?.draft === trigger.text
      if (current && item.insert !== undefined) editor.current?.replace(trigger.start, trigger.end, item.insert)
      // 换正文会重新判断一次联想，所以最后再收起
      close()
      if (current) item.run?.()
    },
    /** 写在可编辑元素上的无障碍状态。 */
    attributes: {
      'aria-autocomplete': 'list',
      'aria-expanded': String(!!trigger),
      ...(trigger && { 'aria-controls': listId }),
      ...(trigger && activeOption && { 'aria-activedescendant': activeOption }),
    },
  }
}
