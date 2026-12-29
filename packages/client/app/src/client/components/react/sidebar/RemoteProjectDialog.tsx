import { Fragment, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconCornerLeftUp, IconFolder } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName, useRemoteDevice } from '@/composables/react/useRemoteDevice'
import { displayWorkspaceFilePath, pathCrumbs } from '@/lib/path-display'
import { remoteListsDirectories } from '@/lib/session-location'
import type { RemoteDirectory } from '@/services/project.service'
import type { ReactShell } from '@/stores/react/shell'
import { Button } from '../ui/Button'
import { Checkbox } from '../ui/Checkbox'
import { Crumb } from '../ui/Crumb'
import { DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog'
import { Input } from '../ui/Input'
import { LoadingRow } from '../ui/LoadingRow'
import { Placeholder } from '../ui/Placeholder'
import { SegmentedControl } from '../ui/SegmentedControl'
import { Spinner } from '../ui/Spinner'

/**
 * 在远程设备上添加项目：点选那台设备上的目录，或直接输入路径。本机的文件夹选择框选不到那台设备。
 * 旧版宿主不能列目录、也不认 `~`，只给路径输入。
 */

/** 本机先挡掉明显不对的写法，省一次往返。POSIX 绝对路径与 Windows 的盘符、UNC 路径都算（被控端也可能是 Windows）。 */
function acceptable(path: string, tilde: boolean): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') || (tilde && /^~(?:[\\/]|$)/.test(path))
}

