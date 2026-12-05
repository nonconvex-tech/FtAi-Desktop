import { useState } from 'react'
import { IconApps, IconCategory, IconCategoryFilled, IconPin } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { useShell } from '@/composables/react/useShell'
import type { FeatureRegistration } from '@/stores/react/features'
import type { FeatureHost } from '@/stores/react/feature-host'
import { InternalUserMark } from '../settings/AccountSettings'
import { IconButton } from '@ftai/design-system'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/DropdownMenu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

type Registration = FeatureRegistration

/** 「更多」能列出的功能页：声明了 `view.more`、没有 `view.rail`、账号打得开、功能自己说列出。核心不认识具体功能，只读注册表。 */
function listedMore(registration: Registration, features: FeatureHost) {
  const { feature } = registration
  return !!feature.view?.more && !feature.view.rail && features.canOpen(registration) && (feature.listed?.() ?? true)
}

/** 还没固定到图标栏的功能页，按 order 升序。 */
export function moreViews(features: FeatureHost, pinned: readonly string[] = []) {
  return features.registry.store.getState().registrations
    .filter(registration => listedMore(registration, features) && !pinned.includes(registration.feature.id))
    .sort((a, b) => a.feature.view!.more!.order - b.feature.view!.more!.order || a.feature.id.localeCompare(b.feature.id))
}

/** 已固定到图标栏的功能页，按用户固定的先后排列，不按 order 重排。 */
export function pinnedViews(features: FeatureHost, pinned: readonly string[]) {
  // 注册表里暂时没有的 id（插件还没激活或已停用）跳过，但保留在偏好里，恢复后回到原来的位置。
  const listed = features.registry.store.getState().registrations.filter(registration => listedMore(registration, features))
  return pinned.flatMap(id => {
    const registration = listed.find(item => item.feature.id === id)
    return registration ? [registration] : []
  })
}

/** 是否还有任何可列的功能页（不论有没有固定）；没有时整枚「更多」按钮都不画。 */
export function hasMoreViews(features: FeatureHost) {
  return features.registry.store.getState().registrations.some(registration => listedMore(registration, features))
}

/** 图标栏的「更多」：只在有功能页时出现，底部留「功能与插件」，关掉的插件不在菜单里，要从那里重新打开。 */
export function RailMoreMenu({ items, active }: { items: ReturnType<typeof moreViews>; active: boolean }) {
  const { t } = useCoreMessages(), shell = useShell(), application = useApplication(), availability = useFeatureAvailability()
  const [menuOpen, setMenuOpen] = useState(false), [tooltipOpen, setTooltipOpen] = useState(false)
  const Icon = active ? IconCategoryFilled : IconCategory
  return <Tooltip open={tooltipOpen && !menuOpen} onOpenChange={setTooltipOpen}>
    <DropdownMenu open={menuOpen} onOpenChange={open => { setMenuOpen(open); setTooltipOpen(false) }}>
      <TooltipTrigger asChild>
        <DropdownMenuTrigger asChild>
          <IconButton variant="ghost" size="lg" className="app-shell-rail-button icon-button-tertiary" label={t('sidebar.moreFeatures')} aria-current={active ? 'page' : undefined} icon={<Icon aria-hidden="true" />} />
        </DropdownMenuTrigger>
      </TooltipTrigger>
      {/* 还焦点到触发器时不要把悬停提示带出来，同账号菜单。 */}
      <DropdownMenuContent side="right" align="start" sideOffset={8} className="w-60 rounded-surface p-1" onCloseAutoFocus={() => { queueMicrotask(() => setTooltipOpen(false)) }}>
        {items.map(({ serial, feature, owner }) => {
          const entry = feature.view!.more!, label = entry.label()
          // 行尾的固定按钮与打开项并列：两个菜单项，方向键都能到，不嵌套按钮；不固定时按钮隐形但占位，行宽不跳。
          // 悬停底色画在行容器上（两个菜单项各自去掉自己的高亮底色），所以图钉落在同一块底色里，不会漂到行外。
          return <div key={serial} className="group/more-row flex items-center rounded-sm hover:bg-accent/80 has-[[data-highlighted]]:bg-accent/80">
            <DropdownMenuItem className="min-w-0 flex-1 gap-2 data-[highlighted]:bg-transparent" onSelect={() => shell.openView(feature.id)}>
              <entry.icon className="size-4" /><span className="min-w-0 truncate">{label}</span>{(feature.view!.internal || availability.internalMark(owner)) && <InternalUserMark />}
            </DropdownMenuItem>
            <Tooltip>
              <TooltipTrigger asChild>
                {/* 基础件给菜单项留了 px-2 py-1.5，这里用 !p-0 收成 24px 的方钮；图标尺寸也走 [&>svg] 覆盖基础件的 size-4。 */}
                <DropdownMenuItem className="mr-1 size-6 shrink-0 justify-center rounded-md !p-0 text-muted-foreground opacity-0 group-hover/more-row:opacity-100 group-has-[[data-highlighted]]/more-row:opacity-100 data-[highlighted]:bg-transparent hover:!bg-foreground/10 hover:text-foreground [&>svg]:size-3.5" aria-label={t('sidebar.pinFeature', { name: label })} onSelect={() => shell.railPins.pin(feature.id)}>
                  <IconPin aria-hidden="true" />
                </DropdownMenuItem>
              </TooltipTrigger>
              <TooltipContent side="right">{t('sidebar.pinToRail')}</TooltipContent>
            </Tooltip>
          </div>
        })}
        {application.pluginManagement && <>
          {items.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem className="gap-2" onSelect={() => shell.openSettings('features')}><IconApps className="size-4" /><span>{t('settings.tabs.features')}</span></DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
    <TooltipContent side="right">{t('sidebar.moreFeatures')}</TooltipContent>
  </Tooltip>
}
