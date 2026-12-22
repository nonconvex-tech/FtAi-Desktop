import { forwardRef, useEffect, type ComponentPropsWithoutRef, type HTMLAttributes, type ReactNode } from 'react'
import * as Primitive from '@radix-ui/react-dialog'
import { IconX } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { openDialogs } from '@/lib/open-dialogs'
import { cn } from '@/lib/utils'
import { Button } from './Button'
import { EscapeLayer } from './EscapeLayer'
import { usePortalContainer } from './PortalContainer'

export const Dialog = Primitive.Root
export const DialogTrigger = Primitive.Trigger
export const DialogClose = Primitive.Close

// 内容固定由当前组件提供外壳与关闭按钮；只开放已经实现的组合，不接受会绕过 Portal 生命周期的强制挂载。
// overlayClassName 只给需要不同遮罩的全屏层用（如图片灯箱的深色遮罩），普通对话框沿用 --dialog-overlay。
// 宽度只用三档，调用处不写 max-w-*：sm 384px（单个确认）、md 448px（默认，普通表单）、lg 576px（列表与较长内容）。
const DIALOG_SIZE = { sm: 'max-w-sm', md: 'max-w-md', lg: 'max-w-xl' } as const
export type DialogContentProps = Omit<ComponentPropsWithoutRef<typeof Primitive.Content>, 'asChild' | 'forceMount'> & { hideClose?: boolean; overlayClassName?: string; size?: keyof typeof DIALOG_SIZE }

export const DialogContent = forwardRef<HTMLDivElement, DialogContentProps>(function DialogContent(
  { children, className, hideClose = false, overlayClassName, size = 'md', ...props }, ref,
) {
  const { t } = useCoreMessages()
  const container = usePortalContainer()
  return <EscapeLayer>{revision => <Primitive.Portal container={container}>
    <Primitive.Overlay className={cn('fixed inset-0 z-50 bg-[var(--dialog-overlay)] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 motion-reduce:animate-none!', overlayClassName)} />
    {/* 保留 Radix 的自动聚焦、模态约束和 Trigger 焦点恢复；容器只清 outline，不影响内部聚焦环。
        门户到 body 后不是拖窗区域的后代，盖在上面也点不到，内容自己退出拖窗；遮罩不退出，弹窗打开时窗口仍能拖。 */}
    <Primitive.Content {...props} data-react-escape-layer="" data-react-escape-revision={revision} ref={ref} className={cn(
      'window-no-drag-clip rounded-surface modal-card outline-none fixed left-1/2 top-1/2 z-50 grid w-full max-h-[calc(100dvh-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto wrap-break-word bg-background p-6 duration-200 [&>*]:min-w-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 motion-reduce:animate-none!', DIALOG_SIZE[size], className,
    )}>
      <DialogOpenMark />
      {children}
      {!hideClose && <Primitive.Close asChild>
        <Button variant="ghost" size="icon-xs" className="absolute right-4 top-4" aria-label={t('common.close')}>
          <IconX />
        </Button>
      </Primitive.Close>}
    </Primitive.Content>
  </Primitive.Portal>}</EscapeLayer>
})

/**
 * 挂在 Content 里，只在对话框真正打开（Radix 挂上内容）期间登记到 openDialogs，关闭动画结束卸载时注销。
 * DialogContent 已自带；直接用 Radix 的 Content 自拼外壳的对话框（如搜索）要自己放一个，否则新功能引导不会给它让位。
 */
export function DialogOpenMark() {
  useEffect(() => openDialogs.register(), [])
  return null
}

export const DialogTitle = forwardRef<HTMLHeadingElement, ComponentPropsWithoutRef<typeof Primitive.Title>>(function DialogTitle({ className, ...props }, ref) {
  return <Primitive.Title {...props} ref={ref} className={cn('text-lg font-semibold leading-none tracking-tight', className)} />
})
export const DialogDescription = forwardRef<HTMLParagraphElement, ComponentPropsWithoutRef<typeof Primitive.Description>>(function DialogDescription({ className, ...props }, ref) {
  return <Primitive.Description {...props} ref={ref} className={cn('text-sm text-muted-foreground', className)} />
})
/** 标题与说明。icon 是标题左侧的 20px 图标，直接放、不垫底色块，颜色由传入的图标带；给了图标时右侧让出关闭按钮的位置。 */
export function DialogHeader({ icon, className, children, ...props }: HTMLAttributes<HTMLDivElement> & { icon?: ReactNode }) {
  if (!icon) return <div {...props} className={cn('flex flex-col gap-y-1.5 text-center sm:text-left', className)}>{children}</div>
  return <div {...props} className={cn('flex items-start gap-3 pr-7 text-left', className)}>
    <span aria-hidden="true" className="-my-px shrink-0 [&>svg]:size-5">{icon}</span>
    <div className="flex min-w-0 flex-col gap-y-1.5">{children}</div>
  </div>
}
export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:gap-x-2', className)} />
}
