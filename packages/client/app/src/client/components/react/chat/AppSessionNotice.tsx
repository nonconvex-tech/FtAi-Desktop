import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import type { Session, SessionApp } from '@/types'
import { Button } from '../ui/Button'
import { useChatFeatures } from './context'
import { ComposerCard } from './ComposerCard'
import { InteractionOverlay } from './InteractionOverlay'

/**
 * 外部应用声明不列出的会话（lib/session-app.ts）在输入框的位置显示的提示：这个对话由哪个应用建的、去应用里查看和继续。
 * 应用名取声明了这个 profile 的功能（`externalApp`），没有时用 profile 名；那个功能有视图时给「打开」。
 * 有待审批或模型提问时同输入框一样换成交互卡片，应用的会话照常能在这里作答。
 */
export function AppSessionNotice({ session, app, globalKeyboardNavigation }: { session: Session; app: SessionApp; globalKeyboardNavigation: boolean }) {
  const { interactions } = useApplication(), { t } = useCoreMessages(), features = useChatFeatures(), shell = useOptionalShell()
  const interacting = useStore(interactions.store, state => state.requests.some(item => item.sessionId === session.id))
  // 注册表与功能宿主的修订变了（插件启停、换语言）时重新取名称与视图
  useStore(features.registry.store)
  useStore(features.store, state => state.revision)
  const owner = features.externalApp(app.profile), name = owner?.name ?? app.profile, view = owner?.view
  // 占着输入框的位置：画中画停在下方的角时要像避开输入框一样避开它（含换成审批卡时），见 AgentView 的 AVOID_SELECTOR
  return <div data-agent-view-avoid className="react-composer-shell">
    {/* 同输入框：从卡片顶部往下实色遮住底下滚过的消息 */}
    <div className="react-composer-occlusion">
      {interacting
        ? <InteractionOverlay sessionId={session.id} globalKeyboardNavigation={globalKeyboardNavigation} />
        : <ComposerCard role="status" className="flex items-center gap-3 px-4 py-3">
          <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t('chat.appSession.notice', { name })}</p>
          {view && shell && <Button variant="outline" size="md" className="shrink-0" onClick={() => shell.openView(view)}>{t('chat.appSession.open', { name })}</Button>}
        </ComposerCard>}
    </div>
  </div>
}
