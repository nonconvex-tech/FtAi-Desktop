import type { HTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

/** 加载占位条；尺寸由调用方给。 */
export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className={cn('animate-pulse rounded-md bg-muted', className)} />
}
