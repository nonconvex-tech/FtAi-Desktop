import { memo } from 'react'
import { useStore } from 'zustand'
import { IconUserCircle } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSessionValue } from '@/composables/react/useSession'
import { onRemoteDevice } from '@/lib/session-location'
import { noAgentPresets, presetDescription, presetName, presetsSelectable } from '@/stores/react/agent-presets'
import { Button } from '../ui/Button'
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../ui/DropdownMenu'
import { ToolbarMenu, type ToolbarMenuEvents } from './ToolbarMenu'

/** Agent 预设：只在还没建的本机新对话里、有两个以上预设时出现；建立时随会话交给宿主，之后不能换。 */
export const PresetMenu = memo(function PresetMenu({ sessionId, onOpenChange }: ToolbarMenuEvents & { sessionId: string }) {
  const { workspace, agentPresets } = useApplication(), { t } = useCoreMessages()
  const roster = useStore(agentPresets?.store ?? noAgentPresets, (state) => state.roster),
    offered = useSessionValue(sessionId, (session) => !!session.pending && !onRemoteDevice(session)),
    chosen = useSessionValue(sessionId, (session) => session.agentPreset)
  if (!offered || !presetsSelectable(roster)) return null
  const { presets, defaultId } = roster, current = presets.find((preset) => preset.id === (chosen ?? defaultId)) ?? presets[0]!
  return (
    <ToolbarMenu
      className="w-max min-w-64 max-w-80"
      onOpenChange={onOpenChange}
      trigger={
        <Button variant="ghost" size="sm" aria-label={t('chat.composer.agentPreset.selectCurrent', { preset: presetName(current, t) })}>
          <IconUserCircle />
          <span className="composer-toolbar-detail">{presetName(current, t)}</span>
        </Button>
      }
    >
      <DropdownMenuLabel>{t('chat.composer.agentPreset.label')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={current.id}>
        {presets.map((preset) => {
          const description = presetDescription(preset, t)
          return (
            // 选的就是默认预设时不记，宿主按建立时的默认定下
            <DropdownMenuRadioItem key={preset.id} value={preset.id} onSelect={() => { workspace.setAgentPreset(sessionId, preset.id === defaultId ? undefined : preset.id) }}>
              <div className="min-w-0 flex-1">
                <div className="font-medium">{presetName(preset, t)}</div>
                {description && <span className="block text-xs text-muted-foreground">{description}</span>}
              </div>
            </DropdownMenuRadioItem>
          )
        })}
      </DropdownMenuRadioGroup>
    </ToolbarMenu>
  )
})
