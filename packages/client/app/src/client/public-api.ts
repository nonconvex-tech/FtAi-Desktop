import {
  useFeatureActions as useFeatureActionsImpl,
  useWindowFocus as useWindowFocusImpl,
} from '@/composables/react/useFeatureActions'
import { usePluginOpenInApp } from '@/composables/react/usePluginLinks'
import { ChatSummaryRow as ChatSummaryRowImpl, ChatSummarySection as ChatSummarySectionImpl } from '@/components/react/chat/ChatSummaryParts'
import { useColResize as useColResizeImpl } from "@/composables/react/useColResize"
import { ColResizeHandle as ColResizeHandleImpl } from "@/components/react/ui/ColResizeHandle"
import { StockChart as StockChartImpl } from "@/components/react/common/StockChart"
import {
  CANDLE_PANES,
  INTRADAY_PANES,
  DETAIL_STOCK_MA_INDICATORS,
  DETAIL_STOCK_EMA_INDICATORS,
  VOLUME_RATIO_BASE_DAYS,
} from "@/lib/stock-chart-data"
import { usePluginWorkspace, usePluginShortcuts, usePluginNotice } from '@/composables/react/usePluginWorkspace'
import { comboFromEvent } from '@/lib/keybinding-utils'
import { getPathForFile } from '@/lib/ipc'
import { extractDroppedFilePaths } from '@/lib/dropped-file-paths'

import { PageHeading as PageHeadingImpl } from '@/components/react/ui/PageHeading'
import {
  FeatureBadge as FeatureBadgeImpl,
  FeatureIntro as FeatureIntroImpl,
  FeatureMonogram as FeatureMonogramImpl,
  FeaturePage as FeaturePageImpl,
  FeatureStats as FeatureStatsImpl,
  FeatureStatus as FeatureStatusImpl,
  FeatureSteps as FeatureStepsImpl,
  FeatureTiles as FeatureTilesImpl,
} from '@/components/react/ui/FeaturePage'


import { MarkdownView as MarkdownViewImpl } from '@/components/react/chat/Markdown'
import { logger } from '@/lib/logger'
import { openExternalResource } from '@/services/external-link.service'

import {
  Badge as BadgeImpl,
  Button as ButtonImpl,
  ButtonGroup as ButtonGroupImpl,
  Card as CardImpl,
  CardContent as CardContentImpl,
  CardDescription as CardDescriptionImpl,
  CardFooter as CardFooterImpl,
  CardHeader as CardHeaderImpl,
  CardTitle as CardTitleImpl,
  Checkbox as CheckboxImpl,
  Chip as ChipImpl,
  ConfirmDialog as ConfirmDialogImpl,
  ContextMenu as ContextMenuImpl,
  ContextMenuCheckboxItem as ContextMenuCheckboxItemImpl,
  ContextMenuContent as ContextMenuContentImpl,
  ContextMenuItem as ContextMenuItemImpl,
  ContextMenuSeparator as ContextMenuSeparatorImpl,
  ContextMenuSub as ContextMenuSubImpl,
  ContextMenuSubContent as ContextMenuSubContentImpl,
  ContextMenuSubTrigger as ContextMenuSubTriggerImpl,
  ContextMenuTrigger as ContextMenuTriggerImpl,
  CountBadge as CountBadgeImpl,
  Dialog as DialogImpl,
  Disclosure as DisclosureImpl,
  DialogBody as DialogBodyImpl,
  DialogContent as DialogContentImpl,
  DialogFooter as DialogFooterImpl,
  DropdownMenu as DropdownMenuImpl,
  DropdownMenuCheckboxItem as DropdownMenuCheckboxItemImpl,
  DropdownMenuContent as DropdownMenuContentImpl,
  DropdownMenuItem as DropdownMenuItemImpl,
  DropdownMenuLabel as DropdownMenuLabelImpl,
  DropdownMenuRadioGroup as DropdownMenuRadioGroupImpl,
  DropdownMenuRadioItem as DropdownMenuRadioItemImpl,
  DropdownMenuSeparator as DropdownMenuSeparatorImpl,
  DropdownMenuTrigger as DropdownMenuTriggerImpl,
  EmptyState as EmptyStateImpl,
  Field as FieldImpl,
  FieldButton as FieldButtonImpl,
  IconButton as IconButtonImpl,
  InfoHint as InfoHintImpl,
  Input as InputImpl,
  Kbd as KbdImpl,
  ListRow as ListRowImpl,
  NumberField as NumberFieldImpl,
  Pending as PendingImpl,
  Popover as PopoverImpl,
  PopoverAnchor as PopoverAnchorImpl,
  PopoverContent as PopoverContentImpl,
  PopoverTrigger as PopoverTriggerImpl,
  Progress as ProgressImpl,
  ProgressRing as ProgressRingImpl,
  ScrollArea as ScrollAreaImpl,
  SegmentedControl as SegmentedControlImpl,
  Skeleton as SkeletonImpl,
  SkeletonText as SkeletonTextImpl,
  Spinner as SpinnerImpl,
  Switch as SwitchImpl,
  Tabs as TabsImpl,
  TabsContent as TabsContentImpl,
  TabsList as TabsListImpl,
  TabsTrigger as TabsTriggerImpl,
  Textarea as TextareaImpl,
  Tooltip as TooltipImpl,
} from '@ftai/design-system'
import { SettingsPage as SettingsPageImpl } from '@/components/react/settings/SettingsPage'
import { SettingsGroup as SettingsGroupImpl } from '@/components/react/settings/SettingsGroup'
import { SettingsRow as SettingsRowImpl } from '@/components/react/settings/SettingsRow'
import { useMessages as useMessagesImpl } from '@/composables/react/useMessages'
import { usePluginChat } from '@/composables/react/usePluginChat'
import { usePluginPanels } from '@/composables/react/usePluginPanels'
import { validFeatureId } from '@/lib/feature-ids'
import { persistenceService } from '@/services'

