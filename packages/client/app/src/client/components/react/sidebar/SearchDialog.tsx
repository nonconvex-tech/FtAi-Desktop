import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconSearch, IconX, IconZoomCancel } from '@tabler/icons-react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { comboFromEvent } from '@/lib/keybinding-utils'
import { focusSnippet, mergeSearchRows, searchTerms, termRanges, type SessionSearchContent } from '@/lib/session-search'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { Project } from '@/types'
import { Dialog, DialogClose, DialogTitle, DialogDescription, DialogOpenMark } from '../ui/Dialog'
import { EscapeLayer } from '../ui/EscapeLayer'
import { Button } from '../ui/Button'
import { EmptyState } from '../ui/EmptyState'
import { ScrollArea } from '../ui/ScrollArea'
import { Spinner } from '../ui/Spinner'
import { ShortcutHint } from '../common/ShortcutHint'
import { DeviceTag } from './SidebarParts'

const SEARCH_PAGE_SIZE = 50
// Mod+1…Mod+9 直达前九条结果；提示与按键处理共用此数。
const QUICK_PICK_COUNT = 9

function Highlight({ text, terms }: { text: string; terms: readonly string[] }) {
  const parts = []
  let cursor = 0
  for (const [start, end] of termRanges(text, terms)) {
    parts.push(
      text.slice(cursor, start),
      <mark key={start} className="bg-transparent font-semibold text-primary">
        {text.slice(start, end)}
      </mark>
    )
    cursor = end
  }
  return (
    <>
      {parts}
      {text.slice(cursor)}
    </>
  )
}

const SearchResultRow = memo(function SearchResultRow({
  id,
  index,
  listId,
  title,
  content,
  terms,
  projectName,
  device,
  isActive,
  onHover,
  onChoose
}: {
  id: string
  index: number
  listId: string
  title: string
  content: SessionSearchContent | undefined
  terms: readonly string[]
  projectName: string | undefined
  device: string | undefined
  isActive: boolean
  onHover(index: number): void
  onChoose(id: string): void
}) {
  const { t } = useCoreMessages()
  return (
    <button
      id={`${listId}-${id}`}
      type="button"
      role="option"
      aria-selected={isActive}
      className="focus-ring flex min-h-10 w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm aria-selected:bg-accent aria-selected:text-accent-foreground"
      onMouseEnter={() => onHover(index)}
      onClick={() => onChoose(id)}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-foreground">
          <Highlight text={title} terms={terms} />
        </span>
        {/* 命中在对话内容里：补一行片段，点开后滚到这条消息 */}
        {content && (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            <span className="mr-1.5 text-tertiary">
              {t(content.role === 'user' ? 'sidebar.searchRoleUser' : 'sidebar.searchRoleAssistant')}
            </span>
            <Highlight text={focusSnippet(content.snippet, terms)} terms={terms} />
          </span>
        )}
      </span>
      {projectName && (
        <span className="ml-auto max-w-36 shrink-0 truncate text-right text-xs text-muted-foreground">
          {projectName}
        </span>
      )}
      {/* 远程设备上的会话补上设备名 */}
      {device !== undefined && <DeviceTag device={device} />}
      {index < QUICK_PICK_COUNT && <ShortcutHint className="shrink-0" keys={`mod+${index + 1}`} />}
    </button>
  )
})

