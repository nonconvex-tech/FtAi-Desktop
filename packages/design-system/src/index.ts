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
} from "./components/Button"
export { Checkbox, type CheckboxProps } from "./components/Checkbox"
export { EmptyState, type EmptyStateProps } from "./components/EmptyState"
export {
  SegmentedControl,
  type SegmentedControlProps,
  type SegmentedControlSize,
  type SegmentedOption,
} from "./components/SegmentedControl"
export { Pending, Skeleton, SkeletonText, type PendingProps, type SkeletonTextProps } from "./components/Skeleton"
export { Spinner, type SpinnerProps } from "./components/Spinner"
export {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type TabsContentProps,
  type TabsListProps,
  type TabsProps,
  type TabsTriggerProps,
} from "./components/Tabs"
