import { onRemoteDevice } from '@/lib/session-location'
import { useRemoteUnsupported } from '@/composables/react/useRemoteDevice'
import { chatImageDrag, isExternalFileDrag } from '@/lib/chat-image-drag'
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { useStore } from 'zustand'
import { cn } from '@/lib/utils'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { FeatureHost } from '@/stores/react/feature-host'
import { ChatFeatures } from './context'
import { ChatIntro } from './ChatIntro'
import { isIntroSession } from '@/lib/worktree-handoff-entry'
import { MessageList } from './MessageList'
import { ContentDialog } from './ContentDialog'
import type { ReactApplication } from '@/stores/react/application'
import { Composer } from './Composer'
import { useOptionalShell } from '@/composables/react/useShell'
import { FeatureChatOverlay } from './FeatureComposer'
import { ChatSummaryCard } from './ChatSummary'
import { AppSessionNotice } from './AppSessionNotice'
import { PresetNotice } from './PresetNotice'
import { noAgentPresets, presetMissing } from '@/stores/react/agent-presets'
import { appOnly } from '@/lib/session-app'
import { CHAT_SUMMARY_MIN_PANE_WIDTH, chatSummaryVisible } from '@/stores/react/chat-summary'
import { AgentViewOverlay } from './AgentView'

/** 消息与运行按会话分片订阅；侧栏、标题与右侧面板由外壳承载，这里只有主列的对话。 */
export const Workspace = memo(function Workspace({ application, features, active = true, mainSessionId, companion = false, summary = true }: { application: ReactApplication; features: FeatureHost; active?: boolean; mainSessionId?: string; /** 与主会话同时显示的另一段（插件页）。 */ companion?: boolean; /** 画摘要卡片。 */ summary?: boolean }) {
  const sessionId = useStore(application.workspace.store, state => mainSessionId ?? state.currentSessionId)
  const focused = useStore(application.chatNavigation.store, state => state.focusedSessionId)
  const keyboardSessionId = focused && application.isSessionVisible(focused) ? focused : sessionId
  const focusPane = (target: EventTarget) => { const id = (target as HTMLElement).closest?.<HTMLElement>('[data-chat-session]')?.dataset.chatSession; if (active && id) application.chatNavigation.focus(id) }
  return <ChatFeatures host={features}><div className="react-chat-workspace flex h-full min-h-0" data-chat-workspace="true" onFocusCapture={event => focusPane(event.target)} onPointerDownCapture={event => focusPane(event.target)}><div className="react-chat-panes flex min-h-0 min-w-0 flex-1"><WorkspaceContent application={application} sessionId={sessionId} mainSessionId={mainSessionId} active={active} companion={companion} summary={summary}
    keyboard={active && (companion ? focused === sessionId : application.isSessionVisible(sessionId ?? '') && keyboardSessionId === sessionId)} /></div><ContentDialog /></div></ChatFeatures>
})

