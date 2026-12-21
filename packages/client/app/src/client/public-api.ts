/**
 * `@ftai/plugin-sdk/app` 的实现：每个公开成员在这里直接导出一次。
 * 文件末尾的 `PublicApiCheck` 在编译期核对 SDK 声明的每个成员都有实现且类型一致，
 * 漏导出会在类型检查时报错，而不是等插件运行时拿到 undefined。
 */
import type * as Sdk from '@ftai/plugin-sdk/app'
import type * as Self from './public-api.ts'
import { getPathForFile } from '@/lib/ipc'
import { extractDroppedFilePaths } from '@/lib/dropped-file-paths'
import { logger } from '@/lib/logger'
import { openExternalResource } from '@/services/external-link.service'
import { validFeatureId } from '@/lib/feature-ids'
import { persistenceService } from '@/services'
import {
  CANDLE_PANES,
  INTRADAY_PANES,
  DETAIL_STOCK_MA_INDICATORS,
  DETAIL_STOCK_EMA_INDICATORS,
  VOLUME_RATIO_BASE_DAYS,
} from '@/lib/stock-chart-data'

export { useFeatureActions, useWindowFocus } from '@/composables/react/useFeatureActions'
export { usePluginOpenInApp as useOpenInApp } from '@/composables/react/usePluginLinks'
export { usePluginWorkspace as useWorkspace, usePluginShortcuts as useAppShortcut, usePluginNotice as useShellNotice } from '@/composables/react/usePluginWorkspace'
export { usePluginChat as useChat } from '@/composables/react/usePluginChat'
export { usePluginPanels as useSidePanel } from '@/composables/react/usePluginPanels'
export { useMessages } from '@/composables/react/useMessages'
export { useColResize } from '@/composables/react/useColResize'
export { comboFromEvent as keyCombo } from '@/lib/keybinding-utils'

export { Button } from '@/components/react/ui/Button'
export { SegmentedControl } from '@/components/react/ui/SegmentedControl'
export { SearchInput } from '@/components/react/ui/SearchInput'
export { SplitButton } from '@/components/react/ui/SplitButton'
export { SurfaceCard } from '@/components/react/ui/SurfaceCard'
export { Input } from '@/components/react/ui/Input'
export { Textarea } from '@/components/react/ui/Textarea'
export { Switch } from '@/components/react/ui/Switch'
export { Checkbox } from '@/components/react/ui/Checkbox'
export { Badge } from '@/components/react/ui/Badge'
export { StatusDot } from '@/components/react/ui/StatusDot'
export { Spinner } from '@/components/react/ui/Spinner'
export { Notice } from '@/components/react/ui/Notice'
export { EmptyState } from '@/components/react/ui/EmptyState'
export { Progress } from '@/components/react/ui/Progress'
export { Skeleton } from '@/components/react/ui/Skeleton'
export { cn } from '@/lib/utils'
export { ScrollArea } from '@/components/react/ui/ScrollArea'
export { ColResizeHandle } from '@/components/react/ui/ColResizeHandle'
export { PageHeading } from '@/components/react/ui/PageHeading'
export {
  FeatureBadge,
  FeatureIntro,
  FeatureMonogram,
  FeaturePage,
  FeatureStats,
  FeatureStatus,
  FeatureSteps,
  FeatureTiles,
} from '@/components/react/ui/FeaturePage'
export { Tooltip, TooltipTrigger, TooltipContent } from '@/components/react/ui/Tooltip'
export { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/react/ui/Popover'
export { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/react/ui/HoverCard'
export {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from '@/components/react/ui/Dialog'
export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuCheckboxItem,
  DropdownMenuSeparator,
} from '@/components/react/ui/DropdownMenu'
export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
  ContextMenuCheckboxItem,
} from '@/components/react/ui/ContextMenu'
export { ChatSummaryRow, ChatSummarySection } from '@/components/react/chat/ChatSummaryParts'
export { MarkdownView } from '@/components/react/chat/Markdown'
export { StockChart } from '@/components/react/common/StockChart'
export { SettingsPage } from '@/components/react/settings/SettingsPage'
export { SettingsGroup } from '@/components/react/settings/SettingsGroup'
export { SettingsRow } from '@/components/react/settings/SettingsRow'

export const appInfo: typeof Sdk.appInfo = { version: __APP_VERSION__ }

export const stockChartOptions: typeof Sdk.stockChartOptions = {
  candlePanes: CANDLE_PANES,
  intradayPanes: INTRADAY_PANES,
  maIndicators: DETAIL_STOCK_MA_INDICATORS,
  emaIndicators: DETAIL_STOCK_EMA_INDICATORS,
  volumeRatioBaseDays: VOLUME_RATIO_BASE_DAYS,
}

export const droppedFilePaths: typeof Sdk.droppedFilePaths = files => extractDroppedFilePaths(files, getPathForFile)

export const openExternal: typeof Sdk.openExternal = async url => {
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported_protocol')
  await openExternalResource({ kind: 'url', value: parsed.href })
}

export const createLogger: typeof Sdk.createLogger = scope => ({
  debug: (message, ...details) => logger.debug(`[${scope}] ${message}`, ...details),
  info: (message, ...details) => logger.info(`[${scope}] ${message}`, ...details),
  warn: (message, ...details) => logger.warn(`[${scope}] ${message}`, ...details),
  error: (message, ...details) => logger.error(`[${scope}] ${message}`, ...details),
})

export const preferences: typeof Sdk.preferences = featureId => {
  if (!validFeatureId(featureId)) throw new Error('invalid_feature_id')
  const prefix = `feature:${featureId}:`
  return {
    get: (key, fallback) => persistenceService.get(prefix + key, fallback),
    set: (key, value) => persistenceService.set(prefix + key, value),
  }
}

type Implements<T extends typeof Sdk> = T
export type PublicApiCheck = Implements<typeof Self>
