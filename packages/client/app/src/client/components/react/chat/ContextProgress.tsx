import { memo, useMemo, useState, type CSSProperties } from 'react'
import { useStore } from 'zustand'
import { NO_MESSAGES } from '@/stores/react/session-messages'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import {
  estimateChatMessagesTokens,
  estimateTextTokens,
} from '@/lib/chat-token-estimate'
import { Progress } from '../ui/Progress'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/HoverCard'

const DEFAULT_CONTEXT_WINDOW = 200_000
// 悬停 280ms 后展开、移开 160ms 后收起；键盘聚焦立即展开。
const HOVER_OPEN_DELAY_MS = 280
const HOVER_CLOSE_DELAY_MS = 160

const positive = (value: number | null | undefined) =>
  value && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined

/** 工具条上的上下文用量环与悬停详情卡；正文增量只让本组件重绘，不牵动工具条菜单。 */
export const ContextProgress = memo(function ContextProgress({
  sessionId,
  hasModel,
}: {
  sessionId: string
  hasModel: boolean
}) {
  const { t, n } = useCoreMessages(),
    { workspace } = useApplication()
  const hasSession = useStore(workspace.store, (state) => state.sessions.has(sessionId))
  const usage = useStore(workspace.store, (state) => state.sessions.get(sessionId)?.contextUsage)
  const activeTokens = positive(usage?.activeContextTokens)
  // 后端已给出精确 activeContextTokens 时，不再订阅全量消息变化，跳过流式期间的冗余重绘与估算。
  const messages = useStore(workspace.messages.store, (state) =>
    activeTokens !== undefined ? NO_MESSAGES : state.messages.get(sessionId) ?? NO_MESSAGES,
  )
  const draft = useStore(workspace.drafts.store, (state) => state.drafts.get(sessionId)?.draft ?? '')
  const [open, setOpen] = useState(false)
  const estimatedMessagesTokens = useMemo(
    () => (activeTokens !== undefined ? 0 : estimateChatMessagesTokens(messages)),
    [activeTokens, messages],
  )
  const draftTokens = useMemo(() => estimateTextTokens(draft), [draft])
  if (!hasSession) return null
  // 模型目录不带上下文窗口（宿主按模型自己掌握），以会话上报的为准，没有时用默认值。
  const capacity = positive(usage?.modelContextWindow) ?? (hasModel ? DEFAULT_CONTEXT_WINDOW : 0)
  const used = (activeTokens ?? estimatedMessagesTokens) + draftTokens
  const ratio = capacity ? used / capacity : 0,
    percent = Math.round(ratio * 100),
    tokens = (value: number) => n(value, { notation: 'compact', maximumFractionDigits: 1 })
  const label = !capacity
    ? t('chat.context.noModel')
    : t(usage ? 'chat.context.used' : 'chat.context.estimated', {
        tokens: tokens(used),
        percent,
      })
  const style = {
    '--context-progress': `${Math.min(1, Math.max(0, ratio)) * 100}%`,
    '--context-progress-color':
      ratio >= 0.95
        ? 'var(--destructive)'
        : ratio >= 0.8
          ? 'var(--warning)'
          : 'var(--text-tertiary)',
  } as CSSProperties
  return (
    <span className="react-context-progress-root">
      <HoverCard
        open={open}
        onOpenChange={setOpen}
        openDelay={HOVER_OPEN_DELAY_MS}
        closeDelay={HOVER_CLOSE_DELAY_MS}
      >
        <HoverCardTrigger asChild>
          <span
            className="react-context-progress-trigger"
            role="meter"
            tabIndex={0}
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={capacity ? Math.min(percent, 100) : undefined}
            onFocus={() => setOpen(true)}
          >
            <span
              className="react-context-progress-ring"
              data-empty={!capacity || undefined}
              style={style}
              aria-hidden="true"
            />
          </span>
        </HoverCardTrigger>
        {/* 卡片右缘比环的命中区外扩 4px、上浮 8px。 */}
        <HoverCardContent
          side="top"
          align="end"
          sideOffset={8}
          alignOffset={-4}
          role="tooltip"
          className="react-context-progress-popover w-52 rounded-md text-xs"
        >
          <div className="react-context-progress-summary" style={style}>
            <div className="react-context-progress-summary-row">
              <span className="react-context-progress-percent">
                {capacity ? n(Math.min(ratio, 1), { style: 'percent', maximumFractionDigits: 0 }) : '--'}
              </span>
              <span className="react-context-progress-token-pair">
                {t('chat.context.tokenPair', {
                  used: tokens(used),
                  total: capacity ? tokens(capacity) : '--',
                })}
              </span>
            </div>
            {/* 触发器已是 meter，这条只是详情卡里的可视化，读屏不重复朗读。 */}
            <Progress aria-hidden="true" label={label} value={ratio} tone={ratio >= 0.95 ? 'danger' : ratio >= 0.8 ? 'warning' : 'primary'} />
          </div>
        </HoverCardContent>
      </HoverCard>
    </span>
  )
})
