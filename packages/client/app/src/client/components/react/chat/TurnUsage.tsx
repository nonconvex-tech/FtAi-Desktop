import { IconInfoCircle } from '@tabler/icons-react'
import { useStore } from 'zustand'
import type { TurnUsage } from '@/types'
import { modelLabel } from '@/lib/model-selection'
import { modelsOn } from '@/stores/react/workspace'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button } from '../ui/Button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/Popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/**
 * 回答操作行的「模型与用量」：点开看这一轮用的模型与 token 数，规则见 docs/features/chat-turn-usage.md。
 * 模型名按当前的模型目录显示（同输入框），目录里没有了就显示 id；接口没报用量时数字显示成破折号。
 * 按钮同完成时间，悬停在这条回答上才出现（最后一条也是）；弹层开着时保持显示，免得锚点消失。
 */
export function TurnUsageButton({ sessionId, usage }: { sessionId: string; usage: TurnUsage }) {
  const { t, n } = useCoreMessages(), application = useApplication()
  // 远程会话的模型名取那台设备的目录
  const providers = useStore(application.workspace.store, state => modelsOn(state, state.sessions.get(sessionId)?.device).models.providers)
  const tokens = usage.tokens
  const count = (value: number | undefined) => value === undefined ? '—' : n(value)
  const title = t('chat.message.usage.title')
  return <Popover>
    <Tooltip><TooltipTrigger asChild><PopoverTrigger asChild>
      <Button size="icon-2xs" variant="ghost" className="invisible size-5 text-muted-foreground/80 group-hover:visible aria-expanded:visible" aria-label={title}><IconInfoCircle className="size-3.5" aria-hidden="true" /></Button>
    </PopoverTrigger></TooltipTrigger><TooltipContent side="top">{title}</TooltipContent></Tooltip>
    <PopoverContent side="top" align="start" className="w-64 p-2.5" data-turn-usage="">
      <div className="mb-1.5 text-xs font-medium">{title}</div>
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t('chat.message.usage.model')}</dt>
        <dd className="min-w-0 text-right">{usage.models.length ? usage.models.map(model => <div key={model.providerName + '/' + model.model} className="break-words">{modelLabel(providers, { providerName: model.providerName, model: model.model })}</div>) : '—'}</dd>
        <dt className="text-muted-foreground">{t('chat.message.usage.input')}</dt>
        <dd className="text-right tabular-nums">{count(tokens?.inputTokens)}</dd>
        {!!tokens?.cachedInputTokens && <>
          <dt className="pl-2 text-muted-foreground">{t('chat.message.usage.cached')}</dt>
          <dd className="text-right tabular-nums text-muted-foreground">{n(tokens.cachedInputTokens)}</dd>
        </>}
        <dt className="text-muted-foreground">{t('chat.message.usage.output')}</dt>
        <dd className="text-right tabular-nums">{count(tokens?.outputTokens)}</dd>
        <dt className="text-muted-foreground">{t('chat.message.usage.total')}</dt>
        <dd className="text-right font-medium tabular-nums">{count(tokens && tokens.inputTokens + tokens.outputTokens)}</dd>
      </dl>
    </PopoverContent>
  </Popover>
}
