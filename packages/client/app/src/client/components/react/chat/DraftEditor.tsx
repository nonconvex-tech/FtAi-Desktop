import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type MouseEvent } from 'react'
import { isolateHistory } from '@codemirror/commands'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import { EditorView, placeholder } from '@codemirror/view'
import { useApplication } from '@/composables/react/useApplication'
import { chatImageDrag, resolveComposerDrop } from '@/lib/chat-image-drag'
import { caretOnEdgeLine, draftEditing, draftText, followDraft } from '@/lib/draft-editor'
import { cn } from '@/lib/utils'
import type { InputActions } from '@/stores/react/input-actions'
import { EditorLinkTooltip, useEditorLinkTooltip } from './EditorLinkTooltip'

export interface DraftEditorHandle {
  /** 聚焦；给了位置就把光标放过去。 */
  focus(at?: number): void
  /** 把一段正文换成别的，光标停在后面；算用户的一步编辑，可以撤销。 */
  replace(from: number, to: number, text: string): void
  /** 在光标处插入，替换选中的文字。 */
  insert(text: string): void
  /** 光标在最上（最下）一个显示行，再按 ↑（↓）就出编辑区了。 */
  onEdgeLine(direction: 'up' | 'down'): boolean
}

interface DraftEditorProps {
  /** 正文属于哪份草稿：会话输入框，或正在编辑的消息。 */
  input: Pick<InputActions, 'draft' | 'onDraftChange' | 'setText'>
  sessionId: string
  label: string
  placeholder?: string
  /** 写在可编辑元素上的属性，例如联想浮层的无障碍状态。 */
  attributes?: Record<string, string>
  className?: string
  /** 正在提交，暂时不能改。 */
  disabled?: boolean
  /** 出现时要不要拿焦点；`unclaimed` 只在焦点没落在别处时拿。 */
  autoFocus?: 'always' | 'unclaimed'
  /** 点开相对路径链接时的基准目录。 */
  cwd?: string
  /** 返回 true 表示已处理；输入法组字时的按键不会到这里。 */
  onKeyDown?(event: KeyboardEvent): boolean
  /** 返回 true 表示自己处理这次粘贴。 */
  onPaste?(event: ClipboardEvent): boolean
  /** 该重新判断联想了：给出光标位置；选着文字、正在组字或失去焦点时是 null。 */
  onCaret?(position: number | null): void
}

/** 竖着走只是路过，不为此弹出联想。 */
const NOT_TYPING = new Set(['ArrowUp', 'ArrowDown', 'Escape', 'Enter', 'Tab'])
const settings = new Compartment()

function settingsOf({ label, placeholder: hint, attributes, disabled = false }: DraftEditorProps) {
  return [hint ? placeholder(hint) : [], EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled), EditorView.contentAttributes.of({ 'aria-label': label, ...attributes })]
}

/**
 * 正文编辑区，会话输入框与「编辑已发消息」共用。正文以草稿仓库为准：用户改了就写进去，仓库在别处变了这里跟上；
 * 打字只在编辑区与仓库之间走，不经过 React 渲染。
 */
export const DraftEditor = forwardRef<DraftEditorHandle, DraftEditorProps>(function DraftEditor(props, ref) {
  const { input, sessionId, className, cwd } = props
  const { content } = useApplication()
  const area = useRef<HTMLDivElement>(null), mount = useRef<HTMLDivElement>(null), view = useRef<EditorView | null>(null)
  // 编辑区重建（换了草稿，或开发模式下 React 重复挂载）时，原来有焦点就接着有
  const held = useRef(false)
  const latest = useRef(props)
  latest.current = props
  const linkTooltip = useEditorLinkTooltip(area)

  useLayoutEffect(() => {
    const text = () => input.draft(sessionId)?.draft ?? ''
    const caret = (at: EditorView) => {
      const { main } = at.state.selection
      latest.current.onCaret?.(main.empty && !at.compositionStarted ? main.head : null)
    }
    const behavior = [
      Prec.highest(EditorView.domEventHandlers({
        keydown: event => !event.isComposing && event.keyCode !== 229 && !!latest.current.onKeyDown?.(event),
        // 剪贴板里没有文字（例如只有图片）时什么都不做，免得把选中的文字清掉
        paste: event => !!latest.current.onPaste?.(event) || !event.clipboardData?.getData('text/plain'),
        // 文字由编辑区自己移动或插入；图片与文件归外层，不让编辑区把文件内容读进正文
        drop: event => !!event.dataTransfer && resolveComposerDrop(event.dataTransfer, chatImageDrag.peek(), { acceptImageAttachments: false }).kind !== 'text',
      })),
      EditorView.domEventObservers({
        keyup: (event, at) => { if (!NOT_TYPING.has(event.key)) caret(at) },
        click: (_, at) => caret(at),
        blur: () => latest.current.onCaret?.(null),
        compositionstart: () => latest.current.onCaret?.(null),
        // 上屏的文字这时还没读进来，等这一帧处理完
        compositionend: (_, at) => { requestAnimationFrame(() => { if (view.current === at) caret(at) }) },
      }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged) return
        const next = draftText(update.state)
        if (next === text()) return
        input.setText(sessionId, next)
        caret(update.view)
      }),
      draftEditing,
    ]
    const fresh = (doc: string) => EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [settings.of(settingsOf(latest.current)), behavior] })
    const created = new EditorView({ parent: mount.current!, state: fresh(text()) })
    view.current = created
    const { autoFocus } = latest.current
    if (held.current || autoFocus === 'always' || (autoFocus && document.activeElement === document.body)) created.focus()
    const stop = input.onDraftChange(() => followDraft(created, text(), fresh))
    return () => {
      stop()
      held.current = created.hasFocus
      view.current = null
      created.destroy()
    }
  }, [input, sessionId])

  const { label, placeholder: hint, disabled } = props, attributes = JSON.stringify(props.attributes)
  useLayoutEffect(() => {
    view.current?.dispatch({ effects: settings.reconfigure(settingsOf(latest.current)) })
  }, [label, hint, attributes, disabled])

  useImperativeHandle(ref, () => ({
    focus(at) {
      const current = view.current
      current?.focus()
      if (at !== undefined) current?.dispatch({ selection: { anchor: Math.min(at, current.state.doc.length) }, scrollIntoView: true })
    },
    replace(from, to, text) {
      const current = view.current
      current?.focus()
      current?.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true, userEvent: 'input.complete', annotations: isolateHistory.of('full') })
    },
    insert(text) {
      const current = view.current
      current?.focus()
      current?.dispatch(current.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input.paste' })
    },
    onEdgeLine: direction => !!view.current && caretOnEdgeLine(view.current, direction),
  }), [])

  function openLink(event: MouseEvent) {
    const link = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-resource-href]') : null
    if (!link) return
    event.preventDefault()
    event.stopPropagation()
    if (event.button !== 0 && event.button !== 1) return
    linkTooltip.clear()
    void content.requestLink(link.dataset.resourceHref ?? '', cwd)
  }
  return (
    <div
      ref={area}
      className="draft-editor chat-input-typography relative"
      onClick={openLink}
      onAuxClick={openLink}
      onPointerOver={linkTooltip.onPointerOver}
      onPointerOut={linkTooltip.onPointerOut}
      onFocus={linkTooltip.onFocus}
      onBlur={linkTooltip.onBlur}
    >
      <div ref={mount} className={cn('text-foreground', className)} />
      <EditorLinkTooltip link={linkTooltip.link} onClose={linkTooltip.clear} />
    </div>
  )
})
