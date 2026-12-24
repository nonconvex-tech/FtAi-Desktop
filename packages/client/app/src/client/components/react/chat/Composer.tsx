import { onRemoteDevice } from '@/lib/session-location'
import { useRemoteUnsupported } from '@/composables/react/useRemoteDevice'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSuggestions } from '@/composables/react/useSuggestions'
import { useEscapeStop } from '@/composables/react/useEscapeStop'
import { useSubmitStatus } from '@/composables/react/useSubmitStatus'
import type { SubmitStatus } from '@/stores/react/submit-status'
import { resolveSessionWorkspace } from '@/lib/workspace'
import {
  chatImageDrag,
  isChatImageDragOver,
  resolveComposerDrop,
} from '@/lib/chat-image-drag'
import type { Session } from '@/types'
import { ComposerCard } from './ComposerCard'
import { ProjectPicker } from '../sidebar/ProjectPicker'
import { WorktreeRecovery } from '../panels/Worktrees'
import { ComposerToolbar, type ComposerMenu, type ComposerToolbarSession } from './ComposerToolbar'
import { DraftChips } from './DraftChips'
import { DraftEditor, type DraftEditorHandle } from './DraftEditor'
import { InputPopup } from './InputPopup'
import { MentionMenu } from './MentionMenu'
import { SlashMenu } from './SlashMenu'
import { SendStatus, WorktreeRestoreCard } from './SendControls'
import { InteractionOverlay } from './InteractionOverlay'
import { McpStatusPanel } from './McpStatusPanel'

const MENUS = ['slash', 'mention'] as const
/** 工作树挡着发送时，占位文字提示先恢复、还原，或等它设置好。 */
const BLOCKED_PLACEHOLDERS: Partial<Record<SubmitStatus, string>> = {
  worktreeRecovery: 'worktree.handoff.recoveryRequiredPlaceholder',
  worktreeRestore: 'worktree.restoreRequiredPlaceholder',
  worktreeFailed: 'worktree.setupPendingPlaceholder',
  worktreeSetup: 'worktree.setupPendingPlaceholder',
}
const motionAllowed = () =>
  typeof window.matchMedia === 'function' &&
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches

const MemoDraftChips = memo(DraftChips)

