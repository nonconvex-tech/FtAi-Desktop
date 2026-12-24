import { useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconPuzzle } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { packMentions } from '@/composables/react/useComposerSuggestions'
import { cn } from '@/lib/utils'
import { DraftEditor, type DraftEditorHandle } from './DraftEditor'
import { SuggestionTooltip } from './SuggestionTooltip'

/**
 * 编辑已发消息的正文：编辑区与主输入框是同一个，联想只有 @ 插件；附件、Skill 与数据源不在这里选。
 * 联想没用上的按键交给 `onKeyDown`，返回 true 表示已处理。
 */
export function MentionEditor({
  sessionId,
  onKeyDown,
  disabled = false,
  cwd,
}: {
  sessionId: string
  onKeyDown(event: KeyboardEvent): boolean
  disabled?: boolean
  /** 点开正文里相对路径链接时的基准目录。 */
  cwd?: string
}) {
  const { composer, threads } = useApplication(),
    { t, locale } = useCoreMessages()
  const editor = useRef<DraftEditorHandle>(null)
  const packs = useStore(composer.store, (state) => state.packs)
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null),
    [selected, setSelected] = useState(0)
  const plugins = mention ? packMentions(packs, mention.query, t, locale()) : []
  // 候选变少时高亮回到第一项。
  const active = selected < plugins.length ? selected : 0

  /** 光标前是 `@查询词`（行首或空白之后）就打开插件联想，范围记下来供替换。 */
  function sync(caret: number | null) {
    const query = caret === null ? undefined : (threads.draft(sessionId)?.draft ?? '').slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/u)?.[1]
    setMention(caret === null || query === undefined ? null : { start: caret - query.length - 1, end: caret, query })
    if (query === undefined) setSelected(0)
  }
  function apply(plugin: (typeof plugins)[number] | undefined) {
    if (!plugin || !mention) return
    editor.current?.replace(mention.start, mention.end, plugin.serialized)
    sync(null)
  }
  function keydown(event: KeyboardEvent) {
    if (!mention) return onKeyDown(event)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (plugins.length) setSelected((active + (event.key === 'ArrowDown' ? 1 : plugins.length - 1)) % plugins.length)
      return true
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && plugins.length) {
      apply(plugins[active])
      return true
    }
    if (event.key === 'Escape') {
      // 只收起联想，不让外层把 Esc 当成取消编辑。
      event.stopPropagation()
      sync(null)
      return true
    }
    return onKeyDown(event)
  }
  return (
    <div className="relative">
      <DraftEditor
        ref={editor}
        input={threads}
        sessionId={sessionId}
        label={t('chat.message.editMessage')}
        className={cn('max-h-60 min-h-14 [--draft-editor-inset:0.875rem]', disabled && 'opacity-60')}
        disabled={disabled}
        autoFocus="always"
        cwd={cwd}
        onKeyDown={keydown}
        onCaret={sync}
      />
      {mention && (
        <div
          className="react-mention-editor-menu surface-card glass-panel"
          role="listbox"
          aria-label={t('chat.composer.plugins')}
          // 按下不夺走编辑区焦点，点击候选时联想不会因失焦先关掉。
          onMouseDown={(event) => event.preventDefault()}
        >
          {plugins.map((plugin, index) => (
            <SuggestionTooltip
              key={plugin.id}
              label={plugin.label}
              description={plugin.description || undefined}
              active={index === active}
            >
              <button
                type="button"
                role="option"
                aria-selected={index === active}
                className={cn('react-mention-editor-item', index === active && 'bg-accent')}
                onMouseEnter={() => setSelected(index)}
                onClick={() => apply(plugin)}
              >
                <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                  <IconPuzzle className="size-3.5" />
                </span>
                <span className="flex min-w-0 flex-1 items-baseline gap-3">
                  <span data-suggestion-truncate="" className="min-w-0 flex-1 truncate text-xs font-medium">
                    {plugin.label}
                  </span>
                  <span data-suggestion-truncate="" className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
                    {plugin.description}
                  </span>
                </span>
              </button>
            </SuggestionTooltip>
          ))}
          {!plugins.length && (
            <div className="px-3 py-3 text-sm text-muted-foreground">{t('chat.composer.noMatchingPlugins')}</div>
          )}
        </div>
      )}
    </div>
  )
}
