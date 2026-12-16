import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'
import { FIELD } from './field-styles'

/** 原生多行输入，保留输入法、长度限制和焦点环。 */
export const Textarea = forwardRef<HTMLTextAreaElement, ComponentPropsWithoutRef<'textarea'>>(function Textarea({ className, ...props }, ref) {
  return <textarea {...props} ref={ref} className={cn('flex min-h-20 px-3 py-2', FIELD, className)} />
})
