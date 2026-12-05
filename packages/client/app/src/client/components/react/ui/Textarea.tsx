import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@ftai/design-system'

/** 原生多行输入，保留输入法、长度限制和焦点环。 */
export const Textarea = forwardRef<HTMLTextAreaElement, ComponentPropsWithoutRef<'textarea'>>(function Textarea({ className, ...props }, ref) {
  return <textarea {...props} ref={ref} className={cn('flex min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm soft-ring focus-visible:border-ring/70 focus-visible:soft-ring-active placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50', className)} />
})
