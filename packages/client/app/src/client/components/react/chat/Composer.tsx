import { onRemoteDevice } from '@/lib/session-location'
import { useRemoteUnsupported } from '@/composables/react/useRemoteDevice'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { useStore } from 'zustand'
import {
  IconArrowsDiagonalMinimize2,
  IconFolder,
  IconMessage,
  IconPlug,
  IconPuzzle,
  IconSparkles,
  IconTarget,
  IconTool,
} from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useComposerSuggestions } from '@/composables/react/useComposerSuggestions'
import { useEscapeStop } from '@/composables/react/useEscapeStop'
import {
  createComposerEditor,
  insertEditorLines,
  serializedCaretOffset,
  syncEditorEmptyState,
} from '@/lib/composer-editor'
import {
  markdownEditorBoundaryText,
  markdownEditorLinkDeletion,
  markdownEditorVerticalCaretOffset,
  moveCaretAcrossMarkdownEditorLink,
  parseMarkdownEditorTokens,
} from '@/lib/markdown-links'
import { resolveSessionWorkspace } from '@/lib/workspace'
import {
  chatImageDrag,
  isChatImageDragOver,
  resolveComposerDrop,
} from '@/lib/chat-image-drag'
import {
  applyEditorTextInsert,
  applyEditorTextMove,
  planEditorTextMove,
} from '@/lib/composer-text-move'
import { highlightMatches } from '@/lib/text-highlight'
import { skillScopeKey } from '@/lib/skill-presentation'
import type { ChatSkill, Session } from '@/types'
import type { SuggestionItem } from '@/composables/react/useComposerSuggestions'
import { ComposerCard } from './ComposerCard'
import { ProjectPicker } from '../sidebar/ProjectPicker'
import { FileTypeIcon } from '../panels/FileTypeIcon'
import { Badge } from '../ui/Badge'
import { WorktreeRecovery } from '../panels/Worktrees'
import { ComposerToolbar, type ComposerMenu, type ComposerToolbarSession } from './ComposerToolbar'
import { DraftChips } from './DraftChips'
import { EditorLinkTooltip, useEditorLinkTooltip } from './EditorLinkTooltip'
import { SuggestionTooltip } from './SuggestionTooltip'
import { useChatFeatures } from './context'
import { SendStatus, WorktreeRestoreCard } from './SendControls'
import { InteractionOverlay } from './InteractionOverlay'
import { McpStatusPanel } from './McpStatusPanel'

/** 标识符样式的标题（如 fund-net-values）用等宽字体，一眼区分接口 id 与中文接口名。 */
const IDENTIFIER_LABEL = /^[A-Za-z0-9_.:/-]+$/
const COMMAND_ICONS: Record<string, typeof IconTool> = {
  goal: IconTarget,
  compact: IconArrowsDiagonalMinimize2,
  mcp: IconPlug,
}
const motionAllowed = () =>
  typeof window.matchMedia === 'function' &&
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches

const MemoDraftChips = memo(DraftChips)

/** 联想浮层里的分组标题。 */
function SuggestionGroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground">{children}</div>
}