/** 私有对象核对全部公开值的类型；对插件只导出同名成员，不保留迁移命名空间。 */
const api: typeof import('@ftai/plugin-sdk/app') = {
  useFeatureActions: useFeatureActionsImpl, useWindowFocus: useWindowFocusImpl,
  ColResizeHandle: ColResizeHandleImpl, useColResize: useColResizeImpl, DropdownMenu: DropdownMenuImpl, DropdownMenuContent: DropdownMenuContentImpl, DropdownMenuTrigger: DropdownMenuTriggerImpl, DropdownMenuItem: DropdownMenuItemImpl, DropdownMenuCheckboxItem: DropdownMenuCheckboxItemImpl, DropdownMenuLabel: DropdownMenuLabelImpl, DropdownMenuRadioGroup: DropdownMenuRadioGroupImpl, DropdownMenuRadioItem: DropdownMenuRadioItemImpl, DropdownMenuSeparator: DropdownMenuSeparatorImpl,
  StockChart: StockChartImpl, stockChartOptions: { candlePanes: CANDLE_PANES, intradayPanes: INTRADAY_PANES, maIndicators: DETAIL_STOCK_MA_INDICATORS, emaIndicators: DETAIL_STOCK_EMA_INDICATORS, volumeRatioBaseDays: VOLUME_RATIO_BASE_DAYS },
  ContextMenu: ContextMenuImpl, ContextMenuTrigger: ContextMenuTriggerImpl, ContextMenuContent: ContextMenuContentImpl, ContextMenuItem: ContextMenuItemImpl, ContextMenuSeparator: ContextMenuSeparatorImpl,
  ContextMenuSub: ContextMenuSubImpl, ContextMenuSubTrigger: ContextMenuSubTriggerImpl, ContextMenuSubContent: ContextMenuSubContentImpl, ContextMenuCheckboxItem: ContextMenuCheckboxItemImpl,
  ChatSummarySection: ChatSummarySectionImpl, ChatSummaryRow: ChatSummaryRowImpl,
  useWorkspace: usePluginWorkspace, useAppShortcut: usePluginShortcuts, useShellNotice: usePluginNotice,
  keyCombo: comboFromEvent,
  droppedFilePaths: files => extractDroppedFilePaths(files, getPathForFile),
  Popover: PopoverImpl, PopoverAnchor: PopoverAnchorImpl, PopoverContent: PopoverContentImpl, PopoverTrigger: PopoverTriggerImpl, PageHeading: PageHeadingImpl, FeaturePage: FeaturePageImpl, FeatureBadge: FeatureBadgeImpl, FeatureMonogram: FeatureMonogramImpl, FeatureIntro: FeatureIntroImpl, FeatureStatus: FeatureStatusImpl, FeatureStats: FeatureStatsImpl, FeatureSteps: FeatureStepsImpl, FeatureTiles: FeatureTilesImpl, ScrollArea: ScrollAreaImpl,
  appInfo: { version: __APP_VERSION__ }, Switch: SwitchImpl, Tooltip: TooltipImpl, InfoHint: InfoHintImpl,
  Button: ButtonImpl, IconButton: IconButtonImpl, ButtonGroup: ButtonGroupImpl, Chip: ChipImpl, Spinner: SpinnerImpl, Badge: BadgeImpl, CountBadge: CountBadgeImpl, Skeleton: SkeletonImpl, SkeletonText: SkeletonTextImpl, Pending: PendingImpl, EmptyState: EmptyStateImpl,
  Tabs: TabsImpl, TabsList: TabsListImpl, TabsTrigger: TabsTriggerImpl, TabsContent: TabsContentImpl, SegmentedControl: SegmentedControlImpl, Checkbox: CheckboxImpl,
  Input: InputImpl, NumberField: NumberFieldImpl, FieldButton: FieldButtonImpl, Disclosure: DisclosureImpl, Textarea: TextareaImpl, Field: FieldImpl, Card: CardImpl, CardHeader: CardHeaderImpl, CardTitle: CardTitleImpl, CardDescription: CardDescriptionImpl, CardContent: CardContentImpl, CardFooter: CardFooterImpl, Kbd: KbdImpl, ListRow: ListRowImpl, Progress: ProgressImpl, ProgressRing: ProgressRingImpl,
  Dialog: DialogImpl, DialogContent: DialogContentImpl, DialogBody: DialogBodyImpl, DialogFooter: DialogFooterImpl, ConfirmDialog: ConfirmDialogImpl, MarkdownView: MarkdownViewImpl,
  async openExternal(url) {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported_protocol')
    await openExternalResource({ kind: 'url', value: parsed.href })
  },
  useOpenInApp: usePluginOpenInApp,
  createLogger(scope) {
    return {
      debug: (message, ...details) => logger.debug(`[${scope}] ${message}`, ...details),
      info: (message, ...details) => logger.info(`[${scope}] ${message}`, ...details),
      warn: (message, ...details) => logger.warn(`[${scope}] ${message}`, ...details),
      error: (message, ...details) => logger.error(`[${scope}] ${message}`, ...details),
    }
  },
  SettingsPage: SettingsPageImpl, SettingsGroup: SettingsGroupImpl, SettingsRow: SettingsRowImpl, useMessages: useMessagesImpl, useChat: usePluginChat, useSidePanel: usePluginPanels,
  preferences(featureId) {
    if (!validFeatureId(featureId)) throw new Error('invalid_feature_id')
    const prefix = `feature:${featureId}:`
    return {
      get: (key, fallback) => persistenceService.get(prefix + key, fallback),
      set: (key, value) => persistenceService.set(prefix + key, value),
    }
  },
}

