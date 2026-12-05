import { useState } from 'react'
import { IconApps, IconCategory, IconCategoryFilled, IconPin } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { useShell } from '@/composables/react/useShell'
import type { FeatureRegistration } from '@/stores/react/features'
import type { FeatureHost } from '@/stores/react/feature-host'
import { InternalUserMark } from '../settings/AccountSettings'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Tooltip } from '@ftai/design-system'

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
  return <DropdownMenu open={menuOpen} onOpenChange={open => { setMenuOpen(open); setTooltipOpen(false) }}>
    <Tooltip content={t('sidebar.moreFeatures')} side="right" open={tooltipOpen && !menuOpen} onOpenChange={setTooltipOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton variant="ghost" size="lg" className="app-shell-rail-button" label={t('sidebar.moreFeatures')} aria-current={active ? 'page' : undefined} icon={<Icon aria-hidden="true" />} />
      </DropdownMenuTrigger>
    </Tooltip>
    {/* 还焦点到触发器时不要把悬停提示带出来，同账号菜单。 */}
    <DropdownMenuContent side="right" align="start" sideOffset={8} className="w-60" onCloseAutoFocus={() => { queueMicrotask(() => setTooltipOpen(false)) }}>
      {items.map(({ serial, feature, owner }) => {
        const entry = feature.view!.more!, label = entry.label()
        // 行尾的固定按钮与打开项并列：两个菜单项，方向键都能到，不嵌套按钮；不固定时按钮隐形但占位，行宽不跳。
        // 悬停底色画在行容器上（两个菜单项各自去掉自己的高亮底色），所以图钉落在同一块底色里，不会漂到行外。
        return <div key={serial} className="group/more-row flex items-center rounded-md hover:bg-hover has-[[data-highlighted]]:bg-hover">
          <DropdownMenuItem className="min-w-0 flex-1 data-[highlighted]:bg-transparent" icon={<entry.icon />} onSelect={() => shell.openView(feature.id)}>
            <div className="flex items-center gap-2"><span className="min-w-0 truncate">{label}</span>{(feature.view!.internal || availability.internalMark(owner)) && <InternalUserMark />}</div>
          </DropdownMenuItem>
          <Tooltip content={t('sidebar.pinToRail')} side="right">
            {/* 基础件的菜单项是 28px 高、左右 8px 内边距的整行；这里收成 24px 的方钮，左右各留 4px 让 16px 图标居中。 */}
            <DropdownMenuItem className="mr-1 size-6 min-h-0 shrink-0 gap-0 px-1 py-0 opacity-0 group-hover/more-row:opacity-100 group-has-[[data-highlighted]]/more-row:opacity-100 data-[highlighted]:bg-transparent hover:!bg-foreground/10" icon={<IconPin aria-hidden="true" />} aria-label={t('sidebar.pinFeature', { name: label })} onSelect={() => shell.railPins.pin(feature.id)} />
          </Tooltip>
        </div>
      })}
      {application.pluginManagement && <>
        {items.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem icon={<IconApps />} onSelect={() => shell.openSettings('features')}>{t('settings.tabs.features')}</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}
