import { useEffect, useId, useLayoutEffect, useMemo, useState } from 'react'
import * as Primitive from '@radix-ui/react-popover'
import { useStore } from 'zustand'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { FeatureTips } from '@/stores/react/feature-tips'
import type { ReactShell } from '@/stores/react/shell'
import { Button } from '../ui/Button'
import { EscapeLayer } from '../ui/EscapeLayer'
import { usePortalContainer } from '../ui/PortalContainer'
import { FEATURE_TIPS, type FeatureTip } from './tips'

/** 排队与时机归 store；这里只把当前那条画在它的锚点旁边。整个应用只挂一处。 */
export function FeatureTipLayer({ tips, shell }: { tips: FeatureTips; shell: ReactShell }) {
  const current = useStore(tips.store, state => state.current)
  const tip = FEATURE_TIPS.find(item => item.id === current)
  const anchor = useAnchor(tip?.anchor ?? null)
  if (!tip || !anchor) return null
  return <FeatureTipCard key={tip.id} tip={tip} anchor={anchor} onDismiss={() => tips.dismiss(tip.id)} onAction={() => { tips.dismiss(tip.id); tip.action.run(shell) }} />
}

/** 锚点元素：在 DOM 里且有布局盒（没被 display:none 藏起）才算在屏幕上；只在有引导要出时观察 DOM 变化。 */
function useAnchor(name: string | null) {
  const [element, setElement] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!name) { setElement(null); return }
    const selector = `[data-feature-tip="${CSS.escape(name)}"]`
    const find = () => {
      const found = document.querySelector<HTMLElement>(selector)
      setElement(found && found.getClientRects().length > 0 ? found : null)
    }
    find()
    const observer = new MutationObserver(find)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [name])
  return element
}

function FeatureTipCard({ tip, anchor, onDismiss, onAction }: { tip: FeatureTip; anchor: HTMLElement; onDismiss(): void; onAction(): void }) {
  const { t } = useCoreMessages()
  const container = usePortalContainer()
  const titleId = useId()
  const virtualRef = useMemo(() => ({ current: anchor }), [anchor])
  // 锚点上的呼吸光圈（样式见 index.css 的 [data-feature-tip-active]）。锚点由别的组件渲染，这里只加减一个
  // React 不管理的 data 属性，任何入口当锚点都不用改自己的代码。
  useEffect(() => {
    anchor.setAttribute('data-feature-tip-active', '')
    return () => anchor.removeAttribute('data-feature-tip-active')
  }, [anchor])
  // 不抢焦点、点外面不关：用户正在打字或点别处时卡片原地等着，只有按钮与 Esc 关闭它（关闭即看过）。
  return <Primitive.Root open onOpenChange={open => { if (!open) onDismiss() }}>
    <Primitive.Anchor virtualRef={virtualRef} />
    <EscapeLayer>{revision => <Primitive.Portal container={container}>
      <Primitive.Content
        side={tip.side ?? 'right'}
        align="center"
        sideOffset={10}
        collisionPadding={8}
        aria-labelledby={titleId}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}
        data-react-escape-layer=""
        data-react-escape-revision={revision}
        className="feature-tip-card window-no-drag-clip z-50 w-64 rounded-surface p-4 outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 motion-reduce:animate-none"
      >
        <h2 id={titleId} className="text-sm font-semibold">{t(tip.title)}</h2>
        <p className="mt-1 text-xs leading-5 text-primary-foreground/85">{t(tip.description)}</p>
        <div className="mt-3 flex justify-end gap-1">
          <Button size="xs" variant="ghost" className="text-primary-foreground/90 hover:bg-primary-foreground/15 hover:text-primary-foreground active:bg-primary-foreground/20" onClick={onDismiss}>{t('featureTips.dismiss')}</Button>
          <Button size="xs" className="bg-primary-foreground text-primary shadow-none hover:bg-primary-foreground/90 active:bg-primary-foreground/80" onClick={onAction}>{t(tip.action.label)}</Button>
        </div>
        <Primitive.Arrow width={14} height={7} className="fill-primary" />
      </Primitive.Content>
    </Primitive.Portal>}</EscapeLayer>
  </Primitive.Root>
}