export const {
  useFeatureActions,
  useWindowFocus,
  ColResizeHandle,
  useColResize,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  StockChart,
  stockChartOptions,
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
  ContextMenuCheckboxItem,
  ChatSummarySection,
  ChatSummaryRow,
  useWorkspace,
  useAppShortcut,
  keyCombo,
  droppedFilePaths,
  useShellNotice,
  PageHeading,
  FeaturePage,
  FeatureBadge,
  FeatureMonogram,
  FeatureIntro,
  FeatureStatus,
  FeatureStats,
  FeatureSteps,
  FeatureTiles,
  Popover,
  PopoverAnchor,
  PopoverTrigger,
  PopoverContent,
  ScrollArea,
  appInfo,
  Switch,
  Tooltip,
  InfoHint,
  Button,
  IconButton,
  ButtonGroup,
  Chip,
  Spinner,
  Badge,
  CountBadge,
  Skeleton,
  SkeletonText,
  Pending,
  EmptyState,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  SegmentedControl,
  Checkbox,
  Input,
  NumberField,
  FieldButton,
  Disclosure,
  Textarea,
  Field,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
  Kbd,
  ListRow,
  Progress,
  ProgressRing,
  Dialog,
  DialogContent,
  DialogBody,
  DialogFooter,
  ConfirmDialog,
  MarkdownView,
  openExternal,
  useOpenInApp,
  createLogger,
  SettingsPage,
  SettingsGroup,
  SettingsRow,
  useMessages,
  useChat,
  useSidePanel,
  preferences,
} = api
