import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { cn } from '@/lib/utils'

/**
 * 输入框卡片的外观：24px 圆角、专用的轻投影、与对话区同色的底。输入框本体，以及占着输入框位置的提示条都用它。
 * `data-image-drop-active`：拖着对话里的图经过时整张卡片都是落点，用与文件拖放遮罩同色的内描边提示，进出即时切换不做过渡。
 * 外面的定位与实色遮挡（`react-composer-shell`、`react-composer-occlusion`）跟对话区的层叠关系绑在一起，仍由样式表负责。
 */
export const ComposerCard = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function ComposerCard({ className, ...props }, ref) {
  return (
    <div
      ref={ref}
      {...props}
      className={cn(
        'relative z-1 overflow-clip rounded-3xl bg-(--chat-input-card-bg) shadow-(--elevation-composer) data-[image-drop-active=true]:outline data-[image-drop-active=true]:-outline-offset-1 data-[image-drop-active=true]:outline-[color-mix(in_oklch,var(--primary)_40%,transparent)]',
        className,
      )}
    />
  )
})
