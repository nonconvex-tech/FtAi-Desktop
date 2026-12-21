import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { SIDEBAR_ROW_PADDING_X } from '@/components/app/sidebar/indent'
import { cn } from '@/lib/utils'

/**
 * 侧栏分区标题的外观：25px 高、14px 中等字重、三级文字色（对齐 Codex 侧栏分区标题），比 30px 的行矮 5px。
 * 高度取 `--app-shell-context-section-title-height`：粘顶分区头的滚动时间线（样式表里的 `.sidebar-sticky-heading`）
 * 按同一个值留出位置，两处必须一致，所以不在这里另写数值。
 */
const sectionTitleClass = `group/row flex h-(--app-shell-context-section-title-height) w-full items-center gap-1 ${SIDEBAR_ROW_PADDING_X} text-base font-medium leading-5 text-tertiary`

/** 分区标题行：放标题，行尾可以再放操作或聚合标记，本身不可点。主侧栏与设置侧栏的分组头都用它。 */
export const SidebarSectionTitle = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function SidebarSectionTitle(
  { className, ...props },
  ref,
) {
  return <div ref={ref} {...props} className={cn(sectionTitleClass, className)} />
})

/** 整行就是折叠开关的分区标题：左右留白也可点。 */
export const SidebarSectionButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'>>(function SidebarSectionButton(
  { className, ...props },
  ref,
) {
  return <button ref={ref} type="button" {...props} className={cn(sectionTitleClass, 'focus-ring rounded-md text-left', className)} />
})
