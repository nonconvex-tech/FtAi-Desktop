import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { IconArrowUp, IconCheck, IconTrash } from '@tabler/icons-react'
import { isMessageChatReference } from '@/lib/chat-annotation'
import { annotationDockSide } from '@/lib/chat-quote-menu'
import { normalizeReferenceComment } from '@/lib/chat-reference'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button, IconButton } from '@ftai/design-system'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

interface Placement {
  left: number
  top: number
}
/** 常驻本地 Portal 与固定坐标：脱锚只改变位置和方向，不能重建评论编辑器或覆盖未保存输入。 */
export function AnnotationEditor({
  host,
  column,
  portal,
  sessionId,
  editing = false,
}: {
  host: RefObject<HTMLDivElement>
  column: RefObject<HTMLDivElement>
  portal: HTMLDivElement | null
  sessionId: string | null
  editing?: boolean
}) {
  const application = useApplication(), { workspace } = application, { t } = useCoreMessages()
  const composer = editing ? application.threads : application.composer
  const mainRequest = useStore(application.composer.store, state => state.annotationRequest)
  const editRequest = useStore(application.threads.store, state => state.annotationRequest)
  const mainReferences = useStore(workspace.drafts.store, state => sessionId ? state.drafts.get(sessionId)?.draftReferences : undefined)
  // 仅订阅编辑草稿的 references 数组引用：编辑框打字只改 draft.content，不唤醒 AnnotationEditor。
  const editReferences = useStore(application.threads.store, state => {
    if (!sessionId) return undefined
    const found = state.edits.get(sessionId) ?? [...state.edits.values()].find(item => item.targetId === sessionId)
    return found?.draft.references
  })
  const request = editing ? editRequest : mainRequest, references = editing ? editReferences : mainReferences
  const active = request?.sessionId === sessionId ? request : null,
    reference = active ? references?.find((item) => item.id === active.referenceId) : undefined
  const hasSelectionAnnotations = useMemo(
    () => !!references?.some(item => isMessageChatReference(item) && !!item.origin.selection),
    [references],
  )
  const card = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null),
    restore = useRef<HTMLElement | null>(null)
  const [draft, setDraft] = useState(''),
    [position, setPosition] = useState<Placement | null>(null),
    [command, setCommand] = useState(false)
  const activeRef = useRef(active)
  activeRef.current = active
  const positionRef = useRef(() => {})
  useLayoutEffect(() => {
    if (!active) return
    const scope = card.current
    // 先捕获触发器，再聚焦编辑框；不能在 passive effect 中把编辑框自身误记为返回目标。
    restore.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    return () => {
      if (
        !scope?.contains(document.activeElement) &&
        document.activeElement !== document.body
      )
        return
      const marker = [
        ...(host.current?.querySelectorAll<HTMLElement>(
          '[data-chat-annotation-marker]',
        ) ?? []),
      ].find((node) => node.dataset.chatAnnotationMarker === active.referenceId)
      const target = restore.current?.isConnected
        ? restore.current
        : marker && getComputedStyle(marker).visibility !== 'hidden'
          ? marker
          : host.current
      target?.focus({ preventScroll: true })
    }
  }, [active?.token, host])
  useEffect(() => {
    if (active && !reference) composer.closeAnnotation()
  }, [active, reference, composer])
  useEffect(() => {
    if (!active || !reference) {
      setPosition(null)
      return
    }
    setDraft(reference.comment ?? '')
    let frame = 0,
      attempts = 0
    function prepare() {
      if (!host.current || !active) return
      const marker = [
        ...host.current.querySelectorAll<HTMLElement>(
          '[data-chat-annotation-marker]',
        ),
      ].find(
        (element) =>
          element.dataset.chatAnnotationMarker === active.referenceId,
      )
      if (!marker && attempts++ < 3) {
        frame = requestAnimationFrame(prepare)
        return
      }
      if (marker && !active.quick)
        marker.scrollIntoView({ block: 'center', inline: 'nearest' })
      positionRef.current()
      input.current?.focus({ preventScroll: true })
    }
    frame = requestAnimationFrame(prepare)
    return () => {
      cancelAnimationFrame(frame)
    }
    // comment 保存不重置编辑中的临时输入；只有真正打开另一份请求才回填。
  }, [active?.token, composer, host])
  useEffect(() => () => {
    if (activeRef.current) composer.closeAnnotation()
  }, [composer, sessionId])
  const hasActive = !!active
  useLayoutEffect(() => {
    const element = host.current,
      content = column.current
    // 无带 selection 的批注且未打开批注编辑器时，零 observer、零滚动监听、零 querySelectorAll。
    if (!element || !content || (!hasSelectionAnnotations && !hasActive)) {
      positionRef.current = () => {}
      return
    }
    let frame = 0
    function close() {
      composer.closeAnnotation()
    }
    function markerFrom(target: EventTarget | null) {
      return target instanceof Element
        ? target.closest<HTMLElement>('[data-chat-annotation-marker]')
        : null
    }
    function toggle(event: Event) {
      const marker = markerFrom(event.target)
      if (!marker || !sessionId) return
      event.preventDefault()
      event.stopPropagation()
      const id = marker.dataset.chatAnnotationMarker!
      if (activeRef.current?.referenceId === id) {
        if (activeRef.current.quick) composer.expandAnnotation()
        else close()
      } else composer.editAnnotation(sessionId, id)
    }
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.key === 'Meta') setCommand(true)
      if (event.key === 'Escape' && activeRef.current) {
        event.preventDefault()
        close()
      } else if (
        (event.key === 'Enter' || event.key === ' ') &&
        markerFrom(event.target)
      )
        toggle(event)
    }
    function outside(event: PointerEvent) {
      if (
        markerFrom(event.target) ||
        (event.target instanceof Node && card.current?.contains(event.target))
      )
        return
      if (activeRef.current) close()
    }
    function place() {
      frame = 0
      if (!hasSelectionAnnotations) return
      const markers = [
        ...element!.querySelectorAll<HTMLElement>(
          '[data-chat-annotation-marker]',
        ),
      ]
      if (!markers.length) return
      const compositor = element!
          .closest('[data-chat-pane]')
          ?.querySelector<HTMLElement>('[data-composer]'),
        viewport = element!.getBoundingClientRect(),
        composerRect = compositor?.getBoundingClientRect() ?? viewport,
        bounds = content!.getBoundingClientRect()
      const highlightsById = new Map<string, HTMLElement[]>()
      for (const node of element!.querySelectorAll<HTMLElement>(
        '[data-chat-annotation-highlight]',
      )) {
        const highlightId = node.dataset.chatAnnotationHighlight
        if (!highlightId) continue
        const group = highlightsById.get(highlightId)
        if (group) group.push(node)
        else highlightsById.set(highlightId, [node])
      }
      for (const marker of markers) {
        const id = marker.dataset.chatAnnotationMarker,
          highlights = (id ? highlightsById.get(id) : undefined) ?? []
        const rects = highlights.flatMap((node) => [...node.getClientRects()]),
          dock = annotationDockSide(rects, composerRect, viewport.top)
        marker.classList.toggle(
          'chat-message-annotation-marker-composer-hidden',
          !!dock,
        )
        if (id !== activeRef.current?.referenceId || !card.current) continue
        const anchor = marker.getBoundingClientRect(),
          size = card.current.getBoundingClientRect(),
          left = Math.min(
            Math.max(anchor.left, bounds.left),
            Math.max(bounds.left, bounds.right - size.width),
          )
        const y =
          dock === 'top'
            ? viewport.top + 8
            : dock === 'bottom'
              ? composerRect.top - size.height - 8
              : anchor.bottom + 8
        const top = Math.max(
          viewport.top + 8,
          Math.min(y, composerRect.top - size.height - 8),
        )
        setPosition((previous) =>
          previous?.left === left && previous.top === top
            ? previous
            : { left, top },
        )
      }
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(place)
    }
    function compositorElement() {
      return element!
        .closest('[data-chat-pane]')
        ?.querySelector<HTMLElement>('[data-composer]')
    }
    let observer: MutationObserver | undefined
    let resize: ResizeObserver | undefined
    if (hasSelectionAnnotations) {
      observer = new MutationObserver(schedule)
      resize = new ResizeObserver(schedule)
      observer.observe(content, { childList: true, subtree: true })
      resize.observe(element)
      const composerEl = compositorElement()
      if (composerEl) resize.observe(composerEl)
      element.addEventListener('click', toggle)
      element.addEventListener('scroll', schedule, { passive: true })
      window.addEventListener('resize', schedule)
    }
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', outside)
    const up = () => setCommand(false)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', up)
    positionRef.current = place
    if (hasSelectionAnnotations) schedule()
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      resize?.disconnect()
      if (hasSelectionAnnotations) {
        element.removeEventListener('click', toggle)
        element.removeEventListener('scroll', schedule)
        window.removeEventListener('resize', schedule)
      }
      document.removeEventListener('keydown', key)
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', up)
    }
  }, [host, column, composer, sessionId, hasSelectionAnnotations, hasActive])
  useLayoutEffect(() => {
    positionRef.current()
    if (active) input.current?.focus({ preventScroll: true })
  }, [active?.token, active?.quick])
  useLayoutEffect(() => {
    const popup = card.current
    if (!popup || !active) return
    // React 的 wheel 监听为被动监听；这里需原生非被动监听，才能阻止页面滚动并把增量交还消息列表。
    function wheel(event: WheelEvent) {
      if (!event.deltaY) return
      const target = event.target
      if (
        target instanceof HTMLTextAreaElement &&
        (event.deltaY < 0
          ? target.scrollTop > 0
          : target.scrollTop + target.clientHeight < target.scrollHeight)
      )
        return
      event.preventDefault()
      if (host.current) host.current.scrollTop += event.deltaY
    }
    popup.addEventListener('wheel', wheel, { passive: false })
    return () => popup.removeEventListener('wheel', wheel)
  }, [active?.token, active?.quick, host])
  // 快捷档空输入不保存；编辑档没有改动时不保存（⌘↵ 也一样）。
  function save(submit = false) {
    if (!active || !reference || !sessionId || (active.quick ? !draft.trim() : !changed))
      return
    composer.commentReference(sessionId, reference.id, draft)
    composer.closeAnnotation()
    if (submit) composer.requestSubmit(sessionId)
  }
  const quick = !!active?.quick,
    changed =
      normalizeReferenceComment(draft) !==
      normalizeReferenceComment(reference?.comment ?? '')
  return (
    portal &&
    createPortal(
      <>
        {active && reference && (
          <div
            ref={card}
            data-annotation-comment-card
            data-comment-mode={quick ? 'quick' : 'edit'}
            className={
              'react-annotation-card animate-in fade-in-0 zoom-in-95 motion-reduce:animate-none ' +
              (quick ? 'w-72' : 'w-80')
            }
            style={{
              left: position?.left ?? 0,
              top: position?.top ?? 0,
              visibility: position ? 'visible' : 'hidden',
            }}
            role="dialog"
            aria-label={t('chat.quote.commentLabel')}
          >
            {quick ? (
              <div className="flex h-11 items-center gap-1.5 rounded-full border border-border bg-popover py-1 pl-1 pr-2 shadow-[var(--popover-shadow)]">
                <input
                  ref={(element) => {
                    input.current = element
                  }}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  aria-label={t('chat.quote.commentLabel')}
                  placeholder={t('chat.quote.commentPlaceholder')}
                  className="h-full min-w-0 flex-1 border-0 bg-transparent px-2.5 py-0 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:outline-none focus-visible:outline-none"
                  onKeyDown={(event) => {
                    // Shift+Enter 放过；Enter 保存，⌘↵ 保存并发送。
                    if (
                      event.nativeEvent.isComposing ||
                      event.nativeEvent.keyCode === 229 ||
                      event.key !== 'Enter' ||
                      event.shiftKey
                    )
                      return
                    event.preventDefault()
                    event.stopPropagation()
                    save(event.metaKey)
                  }}
                />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex shrink-0">
                      <IconButton
                        variant="primary"
                        size="xl"
                        className="size-7 shrink-0 bg-foreground text-background shadow-none hover:bg-foreground/90 hover:text-background active:bg-foreground/80"
                        disabled={!draft.trim()}
                        label={t(
                          command
                            ? 'chat.quote.sendCommentAction'
                            : 'chat.quote.saveCommentAction',
                        )}
                        onClick={(event) => save(command || event.metaKey)}
                       icon={command ? (
                          <IconArrowUp className="size-4" />
                        ) : (
                          <IconCheck className="size-4" />
                        )} />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top" align="end" className="flex items-center gap-3 text-xs">
                    <span className="flex items-center gap-2">
                      <span>{t('chat.quote.saveCommentAction')}</span>
                      <kbd className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">↵</kbd>
                    </span>
                    <span className="flex items-center gap-2">
                      <span>{t('chat.quote.sendCommentAction')}</span>
                      <kbd className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">⌘↵</kbd>
                    </span>
                  </TooltipContent>
                </Tooltip>
              </div>
            ) : (
              <div className="flex min-h-32 flex-col rounded-surface border border-border bg-popover shadow-[var(--popover-shadow)]">
                <textarea
                  ref={(element) => {
                    input.current = element
                  }}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  className="min-h-20 w-full flex-1 resize-none border-0 bg-transparent px-4 pb-2 pt-4 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:outline-none focus-visible:outline-none"
                  aria-label={t('chat.quote.commentLabel')}
                  placeholder={t('chat.quote.commentPlaceholder')}
                  onKeyDown={(event) => {
                    if (
                      !event.nativeEvent.isComposing &&
                      event.metaKey &&
                      event.key === 'Enter'
                    ) {
                      event.preventDefault()
                      save()
                    }
                  }}
                />
                <div className="mt-auto flex items-center justify-between gap-2 px-3 pb-3">
                  <IconButton
                    size="xs"
                    variant="ghost"
                    className="text-foreground hover:bg-transparent hover:text-foreground active:bg-transparent"
                    label={t('chat.quote.deleteAnnotation')}
                    onClick={() => {
                      if (sessionId)
                        composer.removeReferences(sessionId, [reference.id])
                      composer.closeAnnotation()
                    }}
                    icon={<IconTrash className="size-4" />}
                  />
                  <div className="flex items-center gap-2">
                    <Button
                      size="md"
                      variant="outline"
                      className="h-7 px-3"
                      onClick={() => composer.closeAnnotation()}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="primary"
                      size="md"
                      className="h-7 bg-foreground px-3 text-background shadow-none hover:bg-foreground/90 hover:text-background active:bg-foreground/80"
                      disabled={!changed}
                      onClick={() => save()}
                    >
                      {t('common.save')}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </>,
      portal,
    )
  )
}