/** contenteditable 的子树只由共享 DOM 适配写入；React 不参与子节点协调，避免重绘打断输入法和撤销栈。 */
export function Composer({ session, globalKeyboardNavigation = true }: { session: Session; globalKeyboardNavigation?: boolean }) {
  const application = useApplication(),
    { workspace, composer, foundation } = application,
    { t } = useCoreMessages()
  const escStopArmed = useEscapeStop(application, session.id, globalKeyboardNavigation)
  const draftGoal = useStore(workspace.drafts.store, (state) => state.drafts.get(session.id)?.draftGoal)
  const cwd = useStore(workspace.store, (state) => resolveSessionWorkspace(session, [...state.projects]).cwd)
  const focusToken = useStore(application.threads.store, (state) =>
    state.focusRequest?.sessionId === session.id ? state.focusRequest.token : null,
  )
  const element = useRef<HTMLDivElement>(null),
    card = useRef<HTMLDivElement>(null),
    panel = useRef<HTMLDivElement>(null),
    alive = useRef(true),
    composing = useRef(false),
    frames = useRef<number[]>([])
  const history = useRef<{
      index: number
      text: string
      skills: ChatSkill[]
    } | null>(null),
    textDrag = useRef<{ start: number; end: number } | null>(null)
  const [menu, setMenu] = useState<ComposerMenu>(null),
    [mcp, setMcp] = useState(false),
    [drop, setDrop] = useState(false)
  // 有待审批或模型提问时交互卡片替换输入框卡片（二选一），浮层与 MCP 面板一并让位。
  const interacting = useStore(application.interactions.store, (state) =>
    state.requests.some((item) => item.sessionId === session.id),
  )
  const restorePrompted = useStore(application.sending.store, (state) =>
    !!state.sessions.get(session.id)?.restorePrompted,
  )
  const settingUpWorktree = useStore(application.workspace.store, (state) =>
    state.settingUpWorktreeIds.has(session.id),
  )
  // 输入框内资源链接的网址提示，以卡片为定位参照。
  const linkTooltip = useEditorLinkTooltip(card)
  // Esc 提示收起时先播完退场动画再卸载；减少动态效果时没有 animationend，直接卸载。
  const [hintMounted, setHintMounted] = useState(escStopArmed)
  useEffect(() => {
    if (escStopArmed) setHintMounted(true)
    else if (!motionAllowed()) setHintMounted(false)
  }, [escStopArmed])
  const editor = useMemo(
    () =>
      createComposerEditor(
        () => element.current,
        () => workspace.drafts.get(session.id).draft ?? '',
      ),
    [workspace, session.id],
  )
  useEffect(() => {
    if (focusToken !== null && application.threads.consumeFocus(focusToken))
      editor.focusEditorAt(workspace.drafts.get(session.id).draft?.length ?? 0)
  }, [application.threads, editor, focusToken, session.id, workspace])
  const features = useChatFeatures(), unsupported = useRemoteUnsupported(session)
  const openMcp = useCallback(() => setMcp(true), [])
  // 远程设备上的会话不在本机列目录、搜文件、读 Skill：路径是那台设备上的（lib/session-location.ts）
  const suggestions = useComposerSuggestions(
      session,
      onRemoteDevice(session) ? '' : cwd,
      editor,
      !!menu || mcp,
      openMcp,
      features,
    ),
    listId = useId()
  // 正文和 token 估算由各自的组件订阅，菜单只在实际工具栏数据变化时更新。
  const toolbarSession = useMemo<ComposerToolbarSession>(() => ({
    id: session.id, pending: session.pending, ephemeralKind: session.ephemeralKind,
    selectedProviderName: session.selectedProviderName, selectedModel: session.selectedModel,
    reasoningEffort: session.reasoningEffort, permissionMode: session.permissionMode,
    webSearchEnabled: session.webSearchEnabled, dataSourceSelections: session.dataSourceSelections, draftGoal,
    ...(session.device === undefined ? {} : { device: session.device }),
    ...(session.agentPreset === undefined ? {} : { agentPreset: session.agentPreset }),
  }), [session.id, session.pending, session.ephemeralKind, session.selectedProviderName, session.selectedModel, session.reasoningEffort, session.permissionMode, session.webSearchEnabled, session.dataSourceSelections, draftGoal, session.device, session.agentPreset])
  const changeMenu = useCallback((value: ComposerMenu) => {
    suggestions.close(); setMenu(value); setMcp(false)
  }, [suggestions.close])
  const preparing = useStore(application.sending.gate.store, state => state.sessions.has(session.id))
  // contenteditable 由 DOM 适配直接同步，不把每次打字的正文变更接进 Composer 的 React 渲染周期。
  useLayoutEffect(() => {
    const syncDraft = () => editor.sync(workspace.drafts.get(session.id).draft ?? '')
    syncDraft()
    return workspace.drafts.store.subscribe(syncDraft)
  }, [editor, workspace, session.id])
  // 交互卡片收起后输入框卡片重新挂载，编辑区是新的空节点，要按当前草稿重画一次。
  // 卡片弹出时可能正在组字，旧节点连同它的 compositionend 一起没了，不复位的话回车会一直被当成输入法按键。
  useLayoutEffect(() => {
    if (interacting) return
    composing.current = false
    editor.renderEditor(workspace.drafts.get(session.id).draft ?? '')
  }, [editor, workspace, session.id, interacting])
  useEffect(() => {
    alive.current = true
    const end = () => {
      textDrag.current = null
      setDrop(false)
    }
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    return () => {
      alive.current = false
      window.removeEventListener('dragend', end)
      window.removeEventListener('drop', end)
      frames.current.forEach(cancelAnimationFrame)
    }
  }, [])
  useEffect(() => {
    if (suggestions.open)
      panel.current
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView({ block: 'nearest' })
  }, [suggestions.open, suggestions.selected, suggestions.items.length])
  function schedule(task: () => void) {
    frames.current.push(
      requestAnimationFrame(() => {
        if (alive.current) task()
      }),
    )
  }
  // 粘贴、选择与拖入图片的附件提示走 page 模式。
  const errorNotice = useCallback((error: unknown) => {
    if (alive.current)
      foundation.notices.showNotice(
        'error',
        t(
          String(error).includes('attachment_invalid_reference')
            ? 'chat.attachments.invalidReference'
            : 'chat.attachments.addFailed',
        ),
        { page: true },
      )
  }, [foundation, t])
  const attachmentResult = useCallback((notice: string | null) => {
    if (notice && alive.current) foundation.notices.showNotice('error', notice, { page: true })
  }, [foundation])
  const chooseAttachments = useCallback(() => {
    void composer.chooseAttachments(session.id).then(attachmentResult).catch(errorNotice)
  }, [composer, session.id, attachmentResult, errorNotice])
  function changed(value: string, caret?: number) {
    composer.setText(session.id, value)
    history.current = null
    if (caret !== undefined) editor.focusEditorAt(caret)
  }
  function onInput() {
    const node = element.current
    if (!node) return
    const selection = editor.editorSelection(),
      value = editor.serializeEditor(),
      dirtyBlock = !!node.querySelector('div,p'),
      dirtyBoundary = [
        ...node.querySelectorAll<HTMLElement>('[data-editor-boundary]'),
      ].some((boundary) => !!markdownEditorBoundaryText(boundary))
    const caret = dirtyBlock ? serializedCaretOffset(node) : selection?.start
    editor.markEditorValue(value)
    syncEditorEmptyState(node, value)
    changed(value)
    if (
      !composing.current &&
      (dirtyBlock ||
        dirtyBoundary ||
        parseMarkdownEditorTokens(value).filter(
          (token) => token.type !== 'text',
        ).length > node.querySelectorAll('[data-editor-token]').length)
    ) {
      editor.renderEditor(value)
      if (caret !== undefined && caret !== null)
        editor.setEditorSelection(caret)
    }
    if (!composing.current) suggestions.sync()
  }
  function navigateHistory(
    direction: 'up' | 'down',
    event: KeyboardEvent<HTMLDivElement>,
  ) {
    // 组合键（如 Shift+↑ 扩选、Cmd/Option+↑ 跳转）保留浏览器原生行为，不触发历史回溯。
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return
    const value = workspace.drafts.get(session.id).draft ?? '',
      selection = editor.editorSelection()
    if (!selection || selection.start !== selection.end) return
    const list = workspace.drafts.get(session.id).promptHistory ?? []
    if (direction === 'up') {
      if (
        !list.length ||
        !editor.isCaretAtVisualEdge('up', value, selection.start)
      )
        return
      event.preventDefault()
      if (!history.current)
        history.current = {
          index: 0,
          text: value,
          skills: structuredClone(
            workspace.drafts.get(session.id).draftSkills ?? [],
          ),
        }
      else
        history.current.index = Math.min(
          history.current.index + 1,
          list.length - 1,
        )
      const caret = composer.restoreHistory(
        session.id,
        list[history.current.index],
        composer.store.getState().skills.get(session.id)?.items ?? [],
      )
      editor.focusEditorAt(caret)
    } else if (
      history.current &&
      editor.isCaretAtVisualEdge('down', value, selection.start)
    ) {
      event.preventDefault()
      const navigation = history.current
      if (navigation.index > 0) {
        navigation.index--
        editor.focusEditorAt(
          composer.restoreHistory(
            session.id,
            list[navigation.index],
            composer.store.getState().skills.get(session.id)?.items ?? [],
          ),
        )
      } else {
        composer.setText(session.id, navigation.text, navigation.skills)
        history.current = null
        editor.focusEditorAt(navigation.text.length)
      }
    }
  }
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    const native = event.nativeEvent
    if (composing.current || native.isComposing || native.keyCode === 229)
      return
    const value = workspace.drafts.get(session.id).draft ?? '',
      selection = editor.editorSelection()
    const deletion = markdownEditorLinkDeletion(
      native,
      element.current,
      value,
      selection?.start ?? 0,
    )
    if (deletion) {
      event.preventDefault()
      changed(
        value.slice(0, deletion.start) + value.slice(deletion.end),
        deletion.start,
      )
      suggestions.close()
      return
    }
    if (moveCaretAcrossMarkdownEditorLink(native, element.current)) return
    const vertical = markdownEditorVerticalCaretOffset(
      native,
      element.current,
      value,
      selection?.start ?? 0,
    )
    if (vertical !== null) {
      event.preventDefault()
      editor.setEditorSelection(vertical)
      return
    }
    if (suggestions.keydown(native)) return
    if (event.key === 'Escape' && mcp) {
      event.preventDefault()
      setMcp(false)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      composer.requestSubmit(session.id)
      return
    }
    if (event.key === 'ArrowUp') navigateHistory('up', event)
    else if (event.key === 'ArrowDown') navigateHistory('down', event)
  }
  function copy(event: ClipboardEvent<HTMLDivElement>, cut = false) {
    const selection = editor.editorSelection(),
      value = workspace.drafts.get(session.id).draft ?? ''
    if (!selection || selection.start === selection.end) return
    event.preventDefault()
    event.clipboardData.setData(
      'text/plain',
      value.slice(selection.start, selection.end),
    )
    if (cut) {
      if (document.execCommand('delete')) onInput()
      else
        changed(
          value.slice(0, selection.start) + value.slice(selection.end),
          selection.start,
        )
      suggestions.close()
    }
  }
  async function paste(event: ClipboardEvent<HTMLDivElement>) {
    event.preventDefault()
    const value = workspace.drafts.get(session.id).draft ?? '',
      selection = editor.editorSelection() ?? {
        start: value.length,
        end: value.length,
      },
      plain = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'),
      clipboardFiles = [...event.clipboardData.files],
      // 旧版远程被控端不支持附件时提示原因，文字照常粘贴
      refused = unsupported('attachments'),
      files = refused === null ? clipboardFiles : []
    if (refused !== null && clipboardFiles.length) application.foundation.notices.showNotice('error', refused)
    try {
      const result = await composer.clipboardAttachments(session.id, files)
      if (result.handled) {
        attachmentResult(result.notice)
        return
      }
      // 剪贴板检查期间可能切会话或继续输入；迟到的文本不能覆盖新的编辑内容。
      if (
        !alive.current ||
        !application.isSessionVisible(session.id) ||
        (workspace.drafts.get(session.id).draft ?? '') !== value
      )
        return
      element.current?.focus({ preventScroll: true })
      editor.setEditorRange(selection.start, selection.end)
      if (plain && insertEditorLines(plain)) onInput()
      else if (plain)
        changed(
          value.slice(0, selection.start) + plain + value.slice(selection.end),
          selection.start + plain.length,
        )
      suggestions.close()
    } catch (error) {
      errorNotice(error)
    }
  }
  const acceptImageAttachments = unsupported('attachments') === null
  // 只有对话里的图才把整张卡片标成落点；Finder 文件交给 Workspace 的整页拖放遮罩与落盘。
  function dragOver(event: DragEvent<HTMLDivElement>) {
    if (
      !isChatImageDragOver(event.dataTransfer.types, chatImageDrag.peek(), {
        acceptImageAttachments,
      })
    ) {
      setDrop(false)
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setDrop(true)
  }
  function dropped(event: DragEvent<HTMLDivElement>) {
    setDrop(false)
    const action = resolveComposerDrop(
        event.dataTransfer,
        chatImageDrag.take(),
        { acceptImageAttachments },
      ),
      source = textDrag.current
    textDrag.current = null
    // 文件不拦截，让事件冒泡到 Workspace，由它收起遮罩并加成附件。
    if (action.kind === 'files') return
    event.preventDefault()
    event.stopPropagation()
    if (action.kind === 'image') {
      void composer
        .addImage(session.id, action.source)
        .then(attachmentResult)
        .catch(errorNotice)
      return
    }
    if (
      action.kind !== 'text' ||
      !(event.target instanceof Node) ||
      !element.current?.contains(event.target)
    )
      return
    const value = workspace.drafts.get(session.id).draft ?? '',
      offset =
        editor.editorOffsetAtPoint(event.clientX, event.clientY) ??
        value.length,
      move = source ? planEditorTextMove(source, offset) : null
    if (source && !move) return
    element.current.focus({ preventScroll: true })
    let inserted = true
    if (move) {
      editor.setEditorRange(move.deleteStart, move.deleteEnd)
      inserted = document.execCommand('delete')
    }
    const target = move?.insertAt ?? offset
    editor.setEditorRange(target, target)
    if (inserted && insertEditorLines(action.text)) onInput()
    else {
      const next = move
        ? applyEditorTextMove(value, move, action.text)
        : applyEditorTextInsert(value, offset, action.text)
      changed(next.value, next.caret)
    }
    suggestions.close()
  }
  function resource(event: React.MouseEvent) {
    const anchor =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-resource-href]')
        : null
    if (!anchor) return
    event.preventDefault()
    event.stopPropagation()
    if (event.button === 0 || event.button === 1) {
      linkTooltip.clear()
      void application.content.requestLink(
        anchor.dataset.resourceHref ?? '',
        cwd,
      )
    }
  }
  // 工作树交接阻塞或待恢复时，占位文字提示先恢复再继续；工作树设置中或创建失败待重试时提示等待。
  const placeholder = session.worktree?.handoff?.failure
    ? 'worktree.handoff.recoveryRequiredPlaceholder'
    : restorePrompted
      ? 'worktree.restoreRequiredPlaceholder'
      : settingUpWorktree || session.worktreeCreationFailure
        ? 'worktree.setupPendingPlaceholder'
        : 'chat.composer.inputPlaceholder'
  const query = suggestions.query,
    pathItems = suggestions.items.filter((item) => item.kind === 'path').length,
    dataItems = suggestions.items.filter((item) =>
      ['source', 'category', 'item'].includes(item.kind),
    ).length
  function label(item: SuggestionItem, className: string) {
    return (
      <span data-suggestion-truncate="" className={className}>
        {item.highlight
          ? highlightMatches(item.label, query).map((part, index) => (
              <span key={index} className={part.match ? 'text-primary' : undefined}>
                {part.text}
              </span>
            ))
          : item.label}
      </span>
    )
  }
  function row(item: SuggestionItem) {
    if (item.kind === 'source' || item.kind === 'category' || item.kind === 'item')
      // 数据行不用图标而用「接口 / 分类 / 数据源」药丸标出层级，辅助文字紧跟标题而不靠右。
      return (
        <>
          <Badge tone={item.kind === 'item' ? 'info' : 'neutral'} className="min-w-9 justify-center">
            {t('chat.composer.dataMentionKind.' + item.kind)}
          </Badge>
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            {label(
              item,
              'min-w-0 shrink truncate text-xs font-medium' +
                (IDENTIFIER_LABEL.test(item.label) ? ' font-mono' : ''),
            )}
            <span
              data-suggestion-truncate=""
              className="react-composer-suggestion-description min-w-0 flex-1 truncate text-xs"
            >
              {item.description}
            </span>
          </span>
        </>
      )
    const Icon =
      item.kind === 'skill'
        ? IconSparkles
        : item.kind === 'pack'
          ? IconPuzzle
          : item.kind === 'session'
            ? IconMessage
            : item.kind === 'path'
              ? IconFolder
              : COMMAND_ICONS[item.id] ?? IconTool
    return (
      <>
        <span className="react-composer-suggestion-icon" aria-hidden="true">
          {item.kind === 'path' && !item.directory ? (
            <FileTypeIcon name={item.path ?? item.label} />
          ) : (
            <Icon className="size-3.5" />
          )}
        </span>
        {item.kind === 'session' || item.kind === 'path' ? (
          label(item, 'min-w-0 flex-1 truncate text-xs font-medium')
        ) : (
          <span className="flex min-w-0 flex-1 items-baseline gap-3">
            {label(item, 'min-w-0 flex-1 truncate text-xs font-medium')}
            <span
              data-suggestion-truncate=""
              className="react-composer-suggestion-description min-w-0 flex-1 truncate text-right text-xs"
            >
              {item.description}
            </span>
          </span>
        )}
        {item.kind === 'pack' && (
          <span className="react-composer-suggestion-name text-xs">@{item.badge}</span>
        )}
        {item.kind === 'skill' && (
          <Badge>{t(skillScopeKey(item.scope))}</Badge>
        )}
      </>
    )
  }
  return (
    <div
      data-composer
      className="react-chat-content react-composer relative shrink-0 py-3"
    >
      {(escStopArmed || hintMounted) && (
        <div
          data-escape-stop-hint
          data-state={escStopArmed ? 'open' : 'closed'}
          role="status"
          aria-live="polite"
          className="react-esc-stop-hint"
          onAnimationEnd={() => {
            if (!escStopArmed) setHintMounted(false)
          }}
        >
          {t('chat.view.escToStop')}
        </div>
      )}
      <div className="react-composer-shell">
        {/* 还原卡与交接恢复卡排在输入区最前，联想浮层、交互卡片出现时照常显示；侧聊不显示。 */}
        {!session.ephemeralKind && (
          <>
            <WorktreeRestoreCard sessionId={session.id} />
            <WorktreeRecovery sessionId={session.id} />
          </>
        )}
        {/* 状态条（含无模型提示等，mx-4）叠在项目栏（0.8125rem）之上，项目栏紧贴输入框，保持自上而下的语义层级与阶梯宽度。 */}
        <SendStatus sessionId={session.id} hidden={suggestions.open || mcp || menu === 'add'} onViewMcp={openMcp} />
        <ProjectPicker sessionId={session.id} />
        <div className="react-composer-occlusion">
          {interacting ? (
            <InteractionOverlay sessionId={session.id} globalKeyboardNavigation={globalKeyboardNavigation} />
          ) : (
            <ComposerCard
              ref={card}
              data-image-drop-active={drop || undefined}
              onDragEnter={dragOver}
              onDragOver={dragOver}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                  setDrop(false)
              }}
              onDrop={dropped}
            >
              <MemoDraftChips session={session} cwd={cwd ?? undefined} />
              <div
                ref={element}
                contentEditable={!preparing}
                aria-readonly={preparing}
                suppressContentEditableWarning
                data-composer-editor
                role="textbox"
                aria-multiline
                aria-label={t('chat.composer.inputLabel')}
                aria-autocomplete="list"
                aria-expanded={suggestions.open}
                aria-controls={suggestions.open ? listId : undefined}
                aria-activedescendant={
                  suggestions.open && suggestions.items.length
                    ? `${listId}-${suggestions.selected}`
                    : undefined
                }
                data-placeholder={t(placeholder)}
                className="plugin-composer-editor chat-input-typography relative block max-h-[25dvh] min-h-15 w-full overflow-y-auto overscroll-contain border-0 bg-transparent px-3 pb-1 pt-3 text-foreground focus:outline-none"
                onInput={onInput}
                onKeyDown={keydown}
                onKeyUp={(event) => {
                  if (
                    !composing.current &&
                    !['ArrowUp', 'ArrowDown', 'Escape', 'Enter', 'Tab'].includes(
                      event.key,
                    )
                  )
                    suggestions.sync()
                }}
                onClick={(event) => {
                  resource(event)
                  if (!event.defaultPrevented) suggestions.sync()
                }}
                onAuxClick={resource}
                onPointerOver={linkTooltip.onPointerOver}
                onPointerOut={linkTooltip.onPointerOut}
                onFocus={linkTooltip.onFocus}
                onCompositionStart={() => {
                  composing.current = true
                  suggestions.close()
                }}
                onCompositionEnd={() => {
                  composing.current = false
                  schedule(onInput)
                }}
                onCopy={(event) => copy(event)}
                onCut={(event) => copy(event, true)}
                onPaste={paste}
                onDragStart={() => {
                  textDrag.current = editor.editorSelection()
                }}
                onBlur={(event) => {
                  linkTooltip.onBlur(event)
                  if (!composing.current) suggestions.close()
                }}
              />
              <EditorLinkTooltip link={linkTooltip.link} onClose={linkTooltip.clear} />
              <ComposerToolbar session={toolbarSession} menu={menu} setMenu={changeMenu} attach={chooseAttachments} />
            </ComposerCard>
          )}
        </div>
        {!interacting && suggestions.open && (
          <div
            id={listId}
            ref={panel}
            className="react-composer-suggestions glass-panel"
            role="listbox"
            aria-label={t(
              suggestions.kind === 'slash'
                ? 'chat.composer.slashMenu'
                : 'chat.composer.mentionMenu',
            )}
            // 按下不夺走编辑器焦点，点击候选时浮层不会因编辑器失焦先关掉。
            onMouseDown={(event) => event.preventDefault()}
          >
            {suggestions.items.map((item, index) => {
              const active = suggestions.selected === index
              const button = (
                <button
                  type="button"
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={active}
                  data-active={active || undefined}
                  className="react-composer-suggestion"
                  title={item.path}
                  onMouseEnter={() => suggestions.setSelected(index)}
                  onClick={() => item.apply()}
                >
                  {row(item)}
                </button>
              )
              const dataItem = item.kind === 'source' || item.kind === 'category' || item.kind === 'item'
              return (
                <Fragment key={item.kind + ':' + item.id}>
                  {item.group &&
                    suggestions.items[index - 1]?.group !== item.group && (
                      <SuggestionGroupLabel>{item.group}</SuggestionGroupLabel>
                    )}
                  {item.kind === 'path' ? (
                    button
                  ) : (
                    <SuggestionTooltip
                      label={item.label}
                      description={item.description || undefined}
                      badge={item.kind === 'pack' && item.badge ? `@${item.badge}` : undefined}
                      monoLabel={dataItem && IDENTIFIER_LABEL.test(item.label)}
                      align={item.kind === 'session' || dataItem ? 'start' : 'end'}
                      active={active}
                    >
                      {button}
                    </SuggestionTooltip>
                  )}
                </Fragment>
              )
            })}
            {suggestions.kind === 'slash' ? (
              !suggestions.items.length && (
                <div className="react-composer-suggestion-empty">
                  {t(
                    suggestions.skillsLoading
                      ? 'chat.composer.loadingSkills'
                      : suggestions.skillsFailed
                        ? 'chat.composer.skillsUnavailable'
                        : 'chat.composer.noMatchingCommandsOrSkills',
                  )}
                </div>
              )
            ) : (
              <>
                {/* 会话有工作目录时文件分节始终在：没有候选也留标题和状态行。 */}
                {!!cwd && !pathItems && (
                  <SuggestionGroupLabel>{t('chat.composer.mentionPaths')}</SuggestionGroupLabel>
                )}
                {!!cwd && (suggestions.pathsLoading || suggestions.pathsFailed || !pathItems) && (
                  <div className="react-composer-suggestion-empty" role="status" aria-live="polite">
                    {t(
                      suggestions.pathsLoading
                        ? 'chat.composer.mentionPathsLoading'
                        : suggestions.pathsFailed
                          ? 'chat.composer.mentionPathsFailed'
                          : 'chat.composer.mentionPathsEmpty',
                    )}
                  </div>
                )}
                {suggestions.pluginsLoading && !dataItems ? (
                  <div className="react-composer-suggestion-empty">
                    {t('chat.composer.loadingPlugins')}
                  </div>
                ) : (
                  !suggestions.items.length && !cwd && (
                    <div className="react-composer-suggestion-empty">
                      {t('chat.composer.noMatchingPlugins')}
                    </div>
                  )
                )}
              </>
            )}
          </div>
        )}
        {!interacting && mcp && !suggestions.open && (
          <McpStatusPanel onClose={() => setMcp(false)} />
        )}
      </div>
    </div>
  )
}