/** 逐级打开那台设备上的目录。同时只认最后一次请求的结果：连点两级时先发的可能后到。 */
function useDirectoryBrowser(shell: ReactShell, device: string, enabled: boolean) {
  const [directory, setDirectory] = useState<RemoteDirectory | null>(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    [showHidden, setShowHidden] = useState(false)
  const latest = useRef(0)
  async function open(path: string | undefined, hidden = showHidden) {
    const request = ++latest.current
    setLoading(true)
    setError('')
    const result = await shell.sidebar.listRemoteDirectories(device, path, hidden)
    if (request !== latest.current) return
    setLoading(false)
    if ('error' in result) setError(result.error)
    else setDirectory(result.directory)
  }
  useEffect(() => {
    if (enabled) void open(undefined)
    return () => { latest.current++ }
    // 只在打开弹窗（或刚得知能列目录）时读一次主目录，之后由用户点
  }, [enabled])
  return {
    directory, loading, error, showHidden, open,
    toggleHidden(hidden: boolean) {
      setShowHidden(hidden)
      void open(directory?.path, hidden)
    }
  }
}

export function RemoteProjectContent({ shell, device }: { shell: ReactShell; device: string }) {
  const { t } = useCoreMessages(),
    { sidebar } = shell,
    busy = useStore(sidebar.store, (state) => state.busy),
    failure = useStore(sidebar.store, (state) => state.error)
  const target = useRemoteDevice({ device }),
    name = useDeviceName(target)
  // 弹窗开着时断线重连，沿用断线前知道的，不来回换界面
  const lists = remoteListsDirectories(target),
    [browsable, setBrowsable] = useState(lists === true)
  if (lists !== undefined && lists !== browsable) setBrowsable(lists)
  const [chosen, setChosen] = useState<'browse' | 'path'>('browse'),
    browsing = browsable && chosen === 'browse'
  const browser = useDirectoryBrowser(shell, device, browsable),
    { directory } = browser
  const input = useRef<HTMLInputElement>(null),
    // 没改过时跟着浏览到的目录，改过的留着
    [edited, setEdited] = useState<string | null>(null),
    [invalid, setInvalid] = useState(''),
    text = edited ?? (directory ? displayWorkspaceFilePath(directory.path, { homeDir: directory.home ?? undefined }) : '')
  const problem = (value: string) =>
    acceptable(value, browsable) ? '' : t(browsable ? 'sidebar.remoteDevices.projectErrors.notFullPath' : 'sidebar.remoteDevices.projectErrors.notAbsolute')
  useEffect(() => {
    if (!browsing) input.current?.select()
  }, [browsing])
  // 上一次添加失败的说法只对那一次的路径有意义：换了目录或改了路径就收起
  const [seen, setSeen] = useState('')
  const failed = failure !== seen ? failure : ''
  const moveOn = () => setSeen(failure)
  function submit() {
    if (busy) return
    const path = browsing ? directory?.path : text.trim()
    if (path === undefined) return
    const wrong = browsing ? '' : path ? problem(path) : t('common.required')
    setInvalid(wrong)
    if (wrong) {
      input.current?.focus()
      return
    }
    setSeen('')
    void sidebar.confirmName(path)
  }
  const message = browsing ? browser.error || failed : invalid || failed
  return (
    <DialogContent
      aria-describedby={undefined}
      onOpenAutoFocus={(event) => {
        if (browsing) return
        event.preventDefault()
        input.current?.focus()
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('sidebar.remoteDevices.newProjectTitle', { device: name })}</DialogTitle>
      </DialogHeader>
      {browsable && (
        <SegmentedControl
          role="radiogroup"
          label={t('sidebar.remoteDevices.browse.modeLabel')}
          className="justify-self-start"
          value={chosen}
          options={[
            { value: 'browse', label: t('sidebar.remoteDevices.browse.modeBrowse') },
            { value: 'path', label: t('sidebar.remoteDevices.browse.modePath') }
          ]}
          disabled={busy}
          onValueChange={(mode) => {
            setChosen(mode)
            moveOn()
          }}
        />
      )}
      {browsing ? (
        <DirectoryBrowser browser={browser} disabled={busy} onOpen={(path) => { moveOn(); void browser.open(path) }} />
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <Input
            ref={input}
            aria-label={t('sidebar.remoteDevices.newProjectLabel')}
            aria-invalid={message ? true : undefined}
            value={text}
            placeholder={t(browsable ? 'sidebar.remoteDevices.browse.placeholder' : 'sidebar.remoteDevices.newProjectPlaceholder')}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.value.trim()
              setEdited(event.target.value)
              setInvalid(value ? problem(value) : '')
              moveOn()
            }}
          />
          {message && <p role="alert" className="mt-1.5 text-xs text-destructive">{message}</p>}
        </form>
      )}
      {browsing && message && <p role="alert" className="text-xs text-destructive">{message}</p>}
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={sidebar.dismissDialog}>{t('common.cancel')}</Button>
        <Button disabled={busy || (browsing && (!directory || browser.loading))} aria-busy={busy || undefined} onClick={submit}>
          {busy && <Spinner />}
          {t(browsing ? 'sidebar.remoteDevices.browse.addCurrent' : 'sidebar.remoteDevices.addAction')}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

/** 当前目录的各级（点了回到那一级）、它的子目录（点了进去）与「显示隐藏目录」。读下一级时留着这一级，不闪空。 */
function DirectoryBrowser({ browser, disabled, onOpen }: {
  browser: ReturnType<typeof useDirectoryBrowser>
  disabled: boolean
  onOpen(path: string | undefined): void
}) {
  const { t, n } = useCoreMessages()
  const { directory, loading, showHidden } = browser
  const list = useRef<HTMLDivElement>(null),
    shown = useRef(directory?.path)
  // 换了目录：回到顶部。点的那一行已经不在了，焦点接到列表上，键盘用户接着往下走
  useEffect(() => {
    if (!directory || shown.current === directory.path) return
    if (shown.current !== undefined) list.current?.focus({ preventScroll: true })
    shown.current = directory.path
    if (list.current) list.current.scrollTop = 0
  }, [directory])
  const crumbs = directory ? pathCrumbs(directory.path, directory.home) : []
  const row = 'focus-ring flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground enabled:hover:bg-accent [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground'
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-5 min-w-0 items-center gap-2">
        <nav aria-label={t('sidebar.remoteDevices.browse.location')} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-sm">
          {crumbs.map((crumb, index) => (
            <Fragment key={crumb.path}>
              {index > 0 && <span aria-hidden className="text-tertiary">›</span>}
              {index === crumbs.length - 1
                ? <span aria-current="location" className="min-w-0 truncate font-medium text-foreground" title={crumb.path}>{crumb.label}</span>
                : <Crumb onClick={() => { if (!disabled) onOpen(crumb.path) }}>{crumb.label}</Crumb>}
            </Fragment>
          ))}
        </nav>
        {loading && directory && <Spinner />}
      </div>
      <div
        ref={list}
        role="group"
        tabIndex={-1}
        aria-label={t('sidebar.remoteDevices.browse.list')}
        aria-busy={loading || undefined}
        className="h-64 overflow-y-auto rounded-lg border p-1 outline-none"
      >
        {directory ? (
          <>
            {directory.parent !== null && (
              <button type="button" className={row} disabled={disabled} onClick={() => onOpen(directory.parent!)}>
                <IconCornerLeftUp aria-hidden />
                {t('sidebar.remoteDevices.browse.up')}
              </button>
            )}
            {directory.entries.map((entry) => (
              <button key={entry.path} type="button" className={row} disabled={disabled} title={entry.name} onClick={() => onOpen(entry.path)}>
                <IconFolder aria-hidden />
                <span className="min-w-0 truncate">{entry.name}</span>
              </button>
            ))}
            {directory.entries.length === 0 && <Placeholder plain>{t('sidebar.remoteDevices.browse.empty')}</Placeholder>}
          </>
        ) : loading ? (
          <LoadingRow fill label={t('sidebar.remoteDevices.browse.loading')} />
        ) : (
          <Placeholder plain className="h-full">
            <Button variant="outline" size="sm" onClick={() => onOpen(undefined)}>{t('sidebar.remoteDevices.retry')}</Button>
          </Placeholder>
        )}
      </div>
      {directory?.truncated && (
        <p className="text-xs text-muted-foreground">
          {t('sidebar.remoteDevices.browse.truncated', { count: n(directory.entries.length) }, directory.entries.length)}
        </p>
      )}
      <label className="flex items-center gap-2 self-start text-xs text-muted-foreground">
        <Checkbox checked={showHidden} disabled={disabled || !directory} onCheckedChange={browser.toggleHidden} />
        {t('sidebar.remoteDevices.browse.showHidden')}
      </label>
    </div>
  )
}
