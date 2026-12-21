import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { Session } from '@/types'
import { ComposerCard } from './ComposerCard'
import { InteractionOverlay } from './InteractionOverlay'

/**
 * 会话用的 Agent 预设不在了（注册它的插件停用、卸载）时在输入框的位置显示的提示（stores/react/agent-presets.ts 的 presetMissing）：
 * 对话照常能看，不能接着发；插件重新启用后输入框回来。有待审批或模型提问时同输入框一样换成交互卡片。外壳同 AppSessionNotice。
 */
export function PresetNotice({ session, preset, globalKeyboardNavigation }: { session: Session; preset: string; globalKeyboardNavigation: boolean }) {
  const { interactions } = useApplication(), { t } = useCoreMessages()
  const interacting = useStore(interactions.store, state => state.requests.some(item => item.sessionId === session.id))
  return <div data-agent-view-avoid className="react-composer-shell">
    <div className="react-composer-occlusion">
      {interacting
        ? <InteractionOverlay sessionId={session.id} globalKeyboardNavigation={globalKeyboardNavigation} />
        : <ComposerCard role="status" className="flex items-center gap-3 px-4 py-3">
          <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t('chat.agentPreset.missing', { preset })}</p>
        </ComposerCard>}
    </div>
  </div>
}
