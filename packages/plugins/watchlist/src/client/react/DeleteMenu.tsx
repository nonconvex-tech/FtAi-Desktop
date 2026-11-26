import { useState, type ReactElement } from 'react'
import { IconFolderMinus, IconFolderPlus, IconListCheck, IconPlus, IconTrash } from '@tabler/icons-react'
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@ftai/plugin-sdk/app'
import type { WatchlistItem } from '../services/watchlist-api.ts'
import { formatWatchlistName } from '../lib/watchlist-symbol.ts'
import { GroupNameDialog } from './GroupBar.tsx'
import { findWatchlistItem, useEnvironment, useMessages, useRuntimeSelector } from './context.tsx'
import { shallowEqual } from './store-selector.ts'

/**
 * 行右键菜单（加入分组、移出本组、批量选择、删除自选）：整张列表只保留一个菜单；轮询会替换行对象，因此只记代码，执行时读取当前行。
 * onBatchSelect 只由支持批量管理的列表布局传入，多栏不给就不显示这一项。
 */
export function DeleteMenu({ children, onDelete, onBatchSelect, onCloseAutoFocus }: {
  children: ReactElement
  onDelete(item: WatchlistItem): void
  onBatchSelect?: ((item: WatchlistItem) => void) | undefined
  onCloseAutoFocus(event: Event): void
}) {
  const { runtime } = useEnvironment(), { t } = useMessages()
  const [symbol, setSymbol] = useState<string | null>(null)
  // 菜单包着整张表体：只取命中行的代码与名称，报价批次不让它重渲染（重渲染会连带克隆表体）。
  const state = useRuntimeSelector(value => {
    const item = findWatchlistItem(value.items, symbol)
    return {
      symbol: item?.symbol,
      name: item?.name,
      groups: value.groups,
      activeGroup: value.activeGroup,
      pending: item ? value.pending.has(item.symbol) : false,
    }
  }, shallowEqual)
  const target = state.symbol === undefined ? undefined : { symbol: state.symbol, name: state.name ?? null }
  const activeGroup = state.activeGroup
  // 「新建分组…」：菜单关掉后弹命名框，记下当时的标的；轮询替换行对象不影响，建组时只用代码。
  const [createFor, setCreateFor] = useState<{ symbol: string, name: string } | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  // 列表仍接收下一次右键，更新同一个菜单；模态根会屏蔽菜单外的行，无法直接换目标。
  return <ContextMenu modal={false}>
    <ContextMenuTrigger asChild onContextMenu={event => {
      const symbol = (event.target as Element).closest<HTMLElement>('tr[data-symbol]')?.dataset.symbol
      // 表头、加载与空态行不提供删除；不能沿用上一次命中的标的。
      if (!symbol) { setSymbol(null); event.preventDefault(); return }
      // 右键也代表用户当前选中的行，否则菜单目标与视觉高亮会脱节。
      if (typeof runtime.select === "function") runtime.select(symbol)
      setSymbol(symbol)
    }}>{children}</ContextMenuTrigger>
    <ContextMenuContent className="min-w-40" onCloseAutoFocus={event => {
      // 焦点交给命名框，不让退场菜单把焦点还给行。
      if (createOpen) event.preventDefault()
      else onCloseAutoFocus(event)
    }}>
      <ContextMenuSub>
        <ContextMenuSubTrigger disabled={!target}><IconFolderPlus />{t('groups.addTo')}</ContextMenuSubTrigger>
        <ContextMenuSubContent className="min-w-36">
          {state.groups.map(group => {
            const member = !!target && runtime.isGroupMember(group.id, target.symbol)
            return <ContextMenuCheckboxItem key={group.id} checked={member} onSelect={() => {
              if (target) runtime.setGroupMember(group.id, target.symbol, !member)
            }}>{group.name}</ContextMenuCheckboxItem>
          })}
          {/* 没有分组、或想放的分组还没建时，就地新建并加入，不用退出菜单去标签条找「+」。 */}
          {state.groups.length > 0 && <ContextMenuSeparator />}
          <ContextMenuItem onSelect={() => {
            if (!target) return
            setCreateFor({ symbol: target.symbol, name: formatWatchlistName(target.name, target.symbol) })
            setCreateOpen(true)
          }}><IconPlus />{t('groups.createWith')}</ContextMenuItem>
        </ContextMenuSubContent>
      </ContextMenuSub>
      {activeGroup && target && (
        <ContextMenuItem onSelect={() => runtime.setGroupMember(activeGroup.id, target.symbol, false)}>
          <IconFolderMinus />{t('groups.removeFromGroup')}
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      {onBatchSelect && (
        <ContextMenuItem disabled={!target} onSelect={() => {
          const item = target && findWatchlistItem(runtime.getSnapshot().items, target.symbol)
          if (item) onBatchSelect(item)
        }}>
          <IconListCheck />{t('deletion.batch.select')}
        </ContextMenuItem>
      )}
      <ContextMenuItem className="text-destructive" disabled={!target || state.pending}
        onSelect={() => {
          // 删除确认要整行条目：执行时读当前行。
          const item = target && findWatchlistItem(runtime.getSnapshot().items, target.symbol)
          if (item) onDelete(item)
        }}>
        <IconTrash />{t('deletion.action')}
      </ContextMenuItem>
    </ContextMenuContent>
    <GroupNameDialog
      open={createOpen}
      onOpenChange={setCreateOpen}
      title={t('groups.createTitle')}
      hint={createFor ? t('groups.createWithHint', { name: createFor.name }) : undefined}
      onSubmit={name => { if (createFor) runtime.createGroup(name, { symbol: createFor.symbol, select: false }) }}
    />
  </ContextMenu>
}
