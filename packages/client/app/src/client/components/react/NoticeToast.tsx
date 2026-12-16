import { Fragment, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconAlertCircle, IconCircleCheck, IconX } from '@tabler/icons-react'
import { useNotice } from '@/composables/react/useNotice'
import { useMessages } from '@/composables/react/useMessages'
import { cn } from '@/lib/utils'
import type { ReactApplication } from '@/stores/react/application'
import type { Notice, NoticeType } from '@/types/notice'
import { Button } from './ui/Button'
import { logger } from '@/lib/logger'

const LEAVE_MS = 150

/** 纯提示（不带操作）按类型着色；用边框与前景色表达，底仍是浮层底色。 */
const PLAIN_TONE: Record<NoticeType, string> = {
  success: 'border border-success/30 bg-popover text-success',
  error: 'border border-destructive/30 bg-popover text-destructive',
}

/**
 * 只消费已有提示生命周期；门户避开主内容裁切，操作回调仍由 controller 按提示 id 保护。
 * 两种几何：page 模式在窗口 top-12 居中、按内容撑宽，账号页整体用它，部分设置子页与反馈弹窗由单条提示带 `page`；
 * 其余在窗口 top-4 居中。z-[120] 让提示盖过模态弹窗。进场 150ms 上滑淡入，离场反向，离场动画结束后卸载。
 */
export function NoticeToast({ application, page = false }: { application: ReactApplication; page?: boolean }) {
  const controller = application.foundation.notices
  const { notice } = useNotice(controller), messages = application.foundation.messages
  useMessages(messages)
  // 离场动画期间保留最后一条提示；新提示到来时直接接替同一节点，不重播进场。
  const [shown, setShown] = useState<Notice | null>(notice)
  if (notice && notice !== shown) setShown(notice)
  const leaving = !notice && !!shown
  // 离场卸载以动画结束为准，定时器兜底：动画未运行（如被禁用）时也不会残留拦截指针的提示。
  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => setShown(null), LEAVE_MS)
    return () => window.clearTimeout(timer)
  }, [leaving])
  const current = notice ?? shown
  if (!current) return null
  const run = (index: number) => {
    try { controller.runAction(current.id, index) } catch (error) {
      logger.error('[react:notice] action failed', error)
      controller.showNotice('error', messages.t('shell.noticeActionFailed'))
    }
  }
  const actions = current.actions?.map((action, index) => <button key={index} type="button" className="focus-ring rounded-sm font-medium text-primary hover:underline" onClick={() => run(index)}>{action.label}</button>) ?? []
  const plain = !actions.length
  return createPortal(<div role="status" aria-live="polite" aria-atomic="true" className={cn(
    'react-foundation-notice surface-card z-[120] flex items-center gap-2 px-3 py-2 text-sm',
    page || current.page ? 'fixed left-1/2 top-12 w-max max-w-[min(48rem,90vw)] -translate-x-1/2' : 'fixed left-1/2 top-4 -translate-x-1/2',
    // 带操作的提示要能点：门户到 body 后不是拖窗区域的后代，自己退出拖窗；纯提示不接收指针，下面照样能拖。
    plain ? 'pointer-events-none rounded-lg' : 'window-no-drag pointer-events-auto rounded-full border border-border bg-popover text-foreground',
    plain && PLAIN_TONE[current.type],
    leaving ? 'animate-out fade-out-0 slide-out-to-top-2 fill-mode-forwards duration-150 ease-in' : 'animate-in fade-in-0 slide-in-from-top-2 duration-150 ease-out',
  )} onAnimationEnd={() => { if (leaving) setShown(null) }}>
    {plain && (current.type === 'success' ? <IconCircleCheck aria-hidden="true" className="size-4 shrink-0" /> : <IconAlertCircle aria-hidden="true" className="size-4 shrink-0" />)}
    {current.messageKey
      ? <span className="min-w-0 break-words">{messages.renderParts(current.messageKey, { action1: actions[0] ?? null, action2: actions[1] ?? null }).map((part, index) => <Fragment key={index}>{part}</Fragment>)}</span>
      : <span>{current.message}</span>}
    {!current.messageKey && actions}
    {!plain && <Button variant="ghost" size="icon-xs" className="-mr-1 shrink-0" aria-label={messages.t('common.close')} onClick={() => current.dismiss('close')}><IconX aria-hidden="true" className="size-3.5" /></Button>}
  </div>, document.body)
}