function SearchDialogBody({ app, shell }: { app: ReactApplication; shell: ReactShell }) {
  const { t } = useCoreMessages(),
    sidebar = shell.sidebar
  const query = useStore(sidebar.store, (state) => state.query)
  const sessions = useStore(app.workspace.store, (state) => state.sessions),
    ids = useStore(app.workspace.store, (state) => state.sessionIds),
    projects = useStore(app.workspace.store, (state) => state.projects)
  const projectMap = useMemo(() => {
    const map = new Map<string, Project>()
    for (const project of projects) map.set(project.id, project)
    return map
  }, [projects])
  const visibleIds = useMemo(
    () => app.workspace.visibleIds(sessions, ids),
    [app, sessions, ids]
  )
  const search = app.sessionSearch
  const wanted = query.trim()
  const hits = useStore(search.store, (state) => state.hits),
    pending = useStore(search.store, (state) => state.query !== wanted),
    indexing = useStore(search.store, (state) => state.indexing)
  useEffect(() => search.search(wanted), [search, wanted])
  useEffect(() => () => search.search(''), [search])
  const terms = useMemo(() => searchTerms(query), [query])
  const results = useMemo(
    () => mergeSearchRows(visibleIds, (id) => sessions.get(id), terms, hits, pending),
    [visibleIds, sessions, terms, hits, pending]
  )
  const [active, setActive] = useState(0),
    [renderLimit, setRenderLimit] = useState(SEARCH_PAGE_SIZE),
    input = useRef<HTMLInputElement>(null),
    selected = useRef(false),
    returnFocus = useRef<HTMLElement | null>(null),
    listId = useId()
  const activeIndex = results.length ? Math.min(active, results.length - 1) : -1
  const activeId = activeIndex >= 0 ? results[activeIndex]!.id : undefined
  const effectiveLimit = Math.min(results.length, Math.max(renderLimit, activeIndex + 1))
  const renderedResults = useMemo(
    () => results.slice(0, effectiveLimit),
    [results, effectiveLimit]
  )
  useEffect(() => {
    setActive(0)
    setRenderLimit(SEARCH_PAGE_SIZE)
  }, [query])
  useEffect(() => {
    if (activeId)
      document.getElementById(`${listId}-${activeId}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId, listId])
  const choose = useCallback(
    (id: string) => {
      const content = results.find((row) => row.id === id)?.content
      const target = content && { messageSeq: content.messageSeq, role: content.role, terms }
      if (app.chatNavigation.openSession(id, { target })) {
        selected.current = true
        sidebar.closeSearch()
      }
    },
    [app, sidebar, results, terms]
  )
  return (
    <EscapeLayer>
      {(revision) => (
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[var(--dialog-overlay)]" />
          <DialogPrimitive.Content
            data-react-escape-layer=""
            data-react-escape-revision={revision}
            className="modal-card rounded-surface fixed left-1/2 top-[18vh] z-50 grid w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 gap-0 overflow-hidden bg-popover p-0"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              selected.current = false
              returnFocus.current =
                document.activeElement instanceof HTMLElement ? document.activeElement : null
              input.current?.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              // 显式定位结果后焦点进入目标输入框；Esc 回原控件。原侧栏已卸载时回聊天编辑器。
              const editor = document.querySelector<HTMLElement>(
                '[data-chat-main] [data-composer-editor]'
              )
              if (selected.current) editor?.focus()
              else if (returnFocus.current?.isConnected) returnFocus.current.focus()
              else editor?.focus()
            }}
            onKeyDownCapture={(event) => {
              if (event.nativeEvent.isComposing || event.repeat) return
              const match = /^mod\+(\d)$/.exec(comboFromEvent(event.nativeEvent) ?? ''),
                position = match ? Number(match[1]) : 0,
                id = position >= 1 && position <= QUICK_PICK_COUNT ? results[position - 1]?.id : undefined
              if (id) {
                event.preventDefault()
                event.stopPropagation()
                choose(id)
              }
            }}
          >
            <DialogOpenMark />
            <DialogTitle className="sr-only">{t('sidebar.searchChatsTitle')}</DialogTitle>
            <DialogDescription className="sr-only">
              {t('sidebar.searchChatsDescription')}
            </DialogDescription>
            <div className="flex h-14 items-center gap-3 border-b border-border/70 px-4">
              <IconSearch className="size-5 shrink-0 text-muted-foreground" />
              <input
                ref={input}
                type="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={activeId ? `${listId}-${activeId}` : undefined}
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(event) => sidebar.setQuery(event.target.value)}
                aria-label={t('sidebar.searchChatsTitle')}
                placeholder={t('sidebar.searchChats')}
                className="h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:outline-none [&::-webkit-search-cancel-button]:hidden"
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (['ArrowDown', 'ArrowUp'].includes(event.key) && results.length) {
                    event.preventDefault()
                    const next =
                      (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + results.length) %
                      results.length
                    setActive(next)
                    if (next >= renderLimit - 5 && renderLimit < results.length) {
                      setRenderLimit((limit) =>
                        Math.min(results.length, Math.max(limit + SEARCH_PAGE_SIZE, next + 1))
                      )
                    }
                  }
                  if (event.key === 'Enter' && activeId) {
                    event.preventDefault()
                    choose(activeId)
                  }
                }}
              />
              {query && (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="shrink-0"
                  aria-label={t('sidebar.clearSearch')}
                  onClick={() => {
                    sidebar.setQuery('')
                    input.current?.focus()
                  }}
                >
                  <IconX />
                </Button>
              )}
            </div>
            {(!!results.length || indexing) && (
              <div className="flex h-8 items-end justify-between gap-3 px-4 pb-1 text-xs font-medium text-muted-foreground">
                <span className="shrink-0">
                  {t(terms.length ? 'sidebar.searchResults' : 'sidebar.recentChats')}
                </span>
                {indexing && (
                  <span role="status" className="flex min-w-0 items-center gap-1.5 font-normal">
                    <Spinner />
                    <span className="truncate">{t('sidebar.searchIndexing')}</span>
                  </span>
                )}
              </div>
            )}
            {/* 覆盖式滚动条；面板是 grid，滚动区作为网格项被拉伸到确定高度，视口的 h-full 才能滚动。 */}
            <ScrollArea
              className="max-h-[min(52vh,22rem)] overscroll-contain"
              onScroll={(event) => {
                if (renderLimit >= results.length) return
                const viewport = event.currentTarget
                if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 160) {
                  setRenderLimit((limit) => Math.min(results.length, limit + SEARCH_PAGE_SIZE))
                }
              }}
            >
              {results.length ? (
                <div id={listId} role="listbox" className="px-1.5 pb-1.5">
                  {renderedResults.map(({ id, content }, index) => {
                    const session = sessions.get(id)!
                    const projectName = session.projectId
                      ? projectMap.get(session.projectId)?.name
                      : undefined
                    return (
                      <SearchResultRow
                        key={id}
                        id={id}
                        index={index}
                        listId={listId}
                        title={session.title}
                        content={content}
                        terms={terms}
                        projectName={projectName}
                        device={session.device}
                        isActive={index === activeIndex}
                        onHover={setActive}
                        onChoose={choose}
                      />
                    )
                  })}
                </div>
              ) : (
                <div
                  id={listId}
                  role="listbox"
                  className="flex min-h-40 items-center justify-center"
                >
                  {/* 正文结果还没回来时留白，不先说没有 */}
                  {!pending && (
                    <EmptyState
                      icon={<IconZoomCancel />}
                      title={t(terms.length ? 'sidebar.noSearchResults' : 'sidebar.noChats')}
                      description={terms.length ? t('sidebar.noSearchResultsHint') : undefined}
                    />
                  )}
                </div>
              )}
            </ScrollArea>
            <div className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/70 px-3 py-2 text-xs text-muted-foreground">
              {!!results.length && (
                <>
                  <span className="flex items-center gap-1.5">
                    <span className="flex items-center gap-1">
                      <ShortcutHint keys="arrowup" />
                      <ShortcutHint keys="arrowdown" />
                    </span>
                    {t('sidebar.searchNavigate')}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <ShortcutHint keys="enter" />
                    {t('sidebar.searchOpenResult')}
                  </span>
                </>
              )}
              <span className="ml-auto flex items-center gap-1.5">
                <ShortcutHint keys="escape" />
                {t('common.close')}
              </span>
            </div>
            <DialogClose className="sr-only">{t('common.close')}</DialogClose>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      )}
    </EscapeLayer>
  )
}

/**
 * 标题按宿主目录在输入的同时过滤，对话内容由宿主搜（stores/react/session-search.ts），到了再合进来；焦点留输入框，结果导航
 * 不触发发送或终止后台流。
 * 直接组 Dialog 原语：面板固定在窗口上部、没有开合动画，结果数量变化时输入框不跳动。
 * 关闭态仅订阅 searchOpen，不订阅会话目录、不做排序或过滤。
 */
export function SearchDialog({ app, shell }: { app: ReactApplication; shell: ReactShell }) {
  const open = useStore(shell.sidebar.store, (state) => state.searchOpen)
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) shell.sidebar.closeSearch()
      }}
    >
      {open ? <SearchDialogBody app={app} shell={shell} /> : null}
    </Dialog>
  )
}
