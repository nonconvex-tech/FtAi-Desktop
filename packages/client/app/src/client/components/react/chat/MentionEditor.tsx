import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { useStore } from 'zustand'
import { IconPuzzle } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { packMentions } from '@/composables/react/useComposerSuggestions'
import { createComposerEditor, serializedCaretOffset, syncEditorEmptyState } from '@/lib/composer-editor'
import {
  markdownEditorBoundaryText,
  markdownEditorLinkDeletion,
  markdownEditorVerticalCaretOffset,
  moveCaretAcrossMarkdownEditorLink,
  parseMarkdownEditorTokens,
} from '@/lib/markdown-links'
import { chatImageDrag, resolveComposerDrop } from '@/lib/chat-image-drag'
import { applyEditorTextInsert, applyEditorTextMove, planEditorTextMove } from '@/lib/composer-text-move'
import { cn } from '@/lib/utils'
import { EditorLinkTooltip, useEditorLinkTooltip } from './EditorLinkTooltip'
import { SuggestionTooltip } from './SuggestionTooltip'

/**
 * 编辑已发消息的输入区：与主输入框共用 contenteditable 适配与 chip 渲染，只提供 @ 插件联想；
 * 附件、Skill 与数据源不在这里选。正文由调用方持有，组件只回报改动；未被消费的按键交给 `onKeyDown`（如回车提交、Esc 取消）。
 */
