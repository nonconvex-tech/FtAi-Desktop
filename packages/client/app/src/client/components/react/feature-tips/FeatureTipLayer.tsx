import { useEffect, useId, useLayoutEffect, useMemo, useState } from 'react'
import * as Primitive from '@radix-ui/react-popover'
import { useStore } from 'zustand'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ShellTip, ShellTips } from '@/stores/react/shell-tips'
import { Button } from '@ftai/design-system'
import { EscapeLayer } from '../ui/EscapeLayer'
import { usePortalContainer } from '../ui/PortalContainer'

/** 排队与时机归 store（stores/react/shell-tips.ts）；这里只把当前那条画在它的锚点旁边。整个应用只挂一处。 */
export function FeatureTipLayer({ tips }: { tips: ShellTips }) {
  const tip = useStore(tips.store, state => state.current)
  const anchor = useAnchor(tip?.anchor ?? null)
  if (!tip || !anchor) return null
  return <FeatureTipCard key={tip.key} tip={tip} anchor={anchor} onDismiss={() => tips.dismiss(tip.key)} onAction={() => tips.act(tip.key)} onEscape={() => tips.escape(tip.key)} />
}

/**
 * 锚点元素：在 DOM 里且有布局盒（没被 display:none 藏起）才算在屏幕上；锚点自己的菜单展开着（如模型选择器，`aria-expanded`）
 * 时也让开，免得卡片叠在菜单上，菜单收起后再出。只在有提示要出时观察 DOM 变化。
 */
function useAnchor(name: string | null) {
  const [element, setElement] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!name) { setElement(null); return }
    const selector = `[data-feature-tip="${CSS.escape(name)}"]`
    const find = () => {
      const found = document.querySelector<HTMLElement>(selector)
      setElement(found && found.getClientRects().length > 0 && found.getAttribute('aria-expanded') !== 'true' ? found : null)
    }
    find()
    const observer = new MutationObserver(find)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
    return () => observer.disconnect()
  }, [name])
  return element
}

function FeatureTipCard({ tip, anchor, onDismiss, onAction, onEscape }: { tip: ShellTip; anchor: HTMLElement; onDismiss(): void; onAction(): void; onEscape(): void }) {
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
  // 不抢焦点、点外面不关：用户正在打字或点别处时卡片原地等着，只有按钮与 Esc 关闭它。
  return <Primitive.Root open onOpenChange={open => { if (!open) onEscape() }}>
    <Primitive.Anchor virtualRef={virtualRef} />
    <EscapeLayer>{revision => <Primitive.Portal container={container}>
      <Primitive.Content
        side={tip.side ?? 'right'}
        align="center"
        sideOffset={10}
        collisionPadding={8}
        aria-labelledby={tip.title ? titleId : undefined}
        aria-label={!tip.title && tip.label ? t(tip.label) : undefined}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}
        data-react-escape-layer=""
        data-react-escape-revision={revision}
        className="feature-tip-card window-no-drag-clip z-50 w-64 rounded-surface p-4 outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 motion-reduce:animate-none"
      >
        {tip.title ? <>
          <h2 id={titleId} className="text-sm font-semibold">{t(tip.title)}</h2>
          <p className="mt-1 text-xs leading-5 text-primary-foreground/85">{t(tip.description, tip.params)}</p>
        </> : <p className="text-xs leading-5 text-primary-foreground">{t(tip.description, tip.params)}</p>}
        <div className="mt-3 flex justify-end gap-1">
          <Button size="md" variant="ghost" className="text-primary-foreground/90 hover:bg-primary-foreground/15 hover:text-primary-foreground active:bg-primary-foreground/20" onClick={onDismiss}>{t(tip.dismissLabel)}</Button>
          {/* 主色卡片上的反色按钮：白底配主色字（主色压白字的反面，对比相同）；不能用 text-link，深色下链接色是浅蓝，压白底不够对比。 */}
          <Button variant="primary" size="md" className="bg-primary-foreground text-primary shadow-none hover:bg-primary-foreground/90 active:bg-primary-foreground/80" onClick={onAction}>{t(tip.actionLabel)}</Button>
        </div>
        <Primitive.Arrow width={14} height={7} className="fill-primary" />
      </Primitive.Content>
    </Primitive.Portal>}</EscapeLayer>
  </Primitive.Root>
}
