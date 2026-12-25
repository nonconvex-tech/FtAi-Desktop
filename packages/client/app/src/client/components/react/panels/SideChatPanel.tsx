import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { IconAlertTriangle, IconMessageCirclePlus } from '@tabler/icons-react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { isUnread } from '@/lib/sidebar-sessions'
import { Composer } from '../chat/Composer'
import { FeatureChatOverlay } from '../chat/FeatureComposer'
import { MessageList } from '../chat/MessageList'
import { Button } from '../ui/Button'
import { EmptyState } from '../ui/EmptyState'
import { LoadingRow } from '../ui/LoadingRow'
import { mayTakeFocus } from './tab-focus'

/** 侧边对话：与主对话同一套消息与输入框，创建中、创建失败各有占位。 */
export function SideChatPanel({ id, visible }: { id: string; visible: boolean }) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    body = useRef<HTMLDivElement>(null),
    composer = useRef<HTMLDivElement>(null),
    [composerHeight, setComposerHeight] = useState(112)
  const tab = useStore(app.sideChats.store, (s) => s.tabs.get(id)),
    session = useStore(app.workspace.store, (s) => s.sessions.get(tab?.sessionId ?? '')),
    empty = useStore(app.workspace.messages.store, (s) => !s.messages.get(tab?.sessionId ?? '')?.length)
  const focused = useStore(app.chatNavigation.store, (s) => s.focusedSessionId)
  const notice = useStore(app.foundation.notices.store, state => !!state.notice)
  useLayoutEffect(() => {
    if (visible && tab?.status === 'ready' && mayTakeFocus(panels, id))
      body.current
        ?.querySelector<HTMLElement>('[contenteditable="true"]')
        ?.focus({ preventScroll: true })
  }, [visible, tab?.status, session?.id])
  useLayoutEffect(() => {
    // 侧聊标签看得见时，它结束的一轮就算读过
    if (visible && session && isUnread(session.readState)) app.workspace.markRead(session.id)
  }, [app, visible, session?.id, session?.readState])
  useLayoutEffect(() => {
    // 输入框悬浮在底部，消息末尾与空态按实测高度避让；标签隐藏时零高度不覆盖最后一次有效测量。
    // 侧聊在创建中就会先拿到 sessionId，输入框要等 status 变为 ready 才挂载；只依赖 sessionId 会错过节点，composerHeight 停在初始值，滚动到底时消息会压到待办状态卡下面。
    const node = composer.current
    if (!node) return
    const measure = () => { if (node.offsetHeight > 0) setComposerHeight(node.offsetHeight) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [session?.id, tab?.status])
  // 与主聊天同一静止偏移：输入框离底 4px，消息区多留同样的距离。
  const inset = composerHeight + 4
  return (
    <section
      ref={body}
      data-side-chat-panel
      data-chat-pane
      data-chat-session={session?.id}
      data-side-chat-session={session?.id}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip"
      // 侧聊列宽两侧各留 0.5rem，消息与输入框共用
      style={{ '--chat-column-width': 'calc(100% - 1rem)' } as CSSProperties}
    >
      {tab?.status === 'creating' ? (
        <LoadingRow fill label={t('sidePanel.sideChat.preparing')} />
      ) : tab?.status === 'error' ? (
        <EmptyState
          fill
          tone="destructive"
          icon={<IconAlertTriangle />}
          title={t('sidePanel.sideChat.failedTitle')}
          description={
            <>
              {t('sidePanel.sideChat.failedDescription')}
              {!!errorText(tab.error) && (
                <span className="mt-1 block break-words text-xs text-destructive">{errorText(tab.error)}</span>
              )}
            </>
          }
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void app.sideChats.retry(id)
              }}
            >
              {t('sidePanel.sideChat.retry')}
            </Button>
          }
        />
      ) : session ? (
        <>
          <FeatureChatOverlay sessionId={session.id} blocked={!visible || notice} />
          <div
            className="relative flex min-h-0 flex-1 flex-col"
            style={{ '--chat-composer-height': `${composerHeight}px` } as CSSProperties}
          >
            <div className="flex min-h-0 flex-1 flex-col pb-2">
              <MessageList sessionId={session.id} bottomInset={inset} />
            </div>
            {/* 空侧聊的引导覆盖在消息区中央，不挡输入框 */}
            {empty && (
              <div className="pointer-events-none absolute inset-x-0 top-0 z-10" style={{ bottom: inset }}>
                <EmptyState
                  fill
                  icon={<IconMessageCirclePlus />}
                  title={t('sidePanel.sideChat.readyTitle')}
                  description={t('sidePanel.sideChat.readyDescription')}
                />
              </div>
            )}
            <div ref={composer} className="absolute inset-x-0 bottom-1 z-20">
              <Composer
                session={session}
                globalKeyboardNavigation={visible && focused === session.id}
              />
            </div>
          </div>
        </>
      ) : null}
    </section>
  )
}
/** 侧聊创建失败的原因：取 Error 的 message，其余按字符串显示。 */
function errorText(error: unknown) {
  if (error === undefined || error === null) return ''
  return error instanceof Error ? error.message : String(error)
}
