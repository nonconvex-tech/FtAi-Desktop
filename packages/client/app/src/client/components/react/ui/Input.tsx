import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'
import { FIELD, FIELD_SIZE, type FieldSize } from './field-styles'

export type InputProps = Omit<ComponentPropsWithoutRef<'input'>, 'size'> & {
  /** md 32px（默认）、sm 28px，与按钮同档。 */
  size?: FieldSize
}

/** 使用 React 原生 value/defaultValue/onChange 语义，保留输入法、原生校验与 DOM ref。外观见 field-styles.ts。 */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ className, size = 'md', ...props }, ref) {
  return <input {...props} ref={ref} className={cn(
    'flex py-1',
    FIELD,
    FIELD_SIZE[size],
    'file:border-0 file:bg-transparent file:text-foreground file:text-sm file:font-medium',
    className,
  )} />
})
