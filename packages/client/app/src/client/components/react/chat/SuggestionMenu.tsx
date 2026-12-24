import { Fragment, useImperativeHandle, useLayoutEffect, useState, type ComponentType, type ReactNode, type RefObject } from 'react'
import type { Suggestion, Suggestions } from '@/composables/react/useSuggestions'
import { highlightMatches } from '@/lib/text-highlight'
import { cn } from '@/lib/utils'
import { InputPopup } from './InputPopup'
import { SuggestionTooltip } from './SuggestionTooltip'

export function SuggestionIcon({ icon: Icon }: { icon: ComponentType<{ className?: string }> }) {
  return <span className="react-composer-suggestion-icon" aria-hidden="true"><Icon className="size-3.5" /></span>
}

export function SuggestionGroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground">{children}</div>
}

/** 没有候选、正在加载或读取失败时的一行说明。 */
export function SuggestionStatus({ children }: { children: ReactNode }) {
  return <div className="react-composer-suggestion-empty" role="status" aria-live="polite">{children}</div>
}

function SuggestionRow({ item, query }: { item: Suggestion; query: string }) {
  const description = item.description && (
    <span
      data-suggestion-truncate=""
      className={cn('react-composer-suggestion-description min-w-0 flex-1 truncate text-xs', !item.descriptionBeside && 'text-right')}
    >
      {item.description}
    </span>
  )
  return (
    <>
      {item.leading}
      <span className={cn('flex min-w-0 flex-1 items-baseline', item.descriptionBeside ? 'gap-2' : 'gap-3')}>
        <span
          data-suggestion-truncate=""
          className={cn('min-w-0 truncate text-xs font-medium', item.descriptionBeside ? 'shrink' : 'flex-1', item.mono && 'font-mono')}
        >
          {item.highlight
            ? highlightMatches(item.label, query).map((part, index) => (
                <span key={index} className={part.match ? 'text-primary' : undefined}>{part.text}</span>
              ))
            : item.label}
        </span>
        {description}
      </span>
      {item.badge && <span className="react-composer-suggestion-name text-xs">{item.badge}</span>}
      {item.trailing}
    </>
  )
}

/** 联想菜单：列出来源给的候选，管高亮、按键和选中；`children` 是候选之后的状态行。 */
export function SuggestionMenu({ suggestions, query, anchor, label, items, children }: {
  suggestions: Suggestions
  query: string
  anchor: RefObject<HTMLElement>
  label: string
  items: readonly Suggestion[]
  children?: ReactNode
}) {
  const { listId, menu, setActiveOption, pick, close } = suggestions
  // 查询词一变就从第一项重新开始
  const [moved, setMoved] = useState({ query, index: 0 })
  const selected = moved.query === query ? Math.min(moved.index, Math.max(0, items.length - 1)) : 0
  const active = items.length ? `${listId}-${selected}` : undefined
  useLayoutEffect(() => {
    setActiveOption(active)
    if (active) document.getElementById(active)?.scrollIntoView({ block: 'nearest' })
  }, [active, items.length, setActiveOption])
  useImperativeHandle(menu, () => ({
    keydown(event) {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (items.length) setMoved({ query, index: (selected + (event.key === 'ArrowUp' ? items.length - 1 : 1)) % items.length })
        return true
      }
      if ((event.key !== 'Enter' && event.key !== 'Tab') || !items.length) return false
      pick(items[selected])
      return true
    },
  }))
  return (
    <InputPopup id={listId} anchor={anchor} onClose={close} role="listbox" aria-label={label} className="overflow-y-auto overflow-x-hidden overscroll-contain">
      {items.map((item, index) => {
        const row = (
          <button
            type="button"
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === selected}
            data-active={index === selected || undefined}
            className="react-composer-suggestion"
            title={item.title}
            onMouseEnter={() => setMoved({ query, index })}
            onClick={() => pick(item)}
          >
            <SuggestionRow item={item} query={query} />
          </button>
        )
        return (
          <Fragment key={item.id}>
            {item.group && items[index - 1]?.group !== item.group && <SuggestionGroupLabel>{item.group}</SuggestionGroupLabel>}
            {item.title ? row : (
              <SuggestionTooltip
                label={item.label}
                description={item.description}
                badge={item.badge}
                monoLabel={item.mono}
                align={item.description && !item.descriptionBeside ? 'end' : 'start'}
                active={index === selected}
              >
                {row}
              </SuggestionTooltip>
            )}
          </Fragment>
        )
      })}
      {children}
    </InputPopup>
  )
}
