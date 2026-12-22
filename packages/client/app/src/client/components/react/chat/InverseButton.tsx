import { forwardRef } from 'react'
import { cn } from '@/lib/utils'
import { Button, type ButtonProps } from '../ui/Button'

/**
 * 对话区的主操作：发送、批准、确认答案、保存批注。反色实底，不用主色。
 * 没有做成 `Button` 的变体：`Button` 的档位同时是插件 SDK 的公开接口，这个外观只在对话区用。
 */
export const InverseButton = forwardRef<HTMLButtonElement, Omit<ButtonProps, 'variant'>>(function InverseButton({ className, ...props }, ref) {
  return <Button ref={ref} {...props} className={cn('bg-foreground text-background shadow-none hover:bg-foreground/90 active:bg-foreground/80', className)} />
})
