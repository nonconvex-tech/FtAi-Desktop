import { onRemoteDevice } from '@/lib/session-location'
import { useRemoteUnsupported } from '@/composables/react/useRemoteDevice'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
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
import { useSubmitStatus } from '@/composables/react/useSubmitStatus'
import type { SubmitStatus } from '@/stores/react/submit-status'
import { resolveSessionWorkspace } from '@/lib/workspace'
import {
  chatImageDrag,
  isChatImageDragOver,
  resolveComposerDrop,
} from '@/lib/chat-image-drag'
import { highlightMatches } from '@/lib/text-highlight'
import { skillScopeKey } from '@/lib/skill-presentation'
import type { Session } from '@/types'
import type { SuggestionItem } from '@/composables/react/useComposerSuggestions'
import { ComposerCard } from './ComposerCard'
import { ProjectPicker } from '../sidebar/ProjectPicker'
import { FileTypeIcon } from '../panels/FileTypeIcon'
import { Badge } from '../ui/Badge'
import { WorktreeRecovery } from '../panels/Worktrees'
import { ComposerToolbar, type ComposerMenu, type ComposerToolbarSession } from './ComposerToolbar'
import { DraftChips } from './DraftChips'
import { DraftEditor, type DraftEditorHandle } from './DraftEditor'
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

/** 联想浮层里的分组标题。 */
function SuggestionGroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground">{children}</div>
}

/** 会话输入框：正文编辑区、芯片、工具条与上方的状态、联想和交互卡片。 */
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
  const editor = useRef<DraftEditorHandle>(null),
    panel = useRef<HTMLDivElement>(null),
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
  useEffect(() => {
    if (suggestions.open)
      panel.current
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView({ block: 'nearest' })
  }, [suggestions.open, suggestions.selected, suggestions.items.length])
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
    if (event.key === 'Escape' && mcp) {
      setMcp(false)
      return true
    }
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
                attributes={{
                  'data-composer-editor': 'true',
                  'aria-autocomplete': 'list',
                  'aria-expanded': String(suggestions.open),
                  ...(suggestions.open && { 'aria-controls': listId }),
                  ...(suggestions.open && suggestions.items.length && { 'aria-activedescendant': `${listId}-${suggestions.selected}` }),
                }}
                className="max-h-[25dvh] min-h-15 [--draft-editor-inset:0.75rem]"
                autoFocus={covered.current ? 'unclaimed' : undefined}
                cwd={cwd}
                onKeyDown={keydown}
                onPaste={paste}
                onCaret={suggestions.sync}
              />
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
