import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { IconCheck, IconCopy, IconLoader2, IconServer } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { useManagedModelExtension } from '@/lib/managed-provider-registry'
import { formatPairingCode } from '@/lib/remote-device-status'
import { DeviceProblem } from '../remote/DeviceStatus'
import type { ReactApplication } from '@/stores/react/application'
import { NO_REMOTE_DEVICES } from '@/composables/react/useSessionStates'
import type { ServerSetup, ServerSetupNotice } from '@/stores/react/server-setup'
import type { ReactShell } from '@/stores/react/shell'
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/Dialog'
import { Button } from '@ftai/design-system'
import { Switch } from '../ui/Switch'

/**
 * 「添加新的 Linux 服务器」对话框（流程见 stores/react/server-setup.ts）。三段竖排：在服务器上运行命令 → 在浏览器里确认登录 →
 * 连接。一轮流程跟着对话框走：打开时开始，关掉就停。
 */
export function AddServerContent({ app, shell }: { app: ReactApplication; shell: ReactShell }) {
  const { t } = useCoreMessages()
  // 在 effect 里建、在清理里停：开发模式下 effect 会跑两遍，不能让第二遍拿到已经停掉的那一轮
  const [setup, setSetup] = useState<ServerSetup | null>(null)
  useEffect(() => {
    const created = app.startServerSetup?.()
    setSetup(created ?? null)
    return () => created?.dispose()
  }, [app])
  return (
    <DialogContent className="max-w-lg">
      <DialogHeader>
        <DialogTitle>{t('sidebar.remoteDevices.server.title')}</DialogTitle>
        <DialogDescription>{t('sidebar.remoteDevices.server.description')}</DialogDescription>
      </DialogHeader>
      {setup && <ServerSteps app={app} shell={shell} setup={setup} />}
    </DialogContent>
  )
}

/**
 * 「设备」专属页内嵌的「添加 Linux 服务器」向导：复用同一套步骤与托管凭据共享逻辑，但由 `application.serverSetup` 保活，
 * 切换去首页或设置页后再切回不会丢掉这一轮进度。
 */
export function ServerSetupPanel({
  onSwitchToAccountDevices,
  onDoneReveal,
}: {
  onSwitchToAccountDevices?: () => void
  onDoneReveal?: (serverId: string) => void
}) {
  const app = useApplication()
  const shell = useShell()
  const manager = app.serverSetup
  const active = useStore(manager?.store ?? NO_SERVER_SETUP, (state) => state.active)
  useEffect(() => {
    manager?.ensure()
  }, [manager])
  if (!active) return null
  return (
    <ServerSteps
      app={app}
      shell={shell}
      setup={active}
      inline
      onAddListed={onSwitchToAccountDevices}
      onDoneReveal={(serverId) => {
        manager?.cancel()
        if (onDoneReveal) onDoneReveal(serverId)
        else {
          shell.openHome()
          if (!shell.layout.store.getState().open) shell.layout.setOpen(true)
          shell.sidebar.revealDevice(serverId)
        }
      }}
    />
  )
}

const NO_SERVER_SETUP = {
  getState: () => ({ active: null as ServerSetup | null }),
  getInitialState: () => ({ active: null as ServerSetup | null }),
  setState: () => {},
  subscribe: () => () => {},
}

