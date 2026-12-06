import type { ReactElement } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/**
 * 远程会话里不支持的入口（lib/session-location.ts 的 REMOTE_UNSUPPORTED）：照常显示、灰掉，悬停或聚焦时说明原因。
 * 里面的控件放在 inert 里不可操作，外层可聚焦，键盘用户也能读到原因。
 */
export function RemoteUnsupported({ reason, children }: { reason: string; children: ReactElement }) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <span role="button" tabIndex={0} aria-disabled="true" aria-label={reason} className="inline-flex cursor-not-allowed rounded-full opacity-50 soft-ring focus-visible:soft-ring-active" data-remote-unsupported>
        <span className="inline-flex" {...{ inert: '' }}>{children}</span>
      </span>
    </TooltipTrigger>
    <TooltipContent side="top" className="max-w-64">{reason}</TooltipContent>
  </Tooltip>
}
