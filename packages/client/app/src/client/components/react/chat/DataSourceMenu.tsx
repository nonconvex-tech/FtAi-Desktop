import { Fragment } from 'react'
import { useStore } from 'zustand'
import * as Primitive from '@radix-ui/react-dropdown-menu'
import { IconCheck, IconDatabase, IconMinus, IconSettings } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSettingFailure } from '@/composables/react/useRemoteDevice'
import { useSessionValue } from '@/composables/react/useSession'
import { useOptionalShell } from '@/composables/react/useShell'
import { effectiveDataSelections, sourceSelection } from '@/stores/react/composer-data'
import type { DataSourceSelection } from '@/types'
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../ui/DropdownMenu'
import { MENU_INDICATOR } from '../ui/menu-styles'

// 源行要三态（全选、部分、未选）并双向 sticky，基础勾选项只有两态，所以源行用原语自己画；
// 标记与分类行（基础勾选项）共用右侧槽位 MENU_INDICATOR：全选为对勾、部分为短横、未选为空，整份菜单只有一种多选标记。
// 行高 h-7（1.75rem）：源行双向 sticky 的偏移按 ROW_REM 累加，两者必须一致。
const ROW_REM = 1.75
const SOURCE_ROW =
  'group sticky z-10 flex h-7 cursor-default select-none items-center gap-2 bg-popover pl-2.5 pr-8 text-sm font-medium outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50'

/** 「+」菜单里的数据源勾选，模型按需查询勾上的；有勾选时行尾显示数量，一个可用的源都没有时不显示。 */
export function DataSourceMenu({ sessionId }: { sessionId: string }) {
  const { workspace, composer, identity } = useApplication(), shell = useOptionalShell(), { t, locale } = useCoreMessages(), failed = useSettingFailure()
  const sources = useStore(composer.store, (state) => state.sources),
    enablement = useStore(composer.store, (state) => state.enablement),
    internal = useStore(identity, (state) => state.account?.internal === true),
    selections = useSessionValue(sessionId, (session) => session.dataSourceSelections)
  const visible = sources.filter((source) => (internal || source.visibility !== 'internal') && sourceSelection(source, enablement))
  if (!visible.length) return null
  const effective = effectiveDataSelections(visible, enablement, selections ?? [])
  const nameOf = ({ id, locales }: (typeof sources)[number]) =>
    (locales[locale()] ?? locales['zh-CN'] ?? locales['en-US'] ?? Object.values(locales)[0])?.name ?? id
  function select(sourceId: string, value: DataSourceSelection | null) {
    const rest = (workspace.getSession(sessionId)?.dataSourceSelections ?? []).filter((item) => item.sourceId !== sourceId)
    void workspace.setDataSelections(sessionId, value ? [...rest, value] : rest).then((saved) => { if (!saved) failed() })
  }
  const itemCount = (count: number) => t('chat.composer.dataMenuItemCount', { count })
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger aria-label={t(effective.length ? 'chat.composer.dataMenuWithCount' : 'chat.composer.dataMenu', { count: effective.length })}>
        <IconDatabase />
        <span className="min-w-0 flex-1 truncate">{t('chat.composer.dataMenu')}</span>
        {effective.length > 0 && <span className="shrink-0 text-xs tabular-nums text-muted-foreground" aria-hidden="true">{effective.length}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="flex w-80 flex-col overflow-hidden p-0" aria-label={t('chat.composer.dataMenu')}>
        {/* 上下 4px 留白放在滚动容器外层：sticky 的 top/bottom 以滚动容器内容盒为准，
            留白若给滚动容器，正在滚动的行会从两摞外侧漏出来；页脚固定在滚动区之外。 */}
        <div className="flex min-h-0 flex-1 flex-col py-1">
          {/* 不画滚动条：8px thumb 会压住行尾的条目数，底摞的源行本身已经提示下面还有内容 */}
          <div className="scrollbar-none min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {visible.map((source, index) => {
              const allowed = sourceSelection(source, enablement)!.categoryIds,
                categories = source.categories.filter((category) => !allowed || allowed.includes(category.id)),
                selected = effective.find((item) => item.sourceId === source.id),
                ids = new Set(selected ? selected.categoryIds ?? categories.map((category) => category.id) : []),
                checked = ids.size === categories.length ? !!selected : ids.size > 0 && 'indeterminate'
              return (
                <Fragment key={source.id}>
                  {index > 0 && <DropdownMenuSeparator className="mx-0" />}
                  {/* 滚过的源行钉在顶部、未滚到的钉在底部，偏移按行高累加。钉住时要盖住底下滚动的分类行：满宽、直角、不透明底。 */}
                  <Primitive.CheckboxItem
                    className={SOURCE_ROW}
                    style={{ top: `${index * ROW_REM}rem`, bottom: `${(visible.length - 1 - index) * ROW_REM}rem` }}
                    checked={checked}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(value) => select(source.id, value === true ? { sourceId: source.id } : null)}
                  >
                    <span className="min-w-0 flex-1 truncate">{nameOf(source)}</span>
                    <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">{itemCount(source.totalItemCount)}</span>
                    <span className={MENU_INDICATOR} aria-hidden="true">
                      {checked === 'indeterminate' ? <IconMinus className="size-4" /> : checked && <IconCheck className="size-4" />}
                    </span>
                  </Primitive.CheckboxItem>
                  {categories.map((category) => (
                    <DropdownMenuCheckboxItem
                      key={category.id}
                      className="pl-6"
                      checked={ids.has(category.id)}
                      onSelect={(event) => event.preventDefault()}
                      onCheckedChange={(value) => {
                        const next = categories.map((item) => item.id).filter((id) => (id === category.id ? value === true : ids.has(id)))
                        select(source.id, !next.length ? null : next.length === categories.length ? { sourceId: source.id } : { sourceId: source.id, categoryIds: next })
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{category.title}</span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{itemCount(category.itemCount)}</span>
                    </DropdownMenuCheckboxItem>
                  ))}
                </Fragment>
              )
            })}
          </div>
        </div>
        {shell && (
          <div className="border-t border-muted p-1">
            <DropdownMenuItem onSelect={() => shell.openSettings('dataSources')}>
              <IconSettings />
              <span>{t('chat.composer.dataMenuManage')}</span>
            </DropdownMenuItem>
          </div>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
