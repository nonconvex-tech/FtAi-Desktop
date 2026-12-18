import { createElement, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconChevronUp, IconDots, IconFolder, IconGitCompare, IconListDetails, IconRobotFace } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { useSessionWork } from '@/composables/react/useSessionWork'
import { taskStatus } from './WorkActions'
import { chatSummaryVisible, chatSummaryWorkspaceTitle } from '@/stores/react/chat-summary'
import { CHAT_SUMMARY_ROWS, mergeSessionArtifacts, orderSubAgents, sessionTurnOutputs, turnOutputsKey } from '@/lib/chat-summary-items'
import { isSidebarPreviewArtifactKind, type GeneratedArtifactCandidate } from '@/lib/generated-artifacts'
import type { Session } from '@/types'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ARTIFACT_ICONS, ArtifactOpenMenu } from './ArtifactOpen'
import { ChatSummaryRow, ChatSummaryRowButton, ChatSummarySection } from './ChatSummaryParts'
import { useOpenSubAgent, useSessionSubAgents } from './SubAgent'
import { useChatFeatures } from './context'

/** 顶栏的开关，按下态表示卡片正在显示。 */
export function ChatSummaryToggle() {
  const { chatSummary } = useShell(), { t } = useCoreMessages()
  const visible = useStore(chatSummary.store, chatSummaryVisible)
  const label = t(visible ? 'chat.summary.hide' : 'chat.summary.show')
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button variant="ghost" size="icon-sm" className="page-toolbar-button" data-chat-summary-toggle aria-label={label} aria-pressed={visible} onClick={chatSummary.toggle}>
        <IconListDetails />
      </Button>
    </TooltipTrigger>
    <TooltipContent side="bottom">{label}</TooltipContent>
  </Tooltip>
}

/** 「变更」的文件数，没有这一行时为 null。数字不跟随每次文件变化：一轮结束和窗口焦点变化时重新统计，运行中保留上次的结果。 */
function useChangedFiles(session: Session) {
  const app = useApplication(), shell = useShell()
  const running = useStore(app.chat.store, state => !!state.sessions.get(session.id)?.running)
  const focused = useStore(shell.windowChrome.store, state => state.focused)
  const [count, setCount] = useState<number | null>(null)
  const cwd = session.cwd
  useEffect(() => {
    if (!cwd || running) return
    let stale = false
    void shell.chatSummary.changedFiles(cwd).then(next => { if (!stale) setCount(next) }, () => { if (!stale) setCount(null) })
    return () => { stale = true }
  }, [shell, cwd, running, focused])
  return session.archived ? null : count
}

/** 工作区名、「变更」与「文件」：「变更」打开审阅，「文件」打开右栏文件页的目录树。已归档的对话打不开这两页，不给这两行。 */
function WorkspaceSection({ session }: { session: Session }) {
  const { workspace } = useApplication(), shell = useShell(), { t, n } = useCoreMessages()
  const projectName = useStore(workspace.store, state => state.projects.find(project => project.id === session.projectId)?.name)
  const count = useChangedFiles(session)
  const title = chatSummaryWorkspaceTitle(session, projectName, count !== null)
  if (title === null) return null
  return <ChatSummarySection title={title}>
    {count !== null && <ChatSummaryRow icon={IconGitCompare} label={t('chat.summary.changes')} meta={count > 0 ? t('chat.summary.changedFiles', { count: n(count) }, count) : undefined} onClick={() => { shell.panels.openReview(session.id) }} />}
    {!session.archived && <ChatSummaryRow icon={IconFolder} label={t('chat.summary.files')} onClick={() => { shell.panels.openFile('', session.id) }} />}
  </ChatSummarySection>
}

/** 区块末尾的「查看全部」与「收起」：子 Agent与产出的每一行就是全部内容，没有更多详情，所以在卡片里展开，不另开右栏。 */
function ExpandRow({ expanded, onToggle }: { expanded: boolean; onToggle(): void }) {
  const { t } = useCoreMessages()
  return <ChatSummaryRowButton icon={expanded ? IconChevronUp : IconDots} label={t(expanded ? 'chat.summary.showLess' : 'chat.summary.showAll')} aria-expanded={expanded} onClick={onToggle} />
}

/**
 * 这次对话派出的子 Agent：进行中的在前，各自新派出的在前；点一行打开它的会话。状态与轨迹里的委派行共用订阅。
 * 子 agent 取自消息里宿主记下的 subagent 记录，侧边对话派出的不在这里（它们在侧边对话自己的轨迹里）。
 */
