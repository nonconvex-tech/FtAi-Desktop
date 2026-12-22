import { useEffect, useState } from 'react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { cn } from '@/lib/utils'
import { ApprovalCard } from './ApprovalCard'
import { QuestionCard } from './QuestionCard'

export function InteractionOverlay({
  sessionId,
  globalKeyboardNavigation = true,
}: {
  sessionId: string
  globalKeyboardNavigation?: boolean
}) {
  const { interactions } = useApplication()
  const request = useStore(interactions.store, (state) =>
    state.requests.find((item) => item.sessionId === sessionId),
  )
  // 先出后进：队首换成别的请求（或被答完）时，旧卡先播离场动画，
  // 播完才换上新卡；同一请求的新快照直接接替。减少动态时没有 animationend，立即替换。
  const [shown, setShown] = useState(request)
  const leaving = !!shown && shown.id !== request?.id
  useEffect(() => {
    if (shown?.id === request?.id) {
      if (shown !== request) setShown(request)
    } else if (
      !shown ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      setShown(request)
  }, [request, shown])
  const current = leaving ? shown : request
  if (!current) return null
  // 离场期间不响应操作，也不注册审批的全局键盘导航。
  return (
    // 四边负外边距抵消内边距：滚动容器不裁掉卡片阴影，也不额外撑开与输入框的距离。
    <div className="-m-2 flex max-h-[60vh] min-w-0 flex-col overflow-x-hidden overflow-y-auto p-2">
      <div
        key={current.id}
        className={cn(
          'w-full min-w-0 animation-duration-160 ease-(--app-motion-ease) motion-reduce:animate-none',
          leaving
            ? 'animate-out fade-out-0 slide-out-to-bottom-1.5 zoom-out-99 fill-mode-forwards'
            : 'animate-in fade-in-0 slide-in-from-bottom-1.5 zoom-in-99',
        )}
        {...(leaving ? { inert: '' } : {})}
        onAnimationEnd={(event) => {
          if (leaving && event.target === event.currentTarget)
            setShown(request)
        }}
      >
        {current.type === 'approval' ? (
          <ApprovalCard
            request={current}
            globalKeyboardNavigation={globalKeyboardNavigation && !leaving}
          />
        ) : (
          <QuestionCard request={current} />
        )}
      </div>
    </div>
  )
}
