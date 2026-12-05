import * as DialogPrimitive from "@radix-ui/react-dialog"
import { IconX } from "@tabler/icons-react"
import {
  forwardRef,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  type HTMLAttributes,
  type ReactNode,
} from "react"
import { useComponentText } from "../lib/component-text"
import { cn } from "../lib/cn"
import { EscapeLayer } from "../lib/escape-layer"
import { DialogOpenMark } from "../lib/open-dialogs"
import { usePortalContainer } from "../lib/portal-container"
import { Button, IconButton } from "./Button"

/*
 * 对话框的交互规则：
 * - 遮罩淡入 220ms、淡出 160ms；内容上浮 8px + 从 97% 放大，300ms ease-enter，退场淡出 + 缩回 97%，160ms ease-exit；
 * - 居中用 inset-0 + margin:auto + height:fit-content（与原生 <dialog> 的 UA 样式同一招），
 *   不用 translate(-50%)：奇数高度时半像素偏移会让文字发虚，也不和进场动画的 transform 打架；
 * - 最高到视口上下各留 16px，标题与底部按钮固定，中间 DialogBody 滚动；
 * - 底部 20px 留白由外壳给，不归按钮栏：没有按钮栏的对话框（说明、市场列表）底部同样留白；
 * - 标题是 DialogContent 的必填参数：读屏靠它朗读对话框名称，类型层面就不允许漏掉。
 * 打开期间登记到 openDialogs；内容挂到 PortalContainerProvider 给的挂载点；Esc 交还见 EscapeLayer。
 */

export const Dialog = DialogPrimitive.Root
export const DialogTrigger = DialogPrimitive.Trigger
export const DialogClose = DialogPrimitive.Close

const SIZE = {
  sm: "max-w-[400px]",
  md: "max-w-[480px]",
  lg: "max-w-[640px]",
} as const

export type DialogSize = keyof typeof SIZE

export interface DialogContentProps extends Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, "title" | "asChild" | "forceMount"> {
  /** 必填：对话框标题，同时是读屏朗读的名称 */
  title: ReactNode
  /** 标题下的一句说明 */
  description?: ReactNode
  /** sm 400px：确认与简单表单；md 480px：默认；lg 640px：列表、多段说明 */
  size?: DialogSize
  /** 右上角关闭按钮，默认显示；确认框靠「取消」关闭，不显示；提交进行中可以临时隐藏 */
  showClose?: boolean
}

export const DialogContent = forwardRef<ComponentRef<typeof DialogPrimitive.Content>, DialogContentProps>(function DialogContent(
  { title, description, size = "md", showClose = true, className, children, ...props },
  ref,
) {
  const text = useComponentText()
  const container = usePortalContainer()
  return (
    <EscapeLayer>
      {(layer) => (
        <DialogPrimitive.Portal container={container}>
          <DialogPrimitive.Overlay className="fixed inset-0 z-(--z-overlay) bg-overlay data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out" />
          <DialogPrimitive.Content
            ref={ref}
            // 没有说明时显式不关联：否则 Radix 默认指向一个不存在的说明元素，开发版每次打开都在控制台告警
            {...(description == null ? { "aria-describedby": undefined } : null)}
            {...props}
            {...layer}
            className={cn(
              // 门户到 body 后不在拖窗区域里，盖在拖窗区域上时要自己退出拖窗，否则点击在系统层就被当成拖窗吞掉
              "window-no-drag-clip fixed inset-0 z-(--z-overlay) m-auto flex h-fit max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] flex-col pb-5",
              "rounded-xl bg-popover text-popover-foreground shadow-modal outline-none",
              "data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out",
              SIZE[size],
              className,
            )}
          >
            <DialogOpenMark />
            <div className={cn("flex shrink-0 flex-col gap-1 px-5 pt-5", showClose && "pr-12")}>
              <DialogPrimitive.Title className="text-subtitle font-semibold text-foreground">{title}</DialogPrimitive.Title>
              {description && (
                <DialogPrimitive.Description className="text-body text-muted-foreground">{description}</DialogPrimitive.Description>
              )}
            </div>
            {children}
            {/* 关闭按钮放在 DOM 最后：打开时焦点落到正文第一个可聚焦元素，而不是右上角的 × */}
            {showClose && (
              <DialogPrimitive.Close asChild>
                <IconButton label={text.close} size="sm" icon={<IconX />} className="absolute right-3.5 top-[18px] text-muted-foreground" />
              </DialogPrimitive.Close>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      )}
    </EscapeLayer>
  )
})

/** 正文：内容超出时只有这一段滚动。底部留 4px，输入框的聚焦光晕不被裁掉。 */
export function DialogBody({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("min-h-0 overflow-y-auto px-5 pt-4 pb-1 text-body text-foreground", className)} {...props} />
}

/** 底部操作：右对齐，次要在左、主要在右，按钮用 md 档（32px）。 */
export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex shrink-0 items-center justify-end gap-2 px-5 pt-4", className)} {...props} />
}

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  /** 补充内容，放在说明下方 */
  children?: ReactNode
  /** 默认取 ComponentTextProvider 的 confirm */
  confirmLabel?: string
  /** 默认取 ComponentTextProvider 的 cancel */
  cancelLabel?: string
  /** 删除、清空等不可撤销的操作：确认按钮用实心危险色，打开时默认聚焦「取消」 */
  destructive?: boolean
  /**
   * 返回 Promise 时，确认按钮进入 loading，对话框保持打开直到完成后再关闭；
   * reject 时保持打开，错误照常抛出，由调用方提示。
   */
  onConfirm: () => void | Promise<unknown>
}

/** 确认框：sm 宽、无右上角关闭，点遮罩不关闭（误触遮罩不该等于「取消」），Esc 等同取消。 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel,
  cancelLabel,
  destructive = false,
  onConfirm,
}: ConfirmDialogProps) {
  const text = useComponentText()
  const [pending, setPending] = useState(false)
  const confirmRef = useRef<HTMLButtonElement>(null)

  async function confirm() {
    setPending(true)
    try {
      await onConfirm()
      onOpenChange(false)
    } finally {
      setPending(false)
    }
  }

  return (
    // 异步确认进行中不允许关闭：Esc、取消都被拦下，否则对话框没了、操作还在后台跑，结果无处反馈
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next)
      }}
    >
      <DialogContent
        size="sm"
        role="alertdialog"
        title={title}
        description={description}
        showClose={false}
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          // 危险操作保留 Radix 默认（聚焦第一个按钮「取消」），回车不会误删；普通确认聚焦确认按钮，回车即确认
          if (destructive) return
          event.preventDefault()
          confirmRef.current?.focus()
        }}
      >
        {children && <DialogBody>{children}</DialogBody>}
        <DialogFooter>
          <Button variant="secondary" disabled={pending} onClick={() => onOpenChange(false)}>
            {cancelLabel ?? text.cancel}
          </Button>
          <Button ref={confirmRef} variant={destructive ? "destructive" : "primary"} loading={pending} onClick={confirm}>
            {confirmLabel ?? text.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
