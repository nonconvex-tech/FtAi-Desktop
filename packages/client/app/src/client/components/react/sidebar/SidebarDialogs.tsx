import { useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconChevronDown, IconDevices, IconLoader2, IconServer } from '@tabler/icons-react'
import { AddServerContent } from './AddServerDialog'
import type { RemoteDevice } from '@/services/remote-devices.service'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { ReactRemoteDevices } from '@/stores/react/remote-devices'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogHeader
} from '../ui/Dialog'
import { Button } from '@ftai/design-system'
import { Input } from '../ui/Input'
import { deviceHealth, formatPairingCode } from '@/lib/remote-device-status'
import { DeviceProblem, deviceHealthKey } from '../remote/DeviceStatus'

/**
 * 单值输入弹窗：打开时聚焦并全选原值；空值点确认提示必填并标红，
 * 外部错误显示在输入框下方，重新输入非空内容即清除。提交中只禁用操作，弹窗与草稿保留到结果返回。
 * `validate` 是实时校验：边输入边提示，提交前再拦一次；返回空串表示合法。
 */
/**
 * 远程项目的目录要写完整路径：那台设备的宿主不展开 `~`、不认相对路径。本机先挡掉明显不对的，省一次往返。
 * 接受 POSIX 绝对路径与 Windows 的盘符、UNC 路径（被控端也可能是 Windows）。
 */
function fullPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

export function PromptContent({
  title,
  label,
  initial,
  placeholder,
  confirmText,
  error = '',
  busy,
  validate,
  onConfirm,
  onCancel
}: {
  title: string
  label: string
  initial: string
  placeholder?: string
  confirmText?: string
  error?: string
  busy: boolean
  validate?(value: string): string
  onConfirm(text: string): void
  onCancel(): void
}) {
  const { t } = useCoreMessages(),
    input = useRef<HTMLInputElement>(null),
    [text, setText] = useState(initial),
    [required, setRequired] = useState(false),
    [shownError, setShownError] = useState(error)
  useEffect(() => {
    setShownError(error)
    if (error) input.current?.focus()
  }, [error])
  const message = required ? t('common.required') : shownError
  function confirm() {
    if (busy) return
    if (!text.trim()) {
      setRequired(true)
      input.current?.focus()
      return
    }
    const invalid = validate?.(text.trim())
    if (invalid) {
      setShownError(invalid)
      input.current?.focus()
      return
    }
    onConfirm(text.trim())
  }
  return (
    <DialogContent
      className="max-w-md"
      aria-describedby={undefined}
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        input.current?.focus()
        input.current?.select()
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          confirm()
        }}
      >
        <Input
          ref={input}
          aria-label={label}
          aria-invalid={message ? true : undefined}
          value={text}
          placeholder={placeholder}
          disabled={busy}
          className={message ? 'border-destructive' : undefined}
          onChange={(event) => {
            setText(event.target.value)
            const trimmed = event.target.value.trim()
            if (trimmed) {
              setRequired(false)
              setShownError(validate?.(trimmed) ?? '')
            }
          }}
        />
        {message && (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            {message}
          </p>
        )}
      </form>
      <DialogFooter>
        <Button size="xl" variant="ghost" disabled={busy} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button size="xl" variant="primary" disabled={busy} onClick={confirm}>
          {confirmText ?? t('common.confirm')}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

export function RenameSessionDialog({
  app,
  id,
  title,
  close
}: {
  app: ReactApplication
  id: string
  title: string
  close(): void
}) {
  const { t } = useCoreMessages(),
    alive = useRef(false)
  const pending = useStore(app.sessionOperations.store, (state) => state.pending.has(id))
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <PromptContent
        title={t('sidebar.renameChat')}
        label={t('sidebar.renameChat')}
        initial={title}
        busy={pending}
        onCancel={close}
        onConfirm={(text) => {
          void app.sessionOperations.rename(id, text).then((ok) => {
            if (ok && alive.current) close()
          })
        }}
      />
    </Dialog>
  )
}

