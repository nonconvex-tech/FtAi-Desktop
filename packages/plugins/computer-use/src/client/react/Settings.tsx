/**
 * 电脑操控的设置页：「在屏幕上显示操控光标」开关，「系统权限」与「始终允许的应用」两张卡片，最下面是核心给的 Chrome 扩展分组。
 *
 * 这一页是设置侧栏「集成」组里电脑操控那一格（核心侧栏表写死，不在「功能与插件」页列出），第一张卡是核心给的启用开关，
 * 这里的内容跟在后面。插件关着时这一页不在，由核心画开关卡与 Chrome 扩展分组。
 *
 * 几何与配色全部由 `SettingsPage` / `SettingsGroup` / `SettingsRow` 提供，不手写卡片外壳、
 * 列宽、行内 padding 与分隔线。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Notice,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Spinner,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { ChromeExtensionGroup } from '@ftai/plugin-sdk-internal/app'
import { IconKey, IconRefresh, IconTrash } from '@tabler/icons-react'
import type { AppPermission, PermissionKind } from '../host-remote.ts'
import type { ComputerUseRuntime, PermissionState } from './runtime.ts'
import type { CursorSettingRuntime } from './cursor-setting.ts'

/** 三项系统权限在页面上的固定顺序与文案键。 */
const PERMISSION_ROWS = [
  {
    kind: 'accessibility',
    name: 'permissions.accessibility.name',
    description: 'permissions.accessibility.description',
  },
  {
    kind: 'screenRecording',
    name: 'permissions.screenRecording.name',
    description: 'permissions.screenRecording.description',
  },
  {
    kind: 'inputMonitoring',
    name: 'permissions.inputMonitoring.name',
    description: 'permissions.inputMonitoring.description',
  },
] as const satisfies readonly {
  kind: PermissionKind
  name: string
  description: string
}[]

/** 错误码 → 文案键。宿主只给稳定错误码，翻译在界面这一侧；不认识的码按内部错误显示。 */
function errorKey(code: string, isWindows: boolean): string {
  if (code === 'permissionDenied') return 'errors.permissionDenied'
  return isWindows ? 'errors.loadApps' : 'errors.internal'
}

export interface ComputerUseSettingsOptions {
  /** Windows 端无 macOS TCC 系统权限开关，设置页以本机就绪说明替代系统权限卡，保留屏幕光标开关与始终允许的应用。平台由装配处给出，与运行时共用同一来源。 */
  isWindows: boolean
}

/**
 * 设置页组件。macOS 与 Windows 均展示「在屏幕上显示操控光标」与「始终允许的应用」；
 * macOS 展示「系统权限」三项开关，Windows 替换为开箱可用及管理员窗口限制说明。
 */
