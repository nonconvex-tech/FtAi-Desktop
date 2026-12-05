import { forwardRef, useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import * as Primitive from "@radix-ui/react-context-menu";
import { IconCheck, IconChevronRight } from "@tabler/icons-react";
import { cn } from "@ftai/design-system";
import { EscapeLayer } from './EscapeLayer'
import { stillWhileClosing } from './menu-item-pointer'
import { usePortalContainer } from './PortalContainer'

/**
 * 右键菜单的根：打开推迟一帧，关闭即时。
 * Radix 的 Trigger 在 contextmenu 里把点击坐标存进 state，锚点要等 PopperAnchor 的 effect 才换；内容若在同一次提交里挂载，
 * 会先按旧锚点（首次是视口左上角 0,0）定位并画出一帧，下一帧才跳到点击处，慢机上能看见菜单从左上角闪过来。
 * 推迟到下一帧再打开时锚点已经就位，内容首帧就在点击处。受控与非受控都支持（Root 没有 defaultOpen），其余 props（modal、dir）原样转给 Root。
 */
export function ContextMenu({
  open: openProp,
  onOpenChange,
  ...props
}: ComponentPropsWithoutRef<typeof Primitive.Root>) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const frame = useRef(0);
  // 卸载时取消还没执行的打开，免得在已卸载的组件上置状态或回调调用方。
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const change = (next: boolean) => {
    // 新的开合请求覆盖还在等待的打开：打开后马上关掉（如快速右键再 Esc）时不会在下一帧又弹出来。
    cancelAnimationFrame(frame.current);
    const apply = () => {
      if (openProp === undefined) setUncontrolled(next);
      onOpenChange?.(next);
    };
    if (next) frame.current = requestAnimationFrame(apply);
    else apply();
  };
  return <Primitive.Root {...props} open={openProp ?? uncontrolled} onOpenChange={change} />;
}
export const ContextMenuTrigger = Primitive.Trigger;
// 外壳与菜单项的材质、动画与高亮同下拉菜单；键盘循环与碰撞边距保持库默认。
const CONTENT =
  "popover-card outline-none z-50 max-h-[min(18rem,var(--radix-context-menu-content-available-height))] min-w-32 overflow-x-hidden overflow-y-auto overscroll-contain rounded-md p-1 text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2";
export const ContextMenuContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Content>
>(function ContextMenuContent({ className, ...props }, ref) {
  const container = usePortalContainer()
  return (
    <EscapeLayer>{revision => <Primitive.Portal container={container}>
      <Primitive.Content
        ref={ref}
        {...props}
        data-react-escape-layer=""
        data-react-escape-revision={revision}
        className={cn(CONTENT, className)}
      />
    </Primitive.Portal>}</EscapeLayer>
  );
});
export const ContextMenuItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Item>
>(function ContextMenuItem({ className, ...props }, ref) {
  return (
    <Primitive.Item
      ref={ref}
      {...stillWhileClosing(props)}
      className={cn(
        "relative flex cursor-default select-none items-center rounded-sm gap-2 px-2 py-1.5 text-sm data-[highlighted]:bg-accent/80 data-[highlighted]:text-accent-foreground data-[highlighted]:[&_*]:text-accent-foreground data-[highlighted]:outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&>svg]:size-4 [&>svg]:shrink-0",
        className,
      )}
    />
  );
});
export function ContextMenuSeparator({ className, ...props }: ComponentPropsWithoutRef<typeof Primitive.Separator>) {
  return <Primitive.Separator {...props} className={cn("-mx-1 my-1 h-px bg-muted", className)} />;
}

// 子菜单与勾选项的几何与高亮同菜单项；子菜单内容是独立的 Esc 层，与下拉菜单的子菜单一致。
export const ContextMenuSub = Primitive.Sub;
export const ContextMenuSubTrigger = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.SubTrigger>
>(function ContextMenuSubTrigger({ className, children, ...props }, ref) {
  return (
    <Primitive.SubTrigger
      ref={ref}
      {...stillWhileClosing(props)}
      className={cn(
        "flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 [&>svg]:size-4 [&>svg]:shrink-0 text-sm outline-none hover:bg-accent/80 hover:text-accent-foreground data-[highlighted]:bg-accent/80 data-[highlighted]:text-accent-foreground data-[state=open]:bg-accent/80 data-[state=open]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
    >
      {children}
      <IconChevronRight className="ml-auto h-4 w-4" />
    </Primitive.SubTrigger>
  );
});
export const ContextMenuSubContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.SubContent>
>(function ContextMenuSubContent({ className, ...props }, ref) {
  const container = usePortalContainer()
  return (
    <EscapeLayer>{revision => <Primitive.Portal container={container}>
      <Primitive.SubContent
        ref={ref}
        {...props}
        data-react-escape-layer=""
        data-react-escape-revision={revision}
        className={cn(CONTENT, className)}
      />
    </Primitive.Portal>}</EscapeLayer>
  );
});
// 勾选只有两态（布尔值），不对插件暴露 Radix 的 indeterminate。
export const ContextMenuCheckboxItem = forwardRef<
  HTMLDivElement,
  Omit<ComponentPropsWithoutRef<typeof Primitive.CheckboxItem>, "checked" | "onCheckedChange"> & {
    checked?: boolean;
    onCheckedChange?(checked: boolean): void;
  }
>(function ContextMenuCheckboxItem({ className, children, onCheckedChange, ...props }, ref) {
  return (
    <Primitive.CheckboxItem
      ref={ref}
      {...stillWhileClosing(props)}
      onCheckedChange={(checked) => onCheckedChange?.(checked === true)}
      className={cn(
        "relative flex cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm data-[highlighted]:bg-accent/80 data-[highlighted]:text-accent-foreground data-[highlighted]:outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <Primitive.ItemIndicator>
          <IconCheck className="h-4 w-4" />
        </Primitive.ItemIndicator>
      </span>
      {children}
    </Primitive.CheckboxItem>
  );
});
