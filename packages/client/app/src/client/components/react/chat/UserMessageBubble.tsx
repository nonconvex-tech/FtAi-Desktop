import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * 用户消息的气泡：无边框的极轻底色，圆角与输入框卡片一致。
 * 内边距在正文层而不是气泡：`collapsed` 的限高与底部渐隐只作用在正文上，气泡底色保持实色，`footer`（展开按钮）留在气泡内。
 * `data-user-bubble` 供消息导航条跳转后闪一下落点。
 */
export function UserMessageBubble({ collapsed = false, footer, children }: { collapsed?: boolean; footer?: ReactNode; children: ReactNode }) {
  return <div data-user-bubble="" className="rounded-3xl bg-user-message text-chat text-foreground">
    <div className={cn('text-selectable px-4 py-2.5', collapsed && 'max-h-42 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]')}>{children}</div>
    {footer && <div className="-mt-1 flex px-2 pb-1.5">{footer}</div>}
  </div>
}
