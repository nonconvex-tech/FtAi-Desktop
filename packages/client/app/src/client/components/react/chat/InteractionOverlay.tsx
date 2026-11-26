import { useEffect, useState } from 'react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { ApprovalCard } from './ApprovalCard'
import { QuestionCard } from './QuestionCard'
import '@/styles/react-interactions.css'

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
    <div className="react-agent-interactions agent-interaction-overlay">
      <div
        key={current.id}
        className={
          'agent-interaction-switch min-w-0 w-full' +
          (leaving ? ' is-leaving' : '')
        }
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
