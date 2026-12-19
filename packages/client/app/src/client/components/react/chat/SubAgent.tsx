import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { NO_MESSAGES } from '@/stores/react/session-messages'
import { IconChevronDown, IconChevronRight, IconCircleCheck, IconCircleMinus, IconRobotFace } from '@tabler/icons-react'
import type { ChatBlock, ChatItem } from '@/types'
import type { SubAgentStatus } from '@/services/sub-agent.service'
import { toolDisplayTitle } from '@/lib/tool-display-title'
import { orderSubAgents, sessionSubAgents, type SessionSubAgent } from '@/lib/chat-summary-items'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { useMainSessionId } from '@/composables/react/useMainSessionId'
import { cn } from '@/lib/utils'
import { Spinner } from '../ui/Spinner'
import { StatusDot } from '../ui/StatusDot'
import { STATUS_CHEVRON, STATUS_DETAIL, STATUS_ROW, STATUS_ROW_BUTTON, STATUS_TITLE } from './composer-status'
import { taskStatus } from './WorkActions'

export interface SubAgentTarget { sessionId: string; label: string; cwd: string }

/**
 * 子 agent 的状态，挂载期间保持订阅（同一个子 agent 多处显示时共用一份订阅）。订阅到之前按进行中显示。
 * 子会话跟着父会话所在的设备，父会话取当前会话：轨迹与摘要卡片都画在当前会话里。
 */
export function useSubAgentStatus(sessionId: string, sourceId?: string) {
  const app = useApplication(), main = useMainSessionId()
  const parentId = sourceId && app.sideChats.sourceOf(sourceId) === main ? sourceId : main
  const current = useStore(app.subAgents.work.store, state => {
    const work = parentId && state.get(parentId)
    if (!work) return undefined
    if (work.connection === 'offline' || work.connection === 'loading') return 'unknown'
    const task = work.snapshot?.tasks.find(item => item.id === sessionId)
    return task ? taskStatus(task) : work.connection === 'live' ? 'unknown' : undefined
  })
  const tracked = current !== undefined || !parentId
  useEffect(() => { if (!tracked) return app.subAgents.retain(sessionId, parentId ?? undefined) }, [app, sessionId, parentId, tracked])
  const legacy = useStore(app.subAgents.store, state => state.statuses.get(sessionId))
  return current ?? legacy ?? 'running'
}

/** 在主工作区打开子 agent 的会话面板：收起当前会话的浏览器与侧边对话，面板属于主工作区，在侧聊里点开也不改主会话的选择。 */
export function useOpenSubAgent(sourceId?: string) {
  const app = useApplication(), shell = useOptionalShell(), parentId = useMainSessionId()
  return useCallback((target: SubAgentTarget) => {
    if (!parentId) return
    for (const related of app.relatedSessionIds(parentId)) app.browserRuntime.showPanel(related, false)
    app.sideChats.hide(parentId)
    // 同一个子 Agent已经开着时 open 不改状态，右栏被收起后不会因此再展开；再激活一次它的标签，把右栏展开到它
    const sideChatId = sourceId && app.sideChats.sourceOf(sourceId) === parentId ? sourceId : undefined
    if (app.subAgents.open({ parentId, sideChatId, ...target })) shell?.panels.activate('sub-agent:' + target.sessionId)
  }, [app, shell, parentId, sourceId])
}

/**
 * 状态圆点加文字：进行中是绿点。轨迹行按基线对齐各项，这一块的基线必须来自文字：按基线排、圆点自己居中不参与，
 * 否则 flex 会拿第一个子项（没有文字的圆点）的底边当基线，文字整体比标题低一截。
 */
export function SubAgentStatusLabel({ status }: { status: ReturnType<typeof useSubAgentStatus> }) {
  const { t } = useCoreMessages()
  return <span role="status" aria-live="polite" className="inline-flex shrink-0 items-baseline gap-1 text-xs text-muted-foreground">
    <StatusDot tone={status === 'running' ? 'success' : 'neutral'} className="self-center" />{t('chat.subAgent.status.'+status)}
  </span>
}

/**
 * 轨迹里的委派行：一次成功的 `subagent`、`subagent_fork` 调用。标题是委派描述，行尾是子 agent 自己的状态——委派调用一发出就返回，
 * 调用完成只说明子 agent 已经派出去了。点这一行打开它的会话；结果还没回来（不知道子会话）时只显示、不能点。失败的委派按普通工具行显示错误。
 */