export function MentionEditor({
  value,
  onChange,
  onKeyDown,
  disabled = false,
  autoFocus = false,
  cwd,
}: {
  value: string
  onChange(value: string): void
  onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void
  disabled?: boolean
  autoFocus?: boolean
  /** 点开正文里相对路径链接时的基准目录。 */
  cwd?: string
}) {
  const app = useApplication(),
    { t, locale } = useCoreMessages()
  const element = useRef<HTMLDivElement>(null),
    wrapper = useRef<HTMLDivElement>(null),
    composing = useRef(false),
    textDrag = useRef<{ start: number; end: number } | null>(null)
  // 最新正文：插入 mention、粘贴、拖放后立刻按新值重绘并放光标，不等调用方把 value 回写下来。
  const latest = useRef(value)
  const editor = useMemo(() => createComposerEditor(() => element.current, () => latest.current), [])
  const packs = useStore(app.composer.store, (state) => state.packs)
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null),
    [selected, setSelected] = useState(0)
  const linkTooltip = useEditorLinkTooltip(wrapper)
  const plugins = mention ? packMentions(packs, mention.query, t, locale()) : []
  // 候选变少时高亮回到第一项。
  const active = selected < plugins.length ? selected : 0
  useLayoutEffect(() => {
    editor.renderEditor(latest.current)
    if (autoFocus) editor.focusEditorAt(latest.current.length)
    // 只在挂载时绘制与聚焦；之后的外部改值由下面的 sync 跟随。
  }, [editor])
  useLayoutEffect(() => {
    latest.current = value
    editor.sync(value)
  }, [editor, value])

  function close() {
    setMention(null)
    setSelected(0)
  }
  function update(next: string, caret: number) {
    latest.current = next
    onChange(next)
    editor.focusEditorAt(caret)
  }
  /** 光标前是 `@查询词`（行首或空白之后）就打开插件联想，范围记下来供替换。 */
  function syncMention(current = latest.current) {
    if (disabled) return close()
    const selection = editor.editorSelection()
    if (!selection || selection.start !== selection.end) return close()
    const match = current.slice(0, selection.start).match(/(?:^|\s)@([^\s@]*)$/u)
    if (!match) return close()
    const leading = match[0].startsWith('@') ? 0 : 1
    setMention({ start: selection.start - match[0].length + leading, end: selection.end, query: match[1].toLowerCase() })
  }
  function apply(plugin: (typeof plugins)[number] | undefined) {
    if (!plugin || !mention) return
    const current = latest.current
    close()
    update(current.slice(0, mention.start) + plugin.serialized + current.slice(mention.end), mention.start + plugin.serialized.length)
  }
  // 同主输入框：浏览器塞进块级节点、边界里混进文字或新成形的链接未渲染成 token 时，按序列化结果重绘。
  function input() {
    const node = element.current
    if (!node) return
    const selection = editor.editorSelection(),
      next = editor.serializeEditor(),
      dirtyBlock = !!node.querySelector('div,p'),
      dirtyBoundary = [...node.querySelectorAll<HTMLElement>('[data-editor-boundary]')].some(
        (boundary) => !!markdownEditorBoundaryText(boundary),
      )
    const caret = dirtyBlock ? serializedCaretOffset(node) : selection?.start
    editor.markEditorValue(next)
    syncEditorEmptyState(node, next)
    latest.current = next
    onChange(next)
    if (
      !composing.current &&
      (dirtyBlock ||
        dirtyBoundary ||
        parseMarkdownEditorTokens(next).filter((token) => token.type !== 'text').length >
          node.querySelectorAll('[data-editor-token]').length)
    ) {
      editor.renderEditor(next)
      if (caret !== undefined && caret !== null) editor.setEditorSelection(caret)
    }
    if (!composing.current) syncMention(next)
  }
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    const native = event.nativeEvent
    if (composing.current || native.isComposing || native.keyCode === 229) return
    const current = latest.current,
      selection = editor.editorSelection()
    const deletion = markdownEditorLinkDeletion(native, element.current, current, selection?.start ?? 0)
    if (deletion) {
      event.preventDefault()
      close()
      update(current.slice(0, deletion.start) + current.slice(deletion.end), deletion.start)
      return
    }
    if (moveCaretAcrossMarkdownEditorLink(native, element.current)) return
    const vertical = markdownEditorVerticalCaretOffset(native, element.current, current, selection?.start ?? 0)
    if (vertical !== null) {
      event.preventDefault()
      editor.setEditorSelection(vertical)
      return
    }
    if (mention) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (plugins.length) setSelected((active + (event.key === 'ArrowDown' ? 1 : plugins.length - 1)) % plugins.length)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && plugins.length) {
        event.preventDefault()
        apply(plugins[active])
        return
      }
      if (event.key === 'Escape') {
        // 只收起联想，不让外层把 Esc 当成取消编辑。
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      }
    }
    onKeyDown?.(event)
  }
  function paste(event: ClipboardEvent<HTMLDivElement>) {
    event.preventDefault()
    const current = latest.current,
      selection = editor.editorSelection() ?? { start: current.length, end: current.length },
      pasted = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
    close()
    update(current.slice(0, selection.start) + pasted + current.slice(selection.end), selection.start + pasted.length)
  }
  function copy(event: ClipboardEvent<HTMLDivElement>) {
    const selection = editor.editorSelection()
    if (!selection || selection.start === selection.end) return
    event.preventDefault()
    event.clipboardData.setData('text/plain', latest.current.slice(selection.start, selection.end))
  }
  /**
   * 编辑已发消息不能增删附件，拖进来的图一律忽略；文字只在落点插纯文字。
   * 从本编辑区拖出的选区落回来按「移动」处理，别处拖来的按「复制」插入；带文件的拖拽不拦，交给 Workspace 的整页拖放。
   */
  function drop(event: DragEvent<HTMLDivElement>) {
    const source = textDrag.current
    textDrag.current = null
    const action = resolveComposerDrop(event.dataTransfer, chatImageDrag.take(), { acceptImageAttachments: false })
    if (action.kind === 'files') return
    event.preventDefault()
    event.stopPropagation()
    if (action.kind !== 'text' || disabled) return
    const current = latest.current,
      offset = editor.editorOffsetAtPoint(event.clientX, event.clientY) ?? current.length,
      move = source ? planEditorTextMove(source, offset) : null
    // 拖回原选区内部或边上：什么都不变。
    if (source && !move) return
    const next = move ? applyEditorTextMove(current, move, action.text) : applyEditorTextInsert(current, offset, action.text)
    close()
    update(next.value, next.caret)
  }
  function resource(event: MouseEvent<HTMLDivElement>) {
    const anchor = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-resource-href]') : null
    if (!anchor) return false
    event.preventDefault()
    event.stopPropagation()
    if (event.button === 0 || event.button === 1) {
      linkTooltip.clear()
      void app.content.requestLink(anchor.dataset.resourceHref ?? '', cwd)
    }
    return true
  }
  return (
    <div ref={wrapper} className="relative">
      <div
        ref={element}
        contentEditable={!disabled}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline
        aria-label={t('chat.message.editMessage')}
        className={cn(
          'react-mention-editor chat-input-typography min-h-[56px] max-h-60 overflow-y-auto overscroll-contain whitespace-pre-wrap px-3.5 pt-3 pb-1 text-foreground outline-none',
          disabled && 'opacity-60',
        )}
        onInput={input}
        onKeyDown={keydown}
        onKeyUp={(event) => {
          if (!composing.current && !['ArrowUp', 'ArrowDown', 'Escape', 'Enter', 'Tab'].includes(event.key)) syncMention()
        }}
        onClick={(event) => {
          if (!resource(event)) syncMention()
        }}
        onAuxClick={resource}
        onPointerOver={linkTooltip.onPointerOver}
        onPointerOut={linkTooltip.onPointerOut}
        onFocus={linkTooltip.onFocus}
        onBlur={(event) => {
          linkTooltip.onBlur(event)
          // 焦点移进联想浮层（按下已阻止默认，通常不会）时不收起；离开整个编辑区才收。
          window.setTimeout(() => {
            if (!wrapper.current?.contains(document.activeElement)) close()
          }, 0)
        }}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={() => {
          composing.current = false
          // 输入法上屏后可能在 chip 边界里留下文字，等这一轮 DOM 更新落定再按序列化结果整理。
          queueMicrotask(input)
        }}
        onCopy={copy}
        onPaste={paste}
        onDragStart={() => {
          const selection = editor.editorSelection()
          textDrag.current = selection && selection.start !== selection.end ? selection : null
        }}
        onDragEnd={() => {
          textDrag.current = null
        }}
        onDrop={drop}
      />
      <EditorLinkTooltip link={linkTooltip.link} onClose={linkTooltip.clear} />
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
