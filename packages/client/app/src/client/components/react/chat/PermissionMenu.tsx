import { memo } from 'react'
import { IconShield, IconShieldCheck, IconShieldExclamation } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSettingFailure } from '@/composables/react/useRemoteDevice'
import { useSessionModel, useSessionValue } from '@/composables/react/useSession'
import { modelPermission } from '@/lib/model-selection'
import { onRemoteDevice } from '@/lib/session-location'
import type { PermissionMode } from '@/types'
import { Button } from '../ui/Button'
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../ui/DropdownMenu'
import { ToolbarMenu, type ToolbarMenuEvents } from './ToolbarMenu'

const MODES: readonly { mode: PermissionMode; icon: typeof IconShield; label: string }[] = [
  { mode: 'request', icon: IconShield, label: 'chat.composer.requestApproval' },
  { mode: 'autoReview', icon: IconShieldCheck, label: 'chat.composer.autoReview' },
  { mode: 'full', icon: IconShieldExclamation, label: 'chat.composer.fullAccess' },
]

/** 权限模式。远程设备上的对话随第一条消息给出，之后那台设备不让改。 */
export const PermissionMenu = memo(function PermissionMenu({ sessionId, onOpenChange }: ToolbarMenuEvents & { sessionId: string }) {
  const { workspace, interactions } = useApplication(), { t } = useCoreMessages()
  const { provider, subscription } = useSessionModel(sessionId),
    device = useSessionValue(sessionId, (session) => session.device),
    chosen = useSessionValue(sessionId, (session) => session.permissionMode),
    locked = useSessionValue(sessionId, (session) => onRemoteDevice(session) && !session.pending),
    failed = useSettingFailure(device)
  const current = modelPermission(provider, chosen), { icon: Icon, label } = MODES.find((item) => item.mode === current)!
  async function select(mode: PermissionMode) {
    if (!(await workspace.setPermission(sessionId, mode))) return failed()
    // 换成完全访问后，这个对话里正等着的审批一并放行；等宿主应答期间又换走了就不放
    if (mode === 'full' && workspace.getSession(sessionId)?.permissionMode === 'full') interactions.acceptSessionApprovals(sessionId)
  }
  return (
    <ToolbarMenu
      className="w-max min-w-80"
      onOpenChange={onOpenChange}
      trigger={
        <Button variant="ghost" size="sm" disabled={locked} aria-label={t('chat.composer.selectPermissionModeCurrent', { mode: t(label) })}>
          {/* 完全访问只把盾牌图标标成警示色，文字与其他项同为次级灰。 */}
          <Icon className={current === 'full' ? 'text-warning' : undefined} />
          <span className="composer-toolbar-detail">{t(label)}</span>
        </Button>
      }
    >
      <DropdownMenuLabel>{t('chat.composer.permissionMode')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={current}>
        {MODES.map(({ mode, icon: Icon, label }) => {
          // 订阅不授权自动审批
          const refused = !!subscription && mode === 'autoReview'
          return (
            <DropdownMenuRadioItem key={mode} value={mode} variant={mode === 'full' ? 'warning' : 'default'} disabled={refused} onSelect={() => { void select(mode) }}>
              <Icon />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{t(label)}</div>
                <span className="text-xs text-muted-foreground">{t(refused ? 'chat.composer.subscriptionManualApproval' : `${label}Description`)}</span>
              </div>
            </DropdownMenuRadioItem>
          )
        })}
      </DropdownMenuRadioGroup>
    </ToolbarMenu>
  )
})