export function SubAgentCall({ item, cwd = '', sourceId }: { item: Extract<ChatItem, { type: 'toolCall' }>; cwd?: string; sourceId?: string }) {
  const { t } = useCoreMessages(), name = toolDisplayTitle(item) ?? t('sidePanel.tabs.subAgent')
  const sessionId = item.subAgentSessionId
  if (!sessionId) return <div className="transcript-row-host" data-tool-id={item.id}>
    <span className={cn('transcript-row transcript-row-static transcript-item-row', item.status === 'inProgress' && 'is-running')}>
      <IconRobotFace className="transcript-row-icon" aria-hidden="true" /><span className="transcript-row-title">{name}</span>
    </span>
  </div>
  return <div className="transcript-row-host" data-tool-id={item.id}><SubAgentCallButton sessionId={sessionId} name={name} cwd={cwd} sourceId={sourceId} /></div>
}

function SubAgentCallButton({ sessionId, name, cwd, sourceId }: { sessionId: string; name: string; cwd: string; sourceId?: string }) {
  const { t } = useCoreMessages(), status = useSubAgentStatus(sessionId, sourceId), open = useOpenSubAgent(sourceId)
  return <button type="button" className="transcript-row transcript-row-button transcript-item-row" title={t('chat.subAgent.openSession', { name })} onClick={() => open({ sessionId, label: name, cwd })}>
    <IconRobotFace className="transcript-row-icon" aria-hidden="true" />
    <span className="transcript-row-title">{name}</span>
    <SubAgentStatusLabel status={status} />
  </button>
}

/**
 * 子 agent 的回报或结束：和工具调用一样是轨迹里的一步，随轨迹折叠。名字取委派时记下的描述（会话里的 subagent 记录），
 * 按当前语言现算；回报的正文点开看，同展开一条命令的输出。结束没有正文，只是一行。
 */
export function SubAgentNote({ note, sessionId }: { note: Extract<ChatBlock, { type: 'subagentNote' }>; sessionId?: string }) {
  const app = useApplication(), { t } = useCoreMessages(), [open, setOpen] = useState(false)
  const name = useStore(app.workspace.messages.store, state => sessionSubAgents(state.messages.get(sessionId ?? '') ?? NO_MESSAGES).find(agent => agent.sessionId === note.subAgentSessionId)?.label)
  const title = t('chat.subAgent.note.'+(note.event === 'settled' ? 'settled' : 'message')+(name ? '' : 'Unnamed'), { name })
  const icon = <IconRobotFace className="transcript-row-icon" aria-hidden="true" />
  return <div className="transcript-row-host" data-subagent-note={note.itemId}>
    {note.text ? <button type="button" className="transcript-row transcript-row-button transcript-item-row" aria-expanded={open} onClick={() => setOpen(!open)}>
      {icon}<span className="transcript-row-title">{title}</span><IconChevronRight className={cn('transcript-disclosure', open && 'is-open')} aria-hidden="true" />
    </button> : <span className="transcript-row transcript-row-static transcript-item-row">{icon}<span className="transcript-row-title">{title}</span></span>}
    {open && note.text && <div className="transcript-item-details"><div className="transcript-detail-prose whitespace-pre-wrap text-selectable">{note.text}</div></div>}
  </div>
}

const EMPTY_SUB_AGENTS: readonly SessionSubAgent[] = []

function sameSubAgents(a: readonly SessionSubAgent[], b: readonly SessionSubAgent[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index]!.sessionId !== b[index]!.sessionId || a[index]!.label !== b[index]!.label) return false
  }
  return true
}

/**
 * 这次对话派出的子 agent 与各自的状态，挂载期间订阅它们的状态（与轨迹、摘要卡片共用订阅）。按结构比较复用稳定数组引用，
 * 只在子 agent 增减或标签变化时更新，流式增量零序列化且不重绘。`known` 只认订阅回来的状态，`status` 订阅到之前按进行中显示。
 */
