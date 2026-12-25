import { memo } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconTarget, IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useRemoteUnsupported } from '@/composables/react/useRemoteDevice'
import { useSessionModel, useSessionValue } from '@/composables/react/useSession'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { AddMenu } from './AddMenu'
import { ContextProgress } from './ContextProgress'
import { FeatureComposerToolbar } from './FeatureComposer'
import { ModelMenu } from './ModelMenu'
import { PermissionMenu } from './PermissionMenu'
import { PresetMenu } from './PresetMenu'
import { SendControls } from './SendControls'

/** 正在拟定 Goal 的标记，可以取消。侧聊没有 Goal。 */
function GoalDraft({ sessionId }: { sessionId: string }) {
  const { workspace, composer } = useApplication(), { t } = useCoreMessages()
  const drafting = useStore(workspace.drafts.store, (state) => !!state.drafts.get(sessionId)?.draftGoal),
    sideChat = useSessionValue(sessionId, (session) => session.ephemeralKind === 'sideChat'),
    { subscription } = useSessionModel(sessionId)
  if (!drafting || sideChat) return null
  return (
    <div className="flex h-7 items-center gap-1 rounded-full bg-muted pl-2 pr-1 text-sm font-normal text-foreground">
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex items-center gap-1.5">
            <IconTarget className="size-3.5 text-muted-foreground" />
            <span>{t('chat.composer.goalDraftLabel')}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{t(subscription ? 'chat.composer.subscriptionGoalUnsupported' : 'chat.composer.goalDraftTooltip')}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={t('chat.composer.goalDraftCancel')} onClick={() => composer.setGoal(sessionId, false)}><IconX /></Button>
        </TooltipTrigger>
        <TooltipContent side="top">{t('chat.composer.goalDraftCancel')}</TooltipContent>
      </Tooltip>
    </div>
  )
}

/** 插件挂在工具条上的控件；只在插件看得到的会话字段变化时重绘。 */
function PluginTools({ sessionId }: { sessionId: string }) {
  const session = useSessionValue(sessionId, useShallow(({ id, pending, ephemeralKind, device }) => ({ id, pending, ephemeralKind, device })))
  const unsupported = useRemoteUnsupported(session)
  return session ? <FeatureComposerToolbar session={session} unsupported={unsupported('pluginTools')} /> : null
}

/** 上下文用量环，设置里打开才显示。 */
function ContextUsage({ sessionId }: { sessionId: string }) {
  const { composer } = useApplication(), { model } = useSessionModel(sessionId)
  const enabled = useStore(composer.store, (state) => state.showContextUsage),
    sideChat = useSessionValue(sessionId, (session) => session.ephemeralKind === 'sideChat')
  return enabled && !sideChat ? <ContextProgress sessionId={sessionId} hasModel={!!model} /> : null
}

/** 输入框的工具条。这里只管排列，每个控件自己取数据、自己管开合，一个变了不牵动别的。 */
export const ComposerToolbar = memo(function ComposerToolbar({ sessionId, attach, onAddMenu, onMenu }: {
  sessionId: string
  attach(): void
  /** 「+」菜单开合。 */
  onAddMenu(open: boolean): void
  /** 其他菜单开合。 */
  onMenu(open: boolean): void
}) {
  return (
    <div className="composer-toolbar flex min-h-8 items-center justify-between gap-2 px-2 pb-2 pt-0.5">
      <div className="flex items-center gap-0.5 text-muted-foreground">
        <AddMenu sessionId={sessionId} attach={attach} onOpenChange={onAddMenu} />
        <PresetMenu sessionId={sessionId} onOpenChange={onMenu} />
        <PermissionMenu sessionId={sessionId} onOpenChange={onMenu} />
        <GoalDraft sessionId={sessionId} />
        <PluginTools sessionId={sessionId} />
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <ContextUsage sessionId={sessionId} />
        <ModelMenu sessionId={sessionId} onOpenChange={onMenu} />
        <SendControls sessionId={sessionId} />
      </div>
    </div>
  )
})
