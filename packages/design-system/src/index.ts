/*
 * 设计系统的基础组件。应用直接引用；插件经 @ftai/plugin-sdk/app 拿到同一份实现（应用的 public-api.ts 转出）；
 * Storybook（apps/design-system）的故事页也引用这里。组件源码只有这一份。
 */
export { cn } from "./lib/cn"
export { Badge, CountBadge, badgeVariants, type BadgeProps, type BadgeTone, type CountBadgeProps } from "./components/Badge"
export {
  Button,
  IconButton,
  buttonVariants,
  type ButtonProps,
  type ButtonSize,
  type ButtonVariant,
  type IconButtonProps,
  type IconButtonSize,
} from "./components/Button"
export { ButtonGroup } from "./components/ButtonGroup"
export { Disclosure, type DisclosureProps, type DisclosureSize } from "./components/Disclosure"
export { FieldButton, type FieldButtonProps } from "./components/FieldButton"
export {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  cardVariants,
  type CardProps,
  type CardVariant,
} from "./components/Card"
export { Checkbox, type CheckboxProps } from "./components/Checkbox"
export { Chip, type ChipProps } from "./components/Chip"
export {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  type ContextMenuCheckboxItemProps,
  type ContextMenuItemProps,
  type ContextMenuLabelProps,
  type ContextMenuRadioItemProps,
  type ContextMenuSubTriggerProps,
} from "./components/ContextMenu"
export {
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTrigger,
  type ConfirmDialogProps,
  type DialogContentProps,
  type DialogSize,
} from "./components/Dialog"
export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type DropdownMenuCheckboxItemProps,
  type DropdownMenuItemProps,
  type DropdownMenuLabelProps,
  type DropdownMenuRadioItemProps,
  type DropdownMenuSubTriggerProps,
} from "./components/DropdownMenu"
export { EmptyState, type EmptyStateProps } from "./components/EmptyState"
export { Field, useFieldControl, type FieldControl, type FieldProps } from "./components/Field"
export { HoverCard, HoverCardContent, HoverCardTrigger } from "./components/HoverCard"
export { InfoHint, type InfoHintProps } from "./components/InfoHint"
export { Input, Textarea, type InputProps, type InputSize, type TextareaProps } from "./components/Input"
export { Kbd, formatKey, type KbdProps } from "./components/Kbd"
export { ListRow, type ListRowProps } from "./components/ListRow"
export { NumberField, type NumberFieldProps } from "./components/NumberField"
export { Popover, PopoverAnchor, PopoverClose, PopoverContent, PopoverTrigger } from "./components/Popover"
export { Progress, ProgressRing, type ProgressProps, type ProgressRingProps, type ProgressTone } from "./components/Progress"
export { ScrollArea, type ScrollAreaProps } from "./components/ScrollArea"
export {
  SegmentedControl,
  type SegmentedControlProps,
  type SegmentedControlSize,
  type SegmentedOption,
} from "./components/SegmentedControl"
export { Select, type SelectOption, type SelectProps, type SelectSize } from "./components/Select"
export { Pending, Skeleton, SkeletonText, type PendingProps, type SkeletonTextProps } from "./components/Skeleton"
export { Slider } from "./components/Slider"
export { Spinner, type SpinnerProps } from "./components/Spinner"
export { Switch, type SwitchProps, type SwitchSize } from "./components/Switch"
export {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type TabsContentProps,
  type TabsListProps,
  type TabsProps,
  type TabsSize,
  type TabsTriggerProps,
} from "./components/Tabs"
export {
  Toaster,
  ToastCard,
  type ToastAction,
  type ToastCardProps,
  type ToastDismissReason,
  type ToasterProps,
  type ToastItem,
  type ToastType,
} from "./components/Toast"
export { Tooltip, TooltipProvider, type TooltipProps, type TooltipProviderProps } from "./components/Tooltip"

/* 弹层的通用能力：挂载点、内置文案、Esc 交还与对话框计数。应用在根部填入挂载点与文案；自拼弹层的场景用后两项 */
export { ComponentTextProvider, useComponentText, type ComponentText } from "./lib/component-text"
export { EscapeLayer, OPEN_ESCAPE_LAYER_SELECTOR, type EscapeLayerAttributes } from "./lib/escape-layer"
export { DialogOpenMark, openDialogs } from "./lib/open-dialogs"
export { PortalContainerProvider, usePortalContainer } from "./lib/portal-container"

/*
 * Radix 原语：只给组件表达不了的特殊层自拼（README「弹窗、菜单与 Tooltip」列出的几处）。
 * 应用不直接依赖 @radix-ui：从这里取，才和本包组件是同一份 Radix，混用时 Context 与弹层叠放才对得上。
 * 不经插件 SDK 公开。
 */
export * as DialogPrimitive from "@radix-ui/react-dialog"
export * as PopoverPrimitive from "@radix-ui/react-popover"
export * as SliderPrimitive from "@radix-ui/react-slider"