const WorkspaceContent = memo(function WorkspaceContent({ application, sessionId, mainSessionId, active, companion, summary: withSummary, keyboard }: { application: ReactApplication; sessionId: string | null; mainSessionId?: string; active: boolean; companion: boolean; summary: boolean; keyboard: boolean }) {
  const { workspace } = application, { t } = useCoreMessages()
  const ready = useStore(workspace.store, s => s.ready)
  const session = useStore(workspace.store, s => sessionId ? s.sessions.get(sessionId) : undefined)
  const streaming = useStore(application.chat.store, state => session ? !!state.sessions.get(session.id)?.running : false)
  const notice = useStore(application.foundation.notices.store, state => !!state.notice)
  const shell = useOptionalShell()
  const visible = useSyncExternalStore(shell?.panels.store.subscribe ?? noSubscription, () => !!session && (companion || application.isSessionVisible(session.id)))
  const settingsOpen = useSyncExternalStore(shell?.store.subscribe ?? noSubscription, () => !!shell?.store.getState().settings)
  const [dragging, setDragging] = useState(false)
  const intro = !session?.archived && isIntroSession(session, streaming)
  // 外部应用声明不列出的会话只读：输入框换成去应用里查看的提示，不收拖入的附件、不开侧聊
  const appSession = appOnly(session) ? session?.app : undefined
  // 会话用的 Agent 预设不在了：能看，不能接着发（stores/react/agent-presets.ts）
  const presetRoster = useStore(application.agentPresets?.store ?? noAgentPresets, state => state.roster)
  const presetNames = useStore(application.agentPresets?.store ?? noAgentPresets, state => state.names)
  const lostPreset = session && !session.pending && presetMissing(presetRoster, session.agentPreset) ? presetNames[session.agentPreset!] ?? session.agentPreset : undefined
  const main = useRef<HTMLElement>(null), summary = shell?.chatSummary
  const summaryVisible = useSyncExternalStore(summary?.store.subscribe ?? noSubscription, () => !!summary && chatSummaryVisible(summary.store.getState()))
  const summaryWide = useSyncExternalStore(summary?.store.subscribe ?? noSubscription, () => summary?.store.getState().wide ?? false)
  // 远程设备上的会话收起绑本机的东西：插件的标题栏与浮层、侧聊、摘要卡（改动的文件读的是本机）
  const remote = onRemoteDevice(session), unsupported = useRemoteUnsupported(session)
  // 能接住拖入的会话；旧版远控宿主不支持附件时遮罩说明原因并拒绝放下，新版远控与本机均允许拖入
  const dropTarget = ready && !!session && !session.archived && !appSession
  const canDropFiles = dropTarget && unsupported('attachments') === null
  const summaryShown = withSummary && summaryVisible && !!session && !session.pending && !intro && !remote
  useEffect(() => {
    setDragging(false)
  }, [session?.id, canDropFiles])
  useEffect(() => {
    // 捕获阶段兜底收起拖放遮罩：子组件（如输入框落点）stopPropagation 或切出窗口结束拖拽时都不能残留。
    const clear = () => setDragging(false)
    const leave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node && main.current?.contains(event.relatedTarget))) setDragging(false)
    }
    window.addEventListener('drop', clear, true)
    window.addEventListener('dragend', clear, true)
    window.addEventListener('dragleave', leave, true)
    return () => {
      window.removeEventListener('drop', clear, true)
      window.removeEventListener('dragend', clear, true)
      window.removeEventListener('dragleave', leave, true)
    }
  }, [])
  useLayoutEffect(() => {
    const node = main.current
    if (!node || !summary || !withSummary) return
    // 隐藏工作区时宽度是 0，不算窄屏
    const measure = () => { if (node.offsetWidth > 0) summary.setWide(node.offsetWidth >= CHAT_SUMMARY_MIN_PANE_WIDTH) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [summary, withSummary])
  const composer = useRef<HTMLDivElement>(null), [composerHeight, setComposerHeight] = useState(112)
  useLayoutEffect(() => {
    // 设置与完整视图可能暂时隐藏工作区；零高度不能覆盖最后一次有效测量。
    const node = composer.current
    if (!node) return
    const measure = () => { if (node.offsetHeight > 0) setComposerHeight(node.offsetHeight) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ready, session?.id])
  return <section ref={main} data-chat-main data-chat-pane data-chat-session={session?.id} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip" aria-label={session?.pending ? t('session.newChat') : session?.title ?? t('session.newChat')}
    onDragEnter={event => { if (dropTarget && isExternalFileDrag(event.dataTransfer.types, chatImageDrag.peek())) setDragging(true) }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}
    onDragOver={event => {
      if (!dropTarget || !isExternalFileDrag(event.dataTransfer.types, chatImageDrag.peek())) {
        if (dragging) setDragging(false)
        return
      }
      event.preventDefault()
      event.dataTransfer.dropEffect = canDropFiles ? 'copy' : 'none'
      if (!dragging) setDragging(true)
    }}
    onDrop={event => {
      setDragging(false)
      // 从这里弹出的窗口经 React 冒泡上来的不归对话区
      if (!event.currentTarget.contains(event.target as Node) || !canDropFiles || !isExternalFileDrag(event.dataTransfer.types, chatImageDrag.peek())) return
      event.preventDefault()
      void application.composer.addPaths(session.id, application.composer.pathsForFiles(event.dataTransfer.files)).then(notice => { if (notice) application.foundation.notices.showNotice('error', notice) }).catch(() => application.foundation.notices.showNotice('error', t('chat.attachments.addFailed')))
    }}>
      {session && !remote && <FeatureChatOverlay sessionId={session.id} blocked={notice || settingsOpen || !active || !visible || dragging} />}
      {session?.archived && <p role="status" className="react-chat-content py-2 text-xs text-muted-foreground">{t('chat.archivedPreview')}</p>}
      {/* composer 在新对话空态与品牌标题居中成组，首条消息发出后平滑回落到底部（不卸载重挂，保留焦点与输入法上下文）。 */}
      {session ? <div className={cn('react-chat-stage relative flex min-h-0 flex-1 flex-col', summaryShown && summaryWide && 'chat-summary-docked', intro && !appSession && lostPreset === undefined && 'is-intro-centered')} style={{ '--chat-composer-height': `${session.archived ? 0 : composerHeight}px` } as CSSProperties}>
        {dropTarget && dragging && <div className={cn('pointer-events-none absolute inset-0 z-50 flex items-center justify-center border bg-background/85 px-4 text-center text-sm font-medium backdrop-blur-sm', canDropFiles ? 'border-primary/40 text-foreground' : 'border-border text-muted-foreground')} role="status" aria-live="polite" data-drop-overlay>{unsupported('attachments') ?? t('chat.attachments.dropOverlay')}</div>}
        {/* 新对话舞台常驻挂载，与消息列表互相淡入淡出；隐藏的一方退出焦点序列与无障碍树。 */}
        <div className={cn('react-chat-message-stage flex min-h-0 flex-1 flex-col pb-2', intro && 'is-intro')} aria-hidden={intro || undefined} {...(intro ? { inert: '' } : {})}>
          <MessageList mainSessionId={mainSessionId} bottomInset={session.archived ? 4 : composerHeight + 4} paused={!active} />
        </div>
        <ChatIntro visible={intro} device={session.device} />
        {summaryShown && <ChatSummaryCard key={session.id} session={session} />}
        {ready && !session.archived && <div ref={composer} className="react-chat-composer-slot absolute start-0 end-(--chat-summary-inset) bottom-1 z-20">{appSession ? <AppSessionNotice key={session.id} session={session} app={appSession} globalKeyboardNavigation={keyboard} /> : lostPreset !== undefined ? <PresetNotice key={session.id} session={session} preset={lostPreset} globalKeyboardNavigation={keyboard} /> : <Composer key={session.id} session={session} globalKeyboardNavigation={keyboard} />}</div>}
      </div> : ready && <div className="flex flex-1 items-center justify-center text-muted-foreground">{t('chat.view.selectOrCreateChat')}</div>}
      {/* 画中画贴在对话区里、避开输入框；显示谁由核心决定（只看主对话），远程设备上的会话没有本机浏览器。 */}
      {session && !remote && <AgentViewOverlay view={application.agentView} area={main} sessionId={session.id} hidden={!active || companion} />}
    </section>
})

const noSubscription = () => () => {}
