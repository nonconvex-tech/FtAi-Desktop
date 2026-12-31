import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { Button, Tooltip, TooltipContent, TooltipTrigger } from '@ftai/plugin-sdk/app'

/** 一个图标按钮：带 tooltip 与可访问名称。 */
export function IconButton({ label, children, ...props }: { label: string; children: ReactNode } & ComponentPropsWithoutRef<'button'>) {
  return <Tooltip><TooltipTrigger asChild>
    <Button variant="ghost" size="icon-sm" aria-label={label} {...props}>{children}</Button>
  </TooltipTrigger><TooltipContent side="bottom">{label}</TooltipContent></Tooltip>
}
