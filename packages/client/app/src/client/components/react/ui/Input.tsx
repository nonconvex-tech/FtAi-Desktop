import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@ftai/design-system'

/** 使用 React 原生 value/defaultValue/onChange 语义，保留输入法、原生校验与 DOM ref。 */
export const Input = forwardRef<HTMLInputElement, ComponentPropsWithoutRef<'input'>>(function Input({ className, ...props }, ref) {
  return <input {...props} ref={ref} className={cn(
    'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm soft-ring focus-visible:border-ring/70 focus-visible:soft-ring-active file:border-0 file:bg-transparent file:text-foreground file:text-sm file:font-medium placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
    className,
  )} />
})
