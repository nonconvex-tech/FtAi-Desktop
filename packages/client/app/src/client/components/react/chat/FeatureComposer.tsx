import { createElement } from 'react'
import { useStore } from 'zustand'
import type { Session } from '@/types'
import { composerSessionOf } from '@/lib/composer-session'
import { useChatFeatures } from './context'
import { RemoteUnsupported } from './RemoteUnsupported'
import { SlotErrorBoundary } from '../SlotErrorBoundary'

/**
 * 插件挂在输入工具条上的控件，按注册顺序渲染，代际作为 key。
 * 状态区的插件行由 SendStatus 逐行渲染（要画行间分隔线，并在 `visible()` 抛错时只隐藏该行）。远程会话里（`unsupported` 是说明）插件的控件绑的是本机，照常显示、灰掉并说明，
 * 不让用户以为插件没装上。
 */
export function FeatureComposerToolbar({ session, unsupported }: { session: Pick<Session, 'id' | 'pending' | 'ephemeralKind'>; unsupported?: string | null }) {
  const host = useChatFeatures(),
    snapshot = useStore(host.registry.store)
  const target = composerSessionOf(session)
  const controls = snapshot.registrations.flatMap(({ feature, serial }) => {
    const component = feature.composer?.toolbar
    return component
      ? [<SlotErrorBoundary key={serial} feature={feature} slot="composerToolbar">{createElement(component, { session: target })}</SlotErrorBoundary>]
      : []
  })
  if (!controls.length) return null
  if (unsupported) return <RemoteUnsupported reason={unsupported}><span className="inline-flex items-center gap-0.5">{controls}</span></RemoteUnsupported>
  return <>{controls}</>
}
export function FeatureChatOverlay({
  sessionId,
  blocked,
}: {
  sessionId: string
  blocked: boolean
}) {
  const host = useChatFeatures(),
    snapshot = useStore(host.registry.store)
  return (
    <>
      {snapshot.registrations.flatMap(({ feature, serial }) =>
        feature.chatOverlay
          ? [
              <SlotErrorBoundary key={serial} feature={feature} slot="chatOverlay">
                {createElement(feature.chatOverlay, { sessionId, blocked })}
              </SlotErrorBoundary>,
            ]
          : [],
      )}
    </>
  )
}
