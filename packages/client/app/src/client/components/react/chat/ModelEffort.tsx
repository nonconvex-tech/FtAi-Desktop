import { useEffect, useRef, useState } from 'react'
import * as Slider from '@radix-ui/react-slider'
import * as Primitive from '@radix-ui/react-dropdown-menu'
import { IconChevronRight } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSettingFailure } from '@/composables/react/useRemoteDevice'
import { useModelLock, useSessionModel, useSessionValue } from '@/composables/react/useSession'
import { EFFORT_LABELS, modelLabel } from '@/lib/model-selection'
import { cn } from '@/lib/utils'
import type { ActiveChatReasoningEffort } from '@/types'

/** 换视图时新的一页从上方淡入；刚打开菜单时浮层自己有动画，不再叠加。 */
export const VIEW_ENTER = 'animate-in fade-in-0 slide-in-from-top-2 duration-200 motion-reduce:animate-none'

/** 模型菜单的第一页：当前模型（点它换到列表）与推理强度滑杆。拖动只预览，松手才生效，菜单不收起。 */
export function ModelEffort({ sessionId, options, value, entering, close, chooseModel }: {
  sessionId: string
  /** 可选的档位，没得选时为空。 */
  options: readonly ActiveChatReasoningEffort[]
  value: ActiveChatReasoningEffort
  entering: boolean
  close(): void
  chooseModel(): void
}) {
  const { workspace } = useApplication(), { t } = useCoreMessages()
  const { provider, model, subscription } = useSessionModel(sessionId), { busy, locked } = useModelLock(sessionId),
    failed = useSettingFailure(useSessionValue(sessionId, (session) => session.device))
  const [preview, setPreview] = useState<ActiveChatReasoningEffort | null>(null),
    shown = options.indexOf(preview ?? value)
  const slider = useRef<HTMLSpanElement>(null), toggle = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // 菜单打开时会先把焦点放到自己身上，等它放完再移到滑杆
    const frame = requestAnimationFrame(() => slider.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [])
  async function commit(next: ActiveChatReasoningEffort) {
    const saved = await workspace.selectEffort(sessionId, next).catch(() => false)
    // 到这时才按实际生效的显示：键盘调档时滑杆先报确定、后报变化，提早清掉会被盖回来
    setPreview((current) => (current === next ? null : current))
    if (!saved) failed('chat.composer.effortChangeFailed')
  }
  return (
    <div className={entering ? VIEW_ENTER : undefined}>
      {/* 切换行只包住文字，hover 底色贴着内容居中；用原语避开基础菜单项的内边距与字号。 */}
      <Primitive.Item
        ref={toggle}
        className="mx-auto my-0.5 flex w-fit max-w-full cursor-default select-none flex-col items-center rounded-md px-2 py-1 outline-none data-[highlighted]:bg-accent/80"
        aria-label={t('chat.composer.chooseModel')}
        onSelect={(event) => {
          event.preventDefault()
          chooseModel()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' || !slider.current) return
          event.preventDefault()
          slider.current.focus()
        }}
      >
        {options.length > 0 && <span className="text-sm font-medium text-primary">{t(EFFORT_LABELS[preview ?? value])}</span>}
        <span className="flex min-w-0 max-w-full items-center gap-0.5 text-xs text-muted-foreground">
          <span className="truncate">{provider && model && modelLabel([provider], { providerName: provider.name, model: model.id })}</span>
          <IconChevronRight className="size-3 shrink-0" />
        </span>
      </Primitive.Item>
      {options.length > 0 && (
        <div className="px-2 pb-1.5 pt-1">
          <Slider.Root
            className="relative flex h-7 w-full touch-none select-none items-center"
            value={[shown]}
            min={0}
            max={options.length - 1}
            step={1}
            onValueChange={([index]) => setPreview(options[index])}
            onValueCommit={([index]) => { void commit(options[index]) }}
          >
            <Slider.Track className="react-effort-track relative h-6 flex-1 overflow-hidden rounded-full bg-switch-track">
              <Slider.Range className="absolute h-full rounded-l-full bg-primary" />
              {options.map((option, index) => {
                const percent = (index / (options.length - 1)) * 100
                return (
                  <span
                    key={option}
                    className={cn('react-effort-tick', index <= shown ? 'bg-primary-foreground/30' : 'bg-muted-foreground/50')}
                    // 刻度对齐滑块中心：两端各让出半个滑块（14px）
                    style={{ left: `calc(${percent}% + ${14 - (percent / 50) * 14}px)` }}
                  />
                )
              })}
            </Slider.Track>
            <Slider.Thumb
              ref={slider}
              className="react-effort-thumb top-0 block size-7 rounded-full focus-ring"
              aria-label={t('chat.composer.reasoningEffort')}
              aria-valuetext={t(EFFORT_LABELS[preview ?? value])}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  close()
                } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                  event.preventDefault()
                  event.stopPropagation()
                  toggle.current?.focus()
                }
              }}
            />
          </Slider.Root>
        </div>
      )}
      {subscription && <subscription.Usage />}
      {/* 菜单展示后续消息的配置，当前生成继续使用已提交的模型和推理强度。 */}
      {busy && (
        <p className="mt-1 border-t border-border/60 px-2 pb-1 pt-2 text-center text-xs text-muted-foreground">
          {t(locked ? 'chat.composer.subscriptionModelLocked' : 'chat.composer.modelChangesApplyToNextMessage')}
        </p>
      )}
    </div>
  )
}
