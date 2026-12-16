import { useState } from 'react'
import { IconApps, IconDots, IconPin } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { useShell } from '@/composables/react/useShell'
import { sidebarMenuButtonVariants } from '@/components/ui/sidebar/variants'
import { SIDEBAR_ROW_PADDING_X } from '@/components/app/sidebar/indent'
import type { FeatureRegistration } from '@/stores/react/features'
import type { FeatureHost } from '@/stores/react/feature-host'
import { InternalUserMark } from '../settings/AccountSettings'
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

/** 侧栏一级导航中的「更多」行（与新对话、插件等同构）：只在有功能页时出现，底部留「功能与插件」，关掉的插件不在菜单里，要从那里重新打开。 */
export function RailMoreMenu({ items, active }: { items: ReturnType<typeof moreViews>; active: boolean }) {
  const { t } = useCoreMessages(), shell = useShell(), application = useApplication(), availability = useFeatureAvailability()
  const [menuOpen, setMenuOpen] = useState(false)
  return <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        data-sidebar="menu-button"
        data-size="sm"
        data-active={active}
        aria-current={active ? 'page' : undefined}
        className={`window-no-drag ${sidebarMenuButtonVariants({ size: 'sm' })} ${SIDEBAR_ROW_PADDING_X}`}
      >
        <IconDots aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t('sidebar.moreFeatures')}</span>
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side="right" align="start" sideOffset={8} className="w-60">
      {items.map(({ serial, feature, owner }) => {
        const entry = feature.view!.more!, label = entry.label()
        // 行尾的固定按钮与打开项并列：两个菜单项，方向键都能到，不嵌套按钮；不固定时按钮隐形但占位，行宽不跳。
        return <div key={serial} className="group/more-row flex items-stretch">
          <DropdownMenuItem className="min-w-0 flex-1" onSelect={() => shell.openView(feature.id)}>
            <entry.icon /><span className="min-w-0 truncate">{label}</span>{(feature.view!.internal || availability.internalMark(owner)) && <InternalUserMark />}
          </DropdownMenuItem>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuItem className="shrink-0 opacity-0 group-hover/more-row:opacity-100 group-has-[[data-highlighted]]/more-row:opacity-100" aria-label={t('sidebar.pinFeature', { name: label })} onSelect={() => shell.railPins.pin(feature.id)}>
                <IconPin aria-hidden="true" />
              </DropdownMenuItem>
            </TooltipTrigger>
            <TooltipContent side="right">{t('sidebar.pinToRail')}</TooltipContent>
          </Tooltip>
        </div>
      })}
      {application.pluginManagement && <>
        {items.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={() => shell.openSettings('features')}><IconApps /><span>{t('settings.tabs.features')}</span></DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}