/** 会话输入框：正文编辑区、芯片、工具条与上方的状态、联想和交互卡片。 */
export function Composer({ session, globalKeyboardNavigation = true }: { session: Session; globalKeyboardNavigation?: boolean }) {
  const application = useApplication(),
    { workspace, composer, foundation, hostCommands } = application,
    { t } = useCoreMessages()
  const escStopArmed = useEscapeStop(application, session.id, globalKeyboardNavigation)
  const draftGoal = useStore(workspace.drafts.store, (state) => state.drafts.get(session.id)?.draftGoal)
  const cwd = useStore(workspace.store, (state) => resolveSessionWorkspace(session, [...state.projects]).cwd)
  const focusToken = useStore(application.threads.store, (state) =>
    state.focusRequest?.sessionId === session.id ? state.focusRequest.token : null,
  )
  const editor = useRef<DraftEditorHandle>(null),
    shell = useRef<HTMLDivElement>(null),
    alive = useRef(true)
  const [menu, setMenu] = useState<ComposerMenu>(null),
    [mcp, setMcp] = useState(false),
    [drop, setDrop] = useState(false)
  // 有待审批或模型提问时交互卡片替换输入框卡片（二选一），浮层与 MCP 面板一并让位。
  const interacting = useStore(application.interactions.store, (state) =>
    state.requests.some((item) => item.sessionId === session.id),
  )
  const submitStatus = useSubmitStatus(session.id)
  // Esc 提示收起时先播完退场动画再卸载；减少动态效果时没有 animationend，直接卸载。
  const [hintMounted, setHintMounted] = useState(escStopArmed)
  useEffect(() => {
    if (escStopArmed) setHintMounted(true)
    else if (!motionAllowed()) setHintMounted(false)
  }, [escStopArmed])
  useEffect(() => {
    if (focusToken !== null && application.threads.consumeFocus(focusToken))
      editor.current?.focus(workspace.drafts.get(session.id).draft?.length ?? 0)
  }, [application.threads, focusToken, session.id, workspace])
  // 交互卡片弹出时编辑区连同焦点一起没了；卡片收起后编辑区重新出现，焦点没落到别处就接着写。
  const covered = useRef(false)
  if (interacting) covered.current = true
  const unsupported = useRemoteUnsupported(session), remote = onRemoteDevice(session)
  const openMcp = useCallback(() => setMcp(true), []), closeMcp = useCallback(() => setMcp(false), [])
  const suggestions = useSuggestions(composer, session.id, editor, MENUS)
  useEffect(() => {
    composer.activate(session.id)
    void hostCommands.load(session.id)
  }, [composer, hostCommands, session.id])
  // 先读好 Skill：打开菜单不用等，写进正文的 Skill 也要从目录里认出来。远程设备上的路径本机读不到（lib/session-location.ts）
  useEffect(() => {
    if (!remote) void composer.loadSkills(session.id, cwd)
  }, [composer, session.id, cwd, remote])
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
  useEffect(() => {
    alive.current = true
    const end = () => setDrop(false)
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    return () => {
      alive.current = false
      window.removeEventListener('dragend', end)
      window.removeEventListener('drop', end)
    }
  }, [])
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
  function keydown(event: KeyboardEvent) {
    if (suggestions.keydown(event)) return true
    if (event.key === 'Enter' && !event.shiftKey) {
      composer.requestSubmit(session.id)
      return true
    }
    // 组合键（如 Shift+↑ 扩选、Cmd/Option+↑ 跳转）是移动光标，不翻输入历史。
    if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false
    const direction = event.key === 'ArrowUp' ? 'up' : 'down',
      caret = editor.current?.onEdgeLine(direction) ? composer.recall(session.id, direction) : null
    if (caret === null) return false
    editor.current?.focus(caret)
    return true
  }
  /** 剪贴板里有文件就加成附件，没有才插入文字；查剪贴板要等一下，这期间打的字照常留着。 */
  function paste(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text/plain') ?? '',
      files = [...(event.clipboardData?.files ?? [])],
      // 旧版远程被控端不支持附件时提示原因，文字照常粘贴
      refused = unsupported('attachments')
    if (refused !== null && files.length) foundation.notices.showNotice('error', refused)
    void composer
      .clipboardAttachments(session.id, refused === null ? files : [])
      .then((result) => {
        if (result.handled) return attachmentResult(result.notice)
        if (text) editor.current?.insert(text)
        suggestions.close()
      })
      .catch(errorNotice)
    return true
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
    const action = resolveComposerDrop(event.dataTransfer, chatImageDrag.take(), { acceptImageAttachments })
    // 文件不拦截，让事件冒泡到 Workspace，由它收起遮罩并加成附件。
    if (action.kind === 'files') return
    event.preventDefault()
    event.stopPropagation()
    if (action.kind === 'image') void composer.addImage(session.id, action.source).then(attachmentResult).catch(errorNotice)
    // 文字落在编辑区里时编辑区已经处理，落在别处不插入
    else suggestions.close()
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
      <div ref={shell} className="react-composer-shell">
        {/* 还原卡与交接恢复卡排在输入区最前，联想浮层、交互卡片出现时照常显示；侧聊不显示。 */}
        {!session.ephemeralKind && (
          <>
            <WorktreeRestoreCard sessionId={session.id} />
            <WorktreeRecovery sessionId={session.id} />
          </>
        )}
        {/* 状态条（含无模型提示等，mx-4）叠在项目栏（0.8125rem）之上，项目栏紧贴输入框，保持自上而下的语义层级与阶梯宽度。 */}
        <SendStatus sessionId={session.id} hidden={!!suggestions.trigger || mcp || menu === 'add'} onViewMcp={openMcp} />
        <ProjectPicker sessionId={session.id} />
        <div className="react-composer-occlusion">
          {interacting ? (
            <InteractionOverlay sessionId={session.id} globalKeyboardNavigation={globalKeyboardNavigation} />
          ) : (
            <ComposerCard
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
              <DraftEditor
                ref={editor}
                input={composer}
                sessionId={session.id}
                label={t('chat.composer.inputLabel')}
                placeholder={t(BLOCKED_PLACEHOLDERS[submitStatus] ?? 'chat.composer.inputPlaceholder')}
                attributes={{ 'data-composer-editor': 'true', ...suggestions.attributes }}
                className="max-h-[25dvh] min-h-15 [--draft-editor-inset:0.75rem]"
                autoFocus={covered.current ? 'unclaimed' : undefined}
                cwd={cwd}
                onKeyDown={keydown}
                onPaste={paste}
                onCaret={(caret) => suggestions.sync(menu || mcp ? null : caret)}
              />
              <ComposerToolbar session={toolbarSession} menu={menu} setMenu={changeMenu} attach={chooseAttachments} />
            </ComposerCard>
          )}
        </div>
        {!interacting && suggestions.trigger && (suggestions.trigger.kind === 'slash'
          ? <SlashMenu suggestions={suggestions} trigger={suggestions.trigger} anchor={shell} session={session} cwd={cwd} showMcp={openMcp} />
          : <MentionMenu suggestions={suggestions} trigger={suggestions.trigger} anchor={shell} session={session} cwd={cwd} />)}
        {!interacting && mcp && (
          <InputPopup anchor={shell} onClose={closeMcp} role="region" aria-label="MCP" className="react-mcp-status-panel">
            <McpStatusPanel onClose={closeMcp} />
          </InputPopup>
        )}
      </div>
    </div>
  )
}