export function createSettings(
  runtime: ComputerUseRuntime,
  messages: MessageScope,
  cursor: CursorSettingRuntime,
  { isWindows }: ComputerUseSettingsOptions,
) {

  function ComputerUseSettings() {
    const { t } = useMessages(messages)
    const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const cursorState = useSyncExternalStore(cursor.subscribe, cursor.getSnapshot)
    // 正在申请/移除的标识：同一时刻只放行一个动作，避免连点发出多次请求。
    const [busy, setBusy] = useState<string | null>(null)
    // 待确认移除的应用；为空时不显示确认框。
    const [pending, setPending] = useState<AppPermission | null>(null)
    // 从系统设置切回来时 focus 与 visibilitychange 可能连着来，合并成一次查询。
    const refreshing = useRef(false)
    // 「系统权限」标题旁的手动刷新：读取期间图标转动。
    const [manualRefreshing, setManualRefreshing] = useState(false)

    // 进入页面时读一次：macOS 查系统权限、应用名单与屏幕光标开关；Windows 查应用名单与屏幕光标开关。
    useEffect(() => {
      void runtime.load()
      void cursor.load()
    }, [])

    // macOS 用户去系统设置授权后切回来要自动更新；Windows 无需系统授权，不挂载切窗刷新。
    useEffect(() => {
      if (isWindows) return
      const refresh = () => {
        if (document.visibilityState !== 'visible' || refreshing.current) return
        refreshing.current = true
        void runtime.refreshPermissions().finally(() => {
          refreshing.current = false
        })
      }
      document.addEventListener('visibilitychange', refresh)
      window.addEventListener('focus', refresh)
      return () => {
        document.removeEventListener('visibilitychange', refresh)
        window.removeEventListener('focus', refresh)
      }
    }, [])

    const statusText: Record<PermissionState, string> = {
      granted: t('permissions.status.granted'),
      denied: t('permissions.status.denied'),
      unknown: t('permissions.status.unknown'),
    }

    /** 手动重读三项系统权限（「始终允许的应用」名单不动）；读失败时错误照常写进快照、在页尾提示。 */
    async function refreshNow() {
      if (manualRefreshing) return
      setManualRefreshing(true)
      try {
        await runtime.refreshPermissions()
      } finally {
        setManualRefreshing(false)
      }
    }

    async function request(kind: PermissionKind) {
      if (busy !== null) return
      setBusy(kind)
      try {
        await runtime.requestPermission(kind)
      } finally {
        setBusy(null)
      }
    }

    async function remove(app: AppPermission) {
      if (busy !== null) return
      // 先关确认框再执行：动作本身的进度用行内按钮禁用表示，弹窗不该陪着等。
      setPending(null)
      setBusy(app.bundleId)
      try {
        await runtime.revokeApp(app.bundleId)
      } finally {
        setBusy(null)
      }
    }

    return <SettingsPage title={t('title')} description={t('description')}>
      {/* 画中画：只管真实屏幕上的光标，画中画画面里的光标不受它影响（macOS 与 Windows 均支持）。 */}
      <SettingsGroup>
        <SettingsRow
          title={t('cursor.title')}
          description={t('cursor.description')}
          action={<Switch
            aria-label={t('cursor.title')}
            checked={cursorState.showCursor}
            disabled={cursorState.saving}
            onCheckedChange={(show) => void cursor.setShowCursor(show)}
          />}
        />
      </SettingsGroup>
      {/* 按失败的是读还是写挑提示，不从错误码推断：写失败的码有好几种。 */}
      {cursorState.failedOn && <SettingsGroup variant="plain">
        <Notice tone="danger" title={t(cursorState.failedOn === 'save' ? 'cursor.saveFailed' : 'cursor.loadFailed')} />
      </SettingsGroup>}
      {isWindows ? (
        <SettingsGroup>
          <SettingsRow
            title={t('windowsNote.title')}
            description={t('windowsNote.description')}
            action={<span className="text-sm text-muted-foreground">{t('windowsNote.status')}</span>}
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup
          title={t('permissions.title')}
          description={t('permissions.description')}
          titleSuffix={<Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('permissions.refresh')}
                onClick={() => void refreshNow()}
              >
                <IconRefresh className={manualRefreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t('permissions.refresh')}</TooltipContent>
          </Tooltip>}
        >
          {PERMISSION_ROWS.map((row) => {
            const state = snapshot.permissions[row.kind],
              working = busy === row.kind
            return <SettingsRow
              key={row.kind}
              title={t(row.name)}
              description={t(row.description)}
              action={<div className="flex items-center gap-3">
                <span className="text-sm text-muted-foreground">{statusText[state]}</span>
                {/* 已授权时不放按钮；未知与未授权都给，未知的按钮是「重试」而不是「去授权」。 */}
                {state !== 'granted' && <Button
                  variant="outline"
                  size="md"
                  disabled={busy !== null}
                  onClick={() => void request(row.kind)}
                >
                  {working ? <Spinner />
                    : state === 'unknown' ? <IconRefresh />
                      : <IconKey />}
                  {state === 'unknown' ? t('permissions.retry') : t('permissions.request')}
                </Button>}
              </div>}
            />
          })}
        </SettingsGroup>
      )}
      <SettingsGroup title={t('apps.title')} description={t('apps.description')}>
        {snapshot.apps.length === 0
          ? <SettingsRow title={t('apps.empty')} />
          : snapshot.apps.map((app) => <SettingsRow
            key={app.bundleId}
            title={app.name || app.bundleId}
            description={app.bundleId}
            action={<Button
              variant="outline"
              size="md"
              disabled={busy !== null}
              onClick={() => setPending(app)}
            >
              {busy === app.bundleId ? <Spinner /> : <IconTrash />}
              {t('apps.remove')}
            </Button>}
          />)}
      </SettingsGroup>
      {snapshot.error && <SettingsGroup variant="plain">
        <Notice tone="danger" title={t(errorKey(snapshot.error, isWindows))} />
      </SettingsGroup>}
      {/* 网页任务交给 Chrome 扩展（浏览器工具），这里只是入口：状态、安装与「管理」详情都由核心画；没开放 Chrome 扩展时不画 */}
      <ChromeExtensionGroup />
      <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) setPending(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('apps.removeConfirmTitle', { name: pending?.name || pending?.bundleId || '' })}</DialogTitle>
            <DialogDescription>{t('apps.removeConfirmDescription')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPending(null)}>{t('apps.cancel')}</Button>
            <Button variant="destructive" disabled={busy !== null} onClick={() => { if (pending) void remove(pending) }}>
              {t('apps.confirmRemove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  }
  return ComputerUseSettings
}