/** 对话确认放在常驻外壳，归档导致列表行卸载时不丢审批或错误。 */
export function SidebarDialogs({ app, shell }: { app: ReactApplication; shell: ReactShell }) {
  const { t, n } = useCoreMessages(),
    sidebar = shell.sidebar,
    state = useStore(sidebar.store)
  const prompt = useStore(app.sessionOperations.store, (state) => state.archivePrompt)
  const [promptView, setPromptView] = useState(prompt)
  if (prompt && prompt !== promptView) setPromptView(prompt)
  const shownPrompt = prompt ?? promptView
  const archivePending = useStore(app.sessionOperations.store, (state) =>
    prompt ? state.pending.has(prompt.sessionId) : false
  )
  const deletePrompt = useStore(app.sessionOperations.store, (state) => state.deletePrompt)
  const [deletePromptView, setDeletePromptView] = useState(deletePrompt)
  if (deletePrompt && deletePrompt !== deletePromptView) setDeletePromptView(deletePrompt)
  const shownDeletePrompt = deletePrompt ?? deletePromptView
  const deletePending = useStore(app.sessionOperations.store, (state) =>
    deletePrompt ? state.pending.has(deletePrompt.sessionId) : false
  )
  const dialog = state.dialog
  // 关闭动画期间沿用最后一次的弹窗内容；每次打开新弹窗换一代，表单状态随之重置。
  const [view, setView] = useState({ dialog, generation: 0 })
  if (dialog && dialog !== view.dialog) setView({ dialog, generation: view.generation + 1 })
  const shown = view.dialog
  let description = ''
  if (shown?.kind === 'archive')
    description = t(
      shown.taskCount
        ? 'sidebar.archiveProjectChatsWithAutomationsDescription'
        : 'sidebar.archiveProjectChatsDescription',
      { count: shown.taskCount }
    )
  if (shown?.kind === 'remove')
    description = [
      t('sidebar.removeProjectDescription'),
      shown.taskCount
        ? t('sidebar.removeProjectAutomationNotice', { count: shown.taskCount })
        : '',
      shown.worktreeCount
        ? t('sidebar.removeProjectWorktreeNotice', { count: shown.worktreeCount })
        : ''
    ]
      .filter(Boolean)
      .join(' ')
  const guard = {
    onEscapeKeyDown: (event: Event) => {
      if (state.busy) event.preventDefault()
    },
    onPointerDownOutside: (event: Event) => {
      if (state.busy) event.preventDefault()
    }
  }
  return (
    <>
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open && !state.busy) sidebar.dismissDialog()
        }}
      >
        {(shown?.kind === 'create' || shown?.kind === 'rename') && (
          <PromptContent
            key={view.generation}
            title={t(shown.kind === 'create' ? 'sidebar.newBlankProject' : 'sidebar.renameProject')}
            label={t(shown.kind === 'create' ? 'sidebar.newBlankProject' : 'sidebar.renameProject')}
            initial={shown.kind === 'rename' ? shown.name : ''}
            placeholder={shown.kind === 'create' ? t('sidebar.projectName') : undefined}
            error={state.error}
            busy={state.busy}
            onCancel={sidebar.dismissDialog}
            onConfirm={(text) => {
              void sidebar.confirmName(text)
            }}
          />
        )}
        {shown?.kind === 'remoteProject' && (
          <PromptContent
            key={view.generation}
            title={t('sidebar.remoteDevices.newProjectTitle', {
              device: app.remoteDevices?.nameOf(shown.device) || t('sidebar.remoteDevices.unnamed')
            })}
            label={t('sidebar.remoteDevices.newProjectLabel')}
            initial=""
            placeholder={t('sidebar.remoteDevices.newProjectPlaceholder')}
            confirmText={t('sidebar.remoteDevices.addAction')}
            validate={(value) => !value.trim() || fullPath(value.trim()) ? '' : t('sidebar.remoteDevices.projectErrors.notAbsolute')}
            error={state.error}
            busy={state.busy}
            onCancel={sidebar.dismissDialog}
            onConfirm={(text) => {
              void sidebar.confirmName(text)
            }}
          />
        )}
        {shown?.kind === 'addDevice' && <AddDeviceContent key={view.generation} app={app} shell={shell} />}
        {shown?.kind === 'addServer' && <AddServerContent key={view.generation} app={app} shell={shell} />}
        {shown?.kind === 'batchArchive' && (
          // 多选的批量归档：写明条数、要一并删除的已安排任务与跳过的运行中会话；确认即关闭，逐条执行后出一条提示。
          <DialogContent className="max-w-md" {...guard}>
            <DialogHeader>
              <DialogTitle>
                {t('sidebar.batch.archiveTitle', { count: n(shown.ids.length) }, shown.ids.length)}
              </DialogTitle>
              <DialogDescription>
                <span className="block">{t('sidebar.batch.archiveDescription')}</span>
                {shown.taskCount > 0 && (
                  <span className="mt-2 block">
                    {t('sidebar.batch.archiveTasks', { count: n(shown.taskCount) }, shown.taskCount)}
                  </span>
                )}
                {shown.skipped > 0 && (
                  <span className="mt-2 block">
                    {t('sidebar.batch.archiveSkipped', { count: n(shown.skipped) }, shown.skipped)}
                  </span>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="ghost" disabled={state.busy} onClick={sidebar.dismissDialog}>
                {t('common.cancel')}
              </Button>
              <Button
                size="xl" variant={shown.taskCount ? 'destructive' : 'primary'}
                disabled={state.busy}
                onClick={() => {
                  void sidebar.confirmBatchArchive()
                }}
              >
                {t('sidebar.archive')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
        {shown?.kind === 'batchDelete' && (
          // 多选的批量永久删除：始终使用破坏性确认，写明不可恢复、连带删除的任务与独享工作树以及跳过的运行中会话。
          <DialogContent className="max-w-md" {...guard}>
            <DialogHeader>
              <DialogTitle>
                {t('sidebar.batch.deleteTitle', { count: n(shown.ids.length) }, shown.ids.length)}
              </DialogTitle>
              <DialogDescription>
                <span className="block">{t('sidebar.batch.deleteDescription')}</span>
                {shown.taskCount > 0 && (
                  <span className="mt-2 block">
                    {t('sidebar.batch.deleteTasks', { count: n(shown.taskCount) }, shown.taskCount)}
                  </span>
                )}
                {shown.worktreeCount > 0 && (
                  <span className="mt-2 block">
                    {t('sidebar.batch.deleteWorktrees', { count: n(shown.worktreeCount) }, shown.worktreeCount)}
                  </span>
                )}
                {shown.skipped > 0 && (
                  <span className="mt-2 block">
                    {t('sidebar.batch.deleteSkipped', { count: n(shown.skipped) }, shown.skipped)}
                  </span>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="ghost" disabled={state.busy} onClick={sidebar.dismissDialog}>
                {t('common.cancel')}
              </Button>
              <Button
                size="xl"
                variant="destructive"
                disabled={state.busy}
                onClick={() => {
                  void sidebar.confirmBatchDelete()
                }}
              >
                {t('sidebar.delete')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
        {shown?.kind === 'removeDevice' && (
          // 移除远程设备：说清后果（只影响这台电脑的侧栏，设备上的不动）；确认即关闭，结果由主界面提示说
          <DialogContent className="max-w-md" {...guard}>
            <DialogHeader>
              <DialogTitle>
                {t('sidebar.remoteDevices.removeTitle', { device: shown.name })}
              </DialogTitle>
              <DialogDescription>{t('sidebar.remoteDevices.removeDescription')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="ghost" onClick={sidebar.dismissDialog}>
                {t('common.cancel')}
              </Button>
              <Button size="xl" variant="destructive" onClick={sidebar.confirmRemoveDevice}>
                {t('sidebar.remoteDevices.removeConfirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
        {(shown?.kind === 'archive' || shown?.kind === 'remove') && (
          // 确认即关闭、后台执行，失败只走主界面错误提示。
          <DialogContent className="max-w-md" {...guard}>
            <DialogHeader>
              <DialogTitle>
                {t(shown.kind === 'remove' ? 'sidebar.removeProject' : 'sidebar.archiveProjectChats')}
              </DialogTitle>
              <DialogDescription>
                <span className="block">{description}</span>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="ghost" disabled={state.busy} onClick={sidebar.dismissDialog}>
                {t('common.cancel')}
              </Button>
              <Button
                size="xl" variant={shown.kind === 'remove' || shown.taskCount ? 'destructive' : 'primary'}
                disabled={state.busy}
                onClick={() => {
                  void sidebar.confirmArchive()
                }}
              >
                {t(shown.kind === 'remove' ? 'sidebar.remove' : 'sidebar.archive')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!prompt}
        onOpenChange={(open) => {
          if (!open && !archivePending) app.sessionOperations.dismissArchivePrompt()
        }}
      >
        {shownPrompt && (
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>
                {t(
                  shownPrompt.running
                    ? shownPrompt.count
                      ? 'sidebar.archiveRunningScheduledChatTitle'
                      : 'sidebar.archiveRunningChatTitle'
                    : 'sidebar.archiveScheduledChatTitle'
                )}
              </DialogTitle>
              <DialogDescription>
                <span className="block">
                  {t(
                    shownPrompt.running
                      ? shownPrompt.count
                        ? 'sidebar.archiveRunningScheduledChatDescription'
                        : 'sidebar.archiveRunningChatDescription'
                      : 'sidebar.archiveScheduledChatDescription',
                    { count: shownPrompt.count }
                  )}
                </span>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="ghost" disabled={archivePending} onClick={app.sessionOperations.dismissArchivePrompt}>
                {t('common.cancel')}
              </Button>
              <Button
                size="xl"
                variant="destructive"
                disabled={archivePending}
                onClick={() => {
                  void app.sessionOperations.confirmArchivePrompt()
                }}
              >
                {t(shownPrompt.running ? 'sidebar.stopAndArchive' : 'sidebar.archive')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!deletePrompt}
        onOpenChange={(open) => {
          if (!open && !deletePending) app.sessionOperations.dismissDeletePrompt()
        }}
      >
        {shownDeletePrompt && (
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>
                {t(
                  shownDeletePrompt.running
                    ? shownDeletePrompt.taskCount
                      ? 'sidebar.deleteRunningScheduledChatTitle'
                      : 'sidebar.deleteRunningChatTitle'
                    : shownDeletePrompt.taskCount
                      ? 'sidebar.deleteScheduledChatTitle'
                      : 'sidebar.deleteChatTitle'
                )}
              </DialogTitle>
              <DialogDescription>
                <span className="block">
                  {t(
                    shownDeletePrompt.running
                      ? 'sidebar.deleteRunningChatDescription'
                      : 'sidebar.deleteChatDescription'
                  )}
                </span>
                {shownDeletePrompt.taskCount > 0 && (
                  <span className="mt-2 block">
                    {t(
                      'sidebar.deleteScheduledChatNotice',
                      { count: n(shownDeletePrompt.taskCount) },
                      shownDeletePrompt.taskCount
                    )}
                  </span>
                )}
                {shownDeletePrompt.hasUnsharedWorktree && (
                  <span className="mt-2 block">{t('sidebar.deleteWorktreeNotice')}</span>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="ghost" disabled={deletePending} onClick={app.sessionOperations.dismissDeletePrompt}>
                {t('common.cancel')}
              </Button>
              <Button
                size="xl"
                variant="destructive"
                disabled={deletePending}
                onClick={() => {
                  void app.sessionOperations.confirmDeletePrompt()
                }}
              >
                {t(shownDeletePrompt.running ? 'sidebar.stopAndDelete' : 'sidebar.delete')}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      {app.remoteDevices && <DevicePairingDialog app={app} remote={app.remoteDevices} shell={shell} />}
    </>
  )
}

/**
 * 远程设备的配对验证码对话框：何时弹出、关掉后何时再弹由侧栏状态决定（stores/react/sidebar.ts 的 syncPairing）。
 * 框里那台设备连上就自动关；连接中、过期后的自动重连与失败也接着在框里显示，停下的给重试。
 * 验证码区在各状态下同一块底色、同一最小高度，换状态时对话框不跳动。关闭动画期间沿用最后一台设备。
 */
function DevicePairingDialog({ app, remote, shell }: { app: ReactApplication; remote: ReactRemoteDevices; shell: ReactShell }) {
  const { t } = useCoreMessages()
  const pairing = useStore(shell.sidebar.store, (state) => state.pairing),
    devices = useStore(remote.store, (state) => state.devices)
  const [last, setLast] = useState(pairing)
  if (pairing && pairing !== last) setLast(pairing)
  const device = devices.find((d) => d.serverId === (pairing ?? last))
  const name = device?.name || t('sidebar.remoteDevices.unnamed'),
    status = device?.status
  return (
    <Dialog open={!!pairing} onOpenChange={(open) => { if (!open) shell.sidebar.dismissPairing() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('sidebar.remoteDevices.pairingTitle', { device: name })}</DialogTitle>
          {/* 说明跟着状态走：只有显示验证码时才让用户去那台设备上输入 */}
          <DialogDescription>
            {status?.kind === 'pairing' ? t('sidebar.remoteDevices.pairingDescription', { device: name }) : t(deviceHealthKey(deviceHealth(status ?? { kind: 'connecting' })))}
          </DialogDescription>
        </DialogHeader>
        <div
          role="status"
          className="flex min-h-14 flex-wrap items-center justify-center gap-x-2 rounded-md bg-muted px-3 py-3 text-sm text-muted-foreground"
        >
          {status?.kind === 'pairing' ? (
            <span className="font-mono text-2xl font-semibold tabular-nums tracking-widest text-foreground">
              {formatPairingCode(status.code)}
            </span>
          ) : device ? (
            <DeviceProblem app={app} shell={shell} device={device} name={name} />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 「添加远程设备」：列出同账号登记的、不是这台机器也还没加过的设备，点一台就加进侧栏并开始连接。离线的也能加，上线后自动连上。
 * 离线的收进「离线设备」分组：同一台机器重装或换了数据目录会在服务端多出一条登记，旧的那条永远离线，平铺时会把在线的淹没。
 * 有在线设备时分组默认收起；一台在线的都没有时直接展开，免得对话框里只剩一个折叠按钮。
 */
function AddDeviceContent({ app, shell }: { app: ReactApplication; shell: ReactShell }) {
  const { t, n } = useCoreMessages(),
    busy = useStore(shell.sidebar.store, (state) => state.busy),
    error = useStore(shell.sidebar.store, (state) => state.error)
  const signedIn = useStore(app.identity, (state) => Boolean(state.account?.user))
  const [candidates, setCandidates] = useState<RemoteDevice[] | null>(null),
    [failed, setFailed] = useState(false),
    [offlineOpen, setOfflineOpen] = useState(false),
    // 正在加的那一台：只有它的按钮转圈，其余的只是暂不可点
    [adding, setAdding] = useState<string | null>(null),
    [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (!signedIn) {
      setCandidates([])
      setFailed(false)
      return
    }
    let current = true
    setFailed(false)
    void (app.remoteDevices?.candidates() ?? Promise.resolve([]))
      .then((devices) => { if (current) setCandidates(devices) })
      .catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [app, signedIn, generation])
  // 读取失败与空列表都能重读：设备上线、新登记不会自己出现在已打开的对话框里
  const reload = () => { setCandidates(null); setGeneration((value) => value + 1) }
  const online = candidates?.filter((device) => device.online) ?? [],
    offline = candidates?.filter((device) => !device.online) ?? [],
    showOffline = offlineOpen || online.length === 0
  const row = (device: RemoteDevice) => {
    const name = device.name || t('sidebar.remoteDevices.unnamed'), pending = busy && adding === device.serverId
    return (
      <li key={device.serverId} className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-accent">
        <IconDevices className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-foreground" title={name}>{name}</div>
          <div className="text-xs text-muted-foreground">
            {t(device.online ? 'sidebar.remoteDevices.online' : 'sidebar.remoteDevices.offlineHint')}
          </div>
        </div>
        <Button
          variant="outline"
          size="lg"
          disabled={busy}
          aria-busy={pending || undefined}
          aria-label={t('sidebar.remoteDevices.addOne', { device: name })}
          onClick={() => { setAdding(device.serverId); void shell.sidebar.addDevice(device) }}
        >
          {pending && <IconLoader2 className="animate-spin" aria-hidden />}
          {t(pending ? 'sidebar.remoteDevices.adding' : 'sidebar.remoteDevices.addAction')}
        </Button>
      </li>
    )
  }
  const offlineLabel = t('sidebar.remoteDevices.offlineGroup', { count: n(offline.length) })
  return (
    <DialogContent className="max-w-md">
      <DialogHeader>
        <DialogTitle>{t('sidebar.remoteDevices.addTitle')}</DialogTitle>
        <DialogDescription>{t('sidebar.remoteDevices.addDescription')}</DialogDescription>
      </DialogHeader>
      {failed ? (
        <p role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <span className="min-w-0 flex-1">{t('sidebar.remoteDevices.loadFailed')}</span>
          <Button variant="outline" size="lg" onClick={reload}>{t('sidebar.remoteDevices.retry')}</Button>
        </p>
      ) : candidates === null ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <IconLoader2 className="size-4 animate-spin" aria-hidden />
          {t('sidebar.remoteDevices.loading')}
        </p>
      ) : candidates.length === 0 ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{t('sidebar.remoteDevices.none')}</p>
          <Button variant="outline" size="lg" onClick={reload}>{t('sidebar.remoteDevices.refresh')}</Button>
        </div>
      ) : (
        <div className="max-h-[min(50vh,24rem)] space-y-1 overflow-y-auto">
          {online.length > 0 && (
            <ul className="space-y-1" aria-label={t('sidebar.remoteDevices.addTitle')}>{online.map(row)}</ul>
          )}
          {offline.length > 0 && (
            <>
              {online.length > 0 && (
                <button
                  type="button"
                  aria-expanded={showOffline}
                  className="soft-ring flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
                  onClick={() => setOfflineOpen(!offlineOpen)}
                >
                  {offlineLabel}
                  <IconChevronDown className={`size-3.5 ${showOffline ? '' : '-rotate-90'}`} aria-hidden />
                </button>
              )}
              {showOffline && <ul className="space-y-1" aria-label={offlineLabel}>{offline.map(row)}</ul>}
            </>
          )}
        </div>
      )}
      {/* 添加失败的原因留在对话框里，用户就在这里重试 */}
      {error && !busy && <p role="alert" className="text-sm text-destructive" data-add-device-error>{error}</p>}
      <DialogFooter className="sm:justify-between">
        {app.startServerSetup ? (
          <Button size="xl" variant="ghost" className="gap-1.5" disabled={busy} onClick={shell.sidebar.openAddServer}>
            <IconServer className="size-4" aria-hidden />
            {t('sidebar.remoteDevices.server.title')}
          </Button>
        ) : <span />}
        {/* 添加进行中关不掉（dismissDialog 也会忽略），取消按钮一并禁用，不做点了没反应的按钮 */}
        <Button size="xl" variant="outline" disabled={busy} onClick={shell.sidebar.dismissDialog}>{t('common.cancel')}</Button>
      </DialogFooter>
    </DialogContent>
  )
}