function SubAgentsSection({ session }: { session: Session }) {
  const { t, n } = useCoreMessages(), open = useOpenSubAgent(), shell = useShell()
  const work = useSessionWork(session.id), snapshot = work?.snapshot
  const { agents: history, status: legacy } = useSessionSubAgents(session.id, !work || work.connection === 'readonly')
  const [expanded, setExpanded] = useState(false)
  const tasks = new Map(snapshot?.tasks.map(task => [task.id, task]))
  const recorded = new Set(history.map(agent => agent.sessionId))
  const agents = [...history, ...(snapshot?.tasks ?? []).filter(task => !recorded.has(task.id)).map(task => ({ sessionId: task.id, label: task.label }))]
  if (!agents.length && !snapshot?.jobs.length) return null
  function status(id: string) {
    if (work?.connection === 'offline' || work?.connection === 'loading') return 'unknown'
    const task = tasks.get(id)
    return task ? taskStatus(task) : snapshot ? 'unknown' : legacy(id)
  }
  const ordered = orderSubAgents(agents, id => status(id) === 'running')
  const view = snapshot && (tasks.size || snapshot.jobs.length) ? <Button variant="ghost" size="xs" onClick={() => shell.panels.openWork(session.id)}>{t('chat.subAgent.work.title')}</Button> : undefined
  return <ChatSummarySection title={t('chat.summary.subAgents')} count={n(agents.length)} action={view}>
    {(expanded ? ordered : ordered.slice(0, CHAT_SUMMARY_ROWS)).map(agent => {
      const name = agent.label || t('sidePanel.tabs.subAgent')
      return <ChatSummaryRow key={agent.sessionId} icon={IconRobotFace} label={name} meta={t('chat.subAgent.status.'+status(agent.sessionId))} title={t('chat.subAgent.openSession', { name })} onClick={() => open({ sessionId: agent.sessionId, label: name, cwd: tasks.get(agent.sessionId)?.cwd ?? session.cwd ?? '' })} />
    })}
    {ordered.length > CHAT_SUMMARY_ROWS && <ExpandRow expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
  </ChatSummarySection>
}

/**
 * 这次对话的产出：回复下方各轮产物卡的合集，收录与打开方式都同产物卡（lib/generated-artifacts）。新的一轮在前，同一个文件只列一次；
 * 已删除的文件同产物卡一样不列。网站与文档点开「打开方式」菜单，其余文件在右栏的文件页打开；打不开时提示，不留在卡片上。
 */
function OutputsSection({ session }: { session: Session }) {
  const app = useApplication(), { t, n } = useCoreMessages()
  const key = useStore(app.workspace.messages.store, state => turnOutputsKey(sessionTurnOutputs(state.messages.get(session.id) ?? [])))
  const [artifacts, setArtifacts] = useState<(GeneratedArtifactCandidate & { title: string })[]>([])
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    let active = true
    const sources = sessionTurnOutputs(app.workspace.messages.get(session.id))
    // 每轮各自统计、各自缓存（同产物卡），一轮读不到时只少这一轮
    void Promise.all(sources.map(source => app.content.artifacts(source.summary, source.presented).catch(() => [])))
      .then(turns => { if (active) setArtifacts(mergeSessionArtifacts(turns)) })
    return () => { active = false }
  }, [app, session.id, key])
  if (!artifacts.length) return null
  const failed = (messageKey: string) => app.foundation.notices.showNotice('error', t(messageKey))
  return <ChatSummarySection title={t('chat.summary.outputs')} count={n(artifacts.length)}>
    {(expanded ? artifacts : artifacts.slice(0, CHAT_SUMMARY_ROWS)).map(artifact => {
      const icon = ARTIFACT_ICONS[artifact.kind]
      if (isSidebarPreviewArtifactKind(artifact.kind)) return <ChatSummaryRow key={artifact.path} icon={icon} label={artifact.title} title={artifact.path} onClick={() => { void app.content.previewFile(artifact.path, session.id) }} />
      return <ArtifactOpenMenu key={artifact.path} artifact={artifact} ownerId={session.id} align="start" onOpened={() => {}} onFailed={failed}>
        <ChatSummaryRowButton icon={icon} label={artifact.title} title={artifact.path} />
      </ArtifactOpenMenu>
    })}
    {artifacts.length > CHAT_SUMMARY_ROWS && <ExpandRow expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
  </ChatSummarySection>
}

/** 应用自己的区块依次是工作区、子 Agent与产出，插件的区块按注册顺序排在它们之后；区块没有内容时自己返回 null。换会话时整张重建（调用方按会话 id 给 key），不留上一个会话的状态。 */
export function ChatSummaryCard({ session }: { session: Session }) {
  const { chatSummary } = useShell(), { t } = useCoreMessages(), host = useChatFeatures()
  const registrations = useStore(host.registry.store, state => state.registrations)
  const peek = useStore(chatSummary.store, state => state.peek)
  const card = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!peek) return
    const pointer = (event: PointerEvent) => {
      const target = event.target as Element | null
      // 点开关由开关自己收起，这里再收一次会变成收起又打开
      if (!card.current?.contains(target) && !target?.closest?.('[data-chat-summary-toggle]')) chatSummary.closePeek()
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') chatSummary.closePeek() }
    document.addEventListener('pointerdown', pointer, true)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', pointer, true); document.removeEventListener('keydown', key) }
  }, [chatSummary, peek])
  return <aside ref={card} className="chat-summary-card" aria-label={t('chat.summary.label')}>
    <WorkspaceSection session={session} />
    <SubAgentsSection session={session} />
    <OutputsSection session={session} />
    {registrations.flatMap(({ feature, serial }) => feature.chatSummary ? [createElement(feature.chatSummary, { key: serial, sessionId: session.id })] : [])}
  </aside>
}