export function useSessionSubAgents(sessionId: string, followLegacy = true) {
  const app = useApplication()
  const cached = useRef<readonly SessionSubAgent[]>(EMPTY_SUB_AGENTS)
  const agents = useStore(app.workspace.messages.store, state => {
    const next = sessionSubAgents(state.messages.get(sessionId) ?? NO_MESSAGES)
    if (sameSubAgents(cached.current, next)) return cached.current
    cached.current = next
    return next
  })
  useEffect(() => {
    if (!followLegacy) return
    const releases = agents.map(agent => app.subAgents.retain(agent.sessionId, sessionId))
    return () => { for (const release of releases) release() }
  }, [app, agents, sessionId, followLegacy])
  const statuses = useStore(app.subAgents.store, state => state.statuses)
  const known = useCallback((id: string): SubAgentStatus | undefined => statuses.get(id), [statuses])
  const status = useCallback((id: string): SubAgentStatus => statuses.get(id) ?? 'running', [statuses])
  return { agents, known, status }
}

/** 批量列表里各状态的图标，按状态穷举。 */
const GLYPH = {
  running: <Spinner className="text-primary" />,
  completed: <IconCircleCheck className="size-3 text-success" aria-hidden="true" />,
  ended: <IconCircleMinus className="size-3 text-muted-foreground" aria-hidden="true" />,
} satisfies Record<SubAgentStatus, ReactNode>

/**
 * 输入框上方状态卡里的「子 Agent」：这次对话还有子 Agent 在跑时显示一批（lib/chat-summary-items 的 activeSubAgentBatch），都结束了就消失。
 * 写法同旁边的待办：行首转圈表示还有在跑的（这一批里至少一个在跑才会显示），一个时写名字、整行打开它；多个时写进度「已结束/总数」，
 * 点开逐个列出，各自能打开。旧宿主没有等待条件信息，不根据父会话空闲推断会自动继续。
 */
export function SubAgentStatusRow({ batch, status, cwd, sourceId }: { batch: readonly SessionSubAgent[]; status(sessionId: string): SubAgentStatus; cwd: string; sourceId?: string }) {
  const { t, n } = useCoreMessages(), open = useOpenSubAgent(sourceId), [expanded, setExpanded] = useState(false)
  const name = (agent: SessionSubAgent) => agent.label || t('sidePanel.tabs.subAgent')
  const openAgent = (agent: SessionSubAgent) => open({ sessionId: agent.sessionId, label: name(agent), cwd })
  const openTitle = (agent: SessionSubAgent) => t('chat.subAgent.openSession', { name: name(agent) })
  const head = (detail: string) => <>
    <Spinner className="text-muted-foreground" />
    <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
      <span className={STATUS_TITLE}>{t('chat.subAgent.batch.title', {}, batch.length)}</span>
      <span className={cn(STATUS_DETAIL, 'tabular-nums')}>{detail}</span>
    </span>
  </>
  if (batch.length === 1) {
    const agent = batch[0]!
    return <button type="button" className={cn(STATUS_ROW, STATUS_ROW_BUTTON)} title={openTitle(agent)} onClick={() => openAgent(agent)}>
      {head(name(agent))}<span className="sr-only">{t('chat.subAgent.status.running')}</span><IconChevronRight className={STATUS_CHEVRON} aria-hidden="true" />
    </button>
  }
  const ended = batch.filter(agent => status(agent.sessionId) !== 'running').length
  return <section className="flex min-h-0 flex-col">
    <button type="button" className={cn(STATUS_ROW, STATUS_ROW_BUTTON)} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {head(t('chat.subAgent.batch.progress', { done: n(ended), total: n(batch.length) }))}<IconChevronDown className={cn(STATUS_CHEVRON, expanded && 'rotate-180')} aria-hidden="true" />
    </button>
    {expanded && <ul className="min-h-0 overflow-y-auto overscroll-contain pb-1.5">{orderSubAgents(batch, id => status(id) === 'running').map(agent => {
      const state = status(agent.sessionId)
      return <li key={agent.sessionId} className="px-1.5">
        <button type="button" className={cn(STATUS_ROW_BUTTON, 'flex h-7 items-center gap-2 px-1.5 text-xs hover:bg-accent')} title={openTitle(agent)} onClick={() => openAgent(agent)}>
          {/* 状态图标与组头的转圈同一列，名字与组头标题左对齐 */}
          <span className="flex size-3.5 shrink-0 items-center justify-center">{GLYPH[state]}</span>
          <span className="sr-only">{t('chat.subAgent.status.'+state)}</span>
          <span className={cn('min-w-0 flex-1 truncate', state === 'running' ? 'text-muted-foreground' : 'text-tertiary')}>{name(agent)}</span>
          <IconChevronRight className={STATUS_CHEVRON} aria-hidden="true" />
        </button>
      </li>
    })}</ul>}
  </section>
}
