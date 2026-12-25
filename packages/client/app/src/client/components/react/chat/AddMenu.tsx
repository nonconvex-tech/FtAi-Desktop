import { memo } from 'react'
import { useStore } from 'zustand'
import { IconPaperclip, IconPlus, IconSearch } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useRemoteUnsupported, useSettingFailure } from '@/composables/react/useRemoteDevice'
import { useSessionValue } from '@/composables/react/useSession'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'
import { DropdownMenuItem } from '../ui/DropdownMenu'
import { Switch } from '../ui/Switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { DataSourceMenu } from './DataSourceMenu'
import { RemoteUnsupported } from './RemoteUnsupported'
import { ToolbarMenu, type ToolbarMenuEvents } from './ToolbarMenu'

/** 联网搜索是一行带开关的普通行而不是菜单项：从下一次模型请求起生效，运行中也能切换。 */
function WebSearchRow({ sessionId }: { sessionId: string }) {
  const { workspace, identity } = useApplication(), { t } = useCoreMessages(), failed = useSettingFailure()
  // 以 FtAi 账号发出，登录了就能用，与会话选的模型无关（宿主插件 web-search 同样按登录态开放工具）；没登录时不显示
  const signedIn = useStore(identity, (state) => !!state.account?.user)
  const enabled = useSessionValue(sessionId, (session) => session.webSearchEnabled === true) ?? false
  const updating = useStore(workspace.store, (state) => state.updatingSettings.has(`${sessionId}:webSearchEnabled`))
  if (!signedIn) return null
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex items-center justify-between gap-3 rounded-sm px-2 py-2 text-sm">
          <span className="flex min-w-0 items-center gap-2">
            <IconSearch className={cn('size-4 shrink-0', enabled ? 'text-foreground' : 'text-muted-foreground')} />
            <span className="min-w-0 truncate">{t('chat.composer.webSearch')}</span>
          </span>
          <Switch
            size="sm"
            checked={enabled}
            disabled={updating}
            aria-label={t('chat.composer.webSearch')}
            onCheckedChange={(value) => { void workspace.setWebSearch(sessionId, value).then((saved) => { if (!saved) failed() }) }}
          />
        </div>
      </TooltipTrigger>
      <TooltipContent side="top">
        {updating
          ? t('chat.composer.webSearchUpdating')
          : t('chat.composer.webSearchState', { state: t(enabled ? 'chat.composer.enabled' : 'chat.composer.disabled') })}
      </TooltipContent>
    </Tooltip>
  )
}

/** 「+」菜单：附件、数据、联网搜索。远程设备上的对话只有附件；那台设备太旧、收不了附件时整个按钮灰掉并说明。 */
export const AddMenu = memo(function AddMenu({ sessionId, attach, onOpenChange }: ToolbarMenuEvents & { sessionId: string; attach(): void }) {
  const { t } = useCoreMessages(), device = useSessionValue(sessionId, (session) => session.device)
  const refused = useRemoteUnsupported({ device })('attachments')
  const button = <Button variant="ghost" size="icon-sm" aria-label={t('chat.composer.addContent')}><IconPlus /></Button>
  if (refused !== null) return <RemoteUnsupported reason={refused}>{button}</RemoteUnsupported>
  return (
    <ToolbarMenu trigger={button} className="w-44" onOpenChange={onOpenChange}>
      <DropdownMenuItem onSelect={attach}>
        <IconPaperclip />
        <span>{t('chat.composer.attachFile')}</span>
      </DropdownMenuItem>
      {device === undefined && <DataSourceMenu sessionId={sessionId} />}
      {device === undefined && <WebSearchRow sessionId={sessionId} />}
    </ToolbarMenu>
  )
})
