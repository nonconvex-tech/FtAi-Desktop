import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cn } from '@/lib/utils'
import { buttonAppearance, type ButtonVariants } from '@/components/ui/button/variants'

export type ButtonProps = ComponentPropsWithoutRef<'button'> & ButtonVariants & { asChild?: boolean }

/** 默认不提交表单；需要提交的调用方显式传 type="submit"。asChild 由 Radix 合并事件与 ref。 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { asChild = false, variant, size, type, className, ...props }, ref,
) {
  const Component = asChild ? Slot : 'button'
  return <Component {...props} ref={ref} type={asChild ? type : type ?? 'button'}
    className={cn(buttonAppearance({ variant, size }), 'soft-ring focus-visible:soft-ring-active', className)} />
})
