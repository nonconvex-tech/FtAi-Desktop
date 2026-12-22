import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** 设置页与功能页共用的居中内容列：同宽，从功能页进设置再返回时内容不会左右跳。 */
export function PageColumn({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mx-auto w-full max-w-185', className)}>{children}</div>
}