function ServerSteps({
  app,
  shell,
  setup,
  inline = false,
  onAddListed,
  onDoneReveal,
}: {
  app: ReactApplication
  shell: ReactShell
  setup: ServerSetup
  inline?: boolean
  onAddListed?: () => void
  onDoneReveal?: (serverId: string) => void
}) {
  const { t } = useCoreMessages()
  const state = useStore(setup.store)
  const device = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (s) =>
    s.devices.find((candidate) => candidate.serverId === state.serverId)
  )
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle'),
    timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])
  // 复制失败要说出来：否则用户以为复制好了，粘到服务器上的是剪贴板里原来的东西
  const copy = async () => {
    clearTimeout(timer.current)
    try {
      await app.content.copy(state.command)
      setCopied('copied')
      timer.current = setTimeout(() => setCopied('idle'), 1500)
    } catch {
      setCopied('failed')
    }
  }
  const failed = state.phase === 'failed'
  // 失败时照旧画出走到的那一步之前的进度，原因与出路画在步骤下面
  const phase = state.reached
  // 服务器已经运行了命令 / 用户已经在浏览器里确认
  const ran = phase !== 'starting' && phase !== 'command'
  const verified = phase === 'online' || phase === 'connecting' || phase === 'done'
  const name = state.device?.name ?? ''
  const remoteShare = useManagedModelExtension()?.remoteShare
  const shares = setup.canShareKey() && !!remoteShare
  return (
    <>
      <ol className="flex flex-col">
        <Step index={1} state={ran ? 'done' : 'active'} title={t('sidebar.remoteDevices.server.run')}>
          {phase === 'starting' && !failed && (
            <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <IconLoader2 className="size-3.5 animate-spin" aria-hidden />
              {t('sidebar.remoteDevices.server.preparing')}
            </p>
          )}
          {phase === 'command' && !failed && (
            <>
              <div className="flex items-center gap-2 rounded-md bg-muted py-1.5 pr-1.5 pl-3">
                <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">{state.command}</code>
                <Button variant="ghost" size="md" className="shrink-0 gap-1.5" onClick={() => void copy()}>
                  {copied === 'copied' ? <IconCheck className="size-3.5" /> : <IconCopy className="size-3.5" />}
                  {t(copied === 'copied' ? 'common.copied' : 'common.copy')}
                </Button>
              </div>
              <span role="status" className="sr-only">{copied === 'copied' ? t('common.copied') : ''}</span>
              {copied === 'failed' && <p role="alert" className="text-xs text-destructive">{t('sidebar.remoteDevices.server.copyFailed')}</p>}
              <p className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.runHint')}</p>
              {state.expiresAt !== null && <ExpiresIn at={state.expiresAt} />}
            </>
          )}
          {ran && <p className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.ran', { device: name })}</p>}
          {shares && remoteShare && !verified && (
            <label className="flex items-center gap-3 rounded-md border border-border px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-foreground">{remoteShare.label()}</span>
                <span className="block text-xs text-muted-foreground">{remoteShare.hint()}</span>
              </span>
              <Switch checked={state.shareKey} onCheckedChange={(value) => setup.setShareKey(value)} aria-label={remoteShare.label()} />
            </label>
          )}
        </Step>
        <Step index={2} state={verified ? 'done' : ran ? 'active' : 'pending'} title={t('sidebar.remoteDevices.server.verifyTitle')}>
          {!ran && <p className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.verifyPending')}</p>}
          {phase === 'verify' && !failed && (
            <div className="flex flex-col gap-3 rounded-md border border-border p-3">
              <div className="flex items-center gap-3">
                <IconServer className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">{name}</div>
                  {state.device?.ip && <div className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.from', { ip: state.device.ip })}</div>}
                </div>
              </div>
              <p role="status" className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.verifyOpened')}</p>
              {state.expiresAt !== null && <ExpiresIn at={state.expiresAt} />}
              <div>
                <Button variant="outline" size="lg" onClick={() => setup.reopenVerification()}>
                  {t('sidebar.remoteDevices.server.reopen')}
                </Button>
              </div>
            </div>
          )}
          {verified && <p className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.verified', { device: name })}</p>}
        </Step>
        <Step index={3} state={phase === 'done' ? 'done' : verified ? 'active' : 'pending'} title={t('sidebar.remoteDevices.server.connectTitle')} last>
          {!verified && <p className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.connectPending')}</p>}
          {phase === 'online' && !failed && (
            <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <IconLoader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
              {t('sidebar.remoteDevices.server.waitingOnline', { device: name })}
            </p>
          )}
          {phase === 'connecting' && !failed && (
            <div role="status" className="flex min-h-14 items-center gap-4 rounded-md bg-muted px-4 py-3">
              {device?.status.kind === 'pairing' ? (
                <>
                  <span className="shrink-0 font-mono text-2xl font-semibold whitespace-nowrap tabular-nums tracking-widest text-foreground">
                    {formatPairingCode(device.status.code)}
                  </span>
                  <span className="text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.pairHint')}</span>
                </>
              ) : device ? (
                <span className="text-xs text-muted-foreground">
                  <DeviceProblem app={app} shell={shell} device={device} name={device.name || name} />
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <IconLoader2 className="size-3.5 animate-spin" aria-hidden />
                  {t('sidebar.remoteDevices.connecting')}
                </span>
              )}
            </div>
          )}
          {phase === 'done' && state.serverId && (
            <div role="status" className="flex items-center gap-3 rounded-md bg-success/10 px-3 py-2.5">
              <IconCheck className="size-5 shrink-0 text-success" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-foreground">
                  {t('sidebar.remoteDevices.server.doneTitle', { device: device?.name || name })}
                </div>
                <div className="text-xs text-muted-foreground">
                  {state.sharedKey === 'stored' && remoteShare
                    ? remoteShare.sharedNotice()
                    : state.sharedKey === 'rejected' && remoteShare
                      ? remoteShare.rejectedNotice()
                      : t('sidebar.remoteDevices.server.doneHint')}
                </div>
              </div>
              <Button
                variant="outline"
                size="lg"
                className="shrink-0"
                onClick={() => {
                  const serverId = state.serverId!
                  if (onDoneReveal) {
                    onDoneReveal(serverId)
                    return
                  }
                  shell.sidebar.dismissDialog()
                  shell.openHome()
                  if (!shell.layout.store.getState().open) shell.layout.setOpen(true)
                  shell.sidebar.revealDevice(serverId)
                }}
              >
                {t('sidebar.remoteDevices.server.reveal')}
              </Button>
            </div>
          )}
        </Step>
      </ol>
      {/* 宿主一时连不上账号服务：服务器那边的进展这里暂时看不到，说一声，不当成失败 */}
      {state.stalled && !failed && (
        <p role="status" className="flex items-center gap-1.5 text-xs text-warning" data-server-setup-stalled>
          <IconLoader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
          {t('sidebar.remoteDevices.server.stalled')}
        </p>
      )}
      {failed ? (
        <FailedNotice app={app} shell={shell} setup={setup} notice={state.notice ?? 'failed'} onAddListed={onAddListed} />
      ) : (
        // 弹窗模式在命令运行后关掉会丢下这一轮，才需要提示；页内保活模式切走不会丢进度，不显示该警告
        !inline && ran && phase !== 'done' && <p className="border-t border-border/60 pt-3 text-xs text-muted-foreground">{t('sidebar.remoteDevices.server.closeHint')}</p>
      )}
    </>
  )
}

/**
 * 这一轮没成：说原因，按原因给出路。服务器已经登录、只是没上线时（`offline`），它上线后会出现在「添加远程设备」的列表里，
 * 不用重跑命令；这台电脑没登录时先去登录；其余重新生成命令。
 */
function FailedNotice({
  app,
  shell,
  setup,
  notice,
  onAddListed,
}: {
  app: ReactApplication
  shell: ReactShell
  setup: ServerSetup
  notice: ServerSetupNotice
  onAddListed?: () => void
}) {
  const { t } = useCoreMessages()
  return (
    <div className="flex flex-col items-start gap-3 border-t border-border/60 pt-3">
      <p role="alert" className="text-sm text-foreground">{t(`sidebar.remoteDevices.server.notices.${notice}`)}</p>
      <div className="flex flex-wrap gap-2">
        {notice === 'offline' && (
          <Button variant="primary" size="lg" onClick={() => (onAddListed ? onAddListed() : shell.sidebar.openAddDevice())}>{t('sidebar.remoteDevices.server.addListed')}</Button>
        )}
        {notice === 'signedOut' && app.personalSettings && (
          <Button variant="primary" size="lg" onClick={() => void app.personalSettings?.startLogin()}>{t('sidebar.remoteDevices.signIn')}</Button>
        )}
        <Button size="lg" variant={notice === 'offline' || notice === 'signedOut' ? 'outline' : 'primary'} onClick={() => setup.restart()}>
          {t('sidebar.remoteDevices.server.regenerate')}
        </Button>
      </div>
    </div>
  )
}

/** 添加码还剩多久，每秒更新；最后一分钟用警示色。到点由流程按过期结束（stores/react/server-setup.ts）。 */
function ExpiresIn({ at }: { at: number }) {
  const { t } = useCoreMessages()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = Math.max(0, Math.ceil((at - now) / 1000))
  const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
  // 倒计时不做 live region：每秒播报会打断读屏
  return <p className={`text-xs tabular-nums ${left <= 60 ? 'font-medium text-warning' : 'text-muted-foreground'}`} data-join-expires>{t('sidebar.remoteDevices.server.expiresIn', { time })}</p>
}

/** 竖排的一段：左侧序号圈（完成后打勾）与连线，右侧标题与内容。 */
function Step({
  index,
  state,
  title,
  last,
  children
}: {
  index: number
  state: 'pending' | 'active' | 'done'
  title: string
  last?: boolean
  children: ReactNode
}) {
  return (
    <li className="flex gap-3">
      <div className="flex flex-col items-center" aria-hidden>
        <span
          className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
            state === 'done' ? 'bg-success text-primary-foreground' : state === 'active' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
          }`}
        >
          {state === 'done' ? <IconCheck className="size-3.5" stroke={2.4} /> : index}
        </span>
        {!last && <span className="my-1 w-px flex-1 bg-border" />}
      </div>
      <div className={`flex min-w-0 flex-1 flex-col gap-2 ${last ? '' : 'pb-5'}`}>
        <div className={`text-sm font-medium ${state === 'pending' ? 'text-muted-foreground' : 'text-foreground'}`}>{title}</div>
        {children}
      </div>
    </li>
  )
}
