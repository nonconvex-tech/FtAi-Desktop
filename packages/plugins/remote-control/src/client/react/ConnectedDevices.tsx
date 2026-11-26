import { Button, Tooltip, TooltipContent, TooltipTrigger, useMessages } from '@ftai/plugin-sdk/app'
import { useAddableDevices, type ConnectedDevice, type ConnectedDevices } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconAlertTriangle, IconChevronRight, IconDeviceLaptop, IconLoader2, IconPlus, IconServer, IconTrash } from '@tabler/icons-react'
import { GLYPH, ROW, ROW_BUTTON, SECTION_LABEL } from './rows.ts'

/** 配对验证码三位一组显示，与侧栏、小程序上的一致。 */
const formatCode = (code: string) => code.replace(/^(\d{3})(\d{3})$/, '$1 $2')

/** 弹层里最多列几台「可以添加的设备」；更多的到「添加远程设备」对话框里找。 */
const ADDABLE_SHOWN = 3

/** Linux 一般是服务器，其余按电脑画。 */
function DeviceGlyph({ os }: { os: string }) {
  return <span className={GLYPH}>{os === 'linux' ? <IconServer className="size-4" /> : <IconDeviceLaptop className="size-4" />}</span>
}

/**
 * 设备中心的第二段「我连接的设备」：这台电脑当控制端加过的设备（清单与连接在应用里，经内部接口取）。
 * - 加过设备时：逐台列出，点一行回到聊天、侧栏切到「按设备」并滚到那一组；没连上时写原因，停下的给重试；末尾是「添加设备…」。
 * - 一台都没加时（{@link EmptyDevices}）：列出同账号可以直接加的设备，再给「添加新的 Linux 服务器」的引导入口。
 */
export function ConnectedDevicesSection({ devices, scope, close }: { devices: ConnectedDevices; scope: MessageScope; close: () => void }) {
  const { t, n } = useMessages(scope)
  if (devices.loadFailed) return <UnreadableDevices devices={devices} scope={scope} />
  if (!devices.devices.length) return <EmptyDevices devices={devices} scope={scope} close={close} />
  const statusText = (device: ConnectedDevice) => {
    const status = device.status
    if (status.kind === 'ready') return t('connected.online')
    if (status.kind === 'connecting') return t('connected.connecting')
    if (status.kind === 'pairing') return t('connected.pairing', { code: formatCode(status.code) })
    return status.retrying ? t('connected.retrying', { reason: status.reason }) : status.reason
  }
  return (
    <section className="mt-2 border-t border-border/60 pt-2" aria-label={t('connected.title')} data-connected-devices>
      <div className={SECTION_LABEL}>{t('connected.title')}</div>
      <ul className="max-h-56 overflow-y-auto">
        {devices.devices.map((device) => {
          const failed = device.status.kind === 'failed' && !device.status.retrying
          const pending = t('connected.pending', { count: n(device.pending) }, device.pending)
          const status = statusText(device)
          // 整行按钮的名称带上状态与待处理数：只写「在侧栏查看」会盖住行内的文字，读屏听不到设备怎么了
          const label = [t('connected.reveal', { device: device.name }), status, device.pending > 0 ? pending : null].filter(Boolean).join(t('connected.separator'))
          return (
            <li key={device.id} className="group/device flex items-center gap-1" data-connected-device={device.id}>
              <button
                type="button"
                className={`${ROW_BUTTON} min-w-0 flex-1`}
                aria-label={label}
                onClick={() => {
                  close()
                  devices.reveal(device.id)
                }}
              >
                <DeviceGlyph os={device.os} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-foreground" title={device.name}>{device.name}</span>
                  {/* 状态是图标加文字，颜色只是辅助：停下的失败用警示色与图标，和正常状态分得开 */}
                  <span className={`flex items-center gap-1 text-2xs ${failed ? 'text-warning' : 'text-muted-foreground'}`}>
                    {device.status.kind === 'connecting' && <IconLoader2 className="size-3 shrink-0 animate-spin" aria-hidden />}
                    {device.status.kind === 'ready' && <span className="size-1.5 shrink-0 rounded-full bg-status-online" aria-hidden />}
                    {device.status.kind === 'failed' && <IconAlertTriangle className="size-3 shrink-0" aria-hidden />}
                    <span className={`min-w-0 truncate ${device.status.kind === 'pairing' ? 'tabular-nums' : ''}`} title={status}>{status}</span>
                  </span>
                </span>
                {device.pending > 0 && (
                  <span
                    className="inline-flex h-4.5 shrink-0 items-center rounded-full bg-warning/12 px-1.5 text-2xs font-medium tabular-nums text-warning"
                    aria-label={pending}
                    title={pending}
                  >
                    {n(device.pending)}
                  </span>
                )}
                <IconChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              </button>
              {failed && (
                <Button variant="outline" size="3xs" className="shrink-0" onClick={() => devices.retry(device.id)}>
                  {t('retry')}
                </Button>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-2xs"
                    className="shrink-0 text-muted-foreground/60 hover:bg-destructive/10 hover:text-destructive focus-visible:text-destructive group-hover/device:text-muted-foreground"
                    aria-label={t('connected.remove', { device: device.name })}
                    onClick={() => {
                      close()
                      devices.remove(device.id)
                    }}
                  >
                    <IconTrash className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right" className="max-w-56">{t('connected.removeHint')}</TooltipContent>
              </Tooltip>
            </li>
          )
        })}
      </ul>
      <button
        type="button"
        className={`${ROW_BUTTON} text-muted-foreground hover:text-foreground`}
        onClick={() => {
          close()
          devices.add()
        }}
      >
        <span className="flex w-8 shrink-0 justify-center"><IconPlus className="size-4" aria-hidden /></span>
        <span className="text-xs">{t('connected.addMore')}</span>
      </button>
    </section>
  )
}

/** 读不出加过的设备：说一声并给重试，不显示成「还没加过」，免得用户以为设备都没了、重新去加。 */
function UnreadableDevices({ devices, scope }: { devices: ConnectedDevices; scope: MessageScope }) {
  const { t } = useMessages(scope)
  return (
    <section className="mt-2 border-t border-border/60 pt-2" aria-label={t('connected.title')} data-connected-devices>
      <div className={SECTION_LABEL}>{t('connected.title')}</div>
      <p role="status" className="flex items-center gap-2 px-2 pb-1 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1">{t('connected.loadFailed')}</span>
        <Button variant="link" size="3xs" className="shrink-0 px-1" onClick={() => devices.reload()}>
          {t('retry')}
        </Button>
      </p>
    </section>
  )
}

/**
 * 还没加过设备：同账号下在线、还没加的设备直接列出来，一点就加（要配对时应用弹出验证码）；一台都没有时说明设备怎么出现在这里。
 * 读取中、读不出来、确实没有分开说：读不出来时给重试，不冒充「没有」。超过 {@link ADDABLE_SHOWN} 台时其余的到
 * 「添加远程设备」对话框里看。末尾都是「添加新的 Linux 服务器」的引导入口。
 */
function EmptyDevices({ devices, scope, close }: { devices: ConnectedDevices; scope: MessageScope; close: () => void }) {
  const { t, n } = useMessages(scope)
  const addable = useAddableDevices()
  const shown = addable.devices?.slice(0, ADDABLE_SHOWN) ?? []
  const more = (addable.devices?.length ?? 0) - shown.length
  return (
    <section className="mt-2 border-t border-border/60 pt-2" aria-label={t(shown.length ? 'connected.addable' : 'connected.title')} data-connected-devices>
      <div className={SECTION_LABEL}>{t(shown.length ? 'connected.addable' : 'connected.title')}</div>
      {addable.failed ? (
        <p role="alert" className="flex items-center gap-2 px-2 pb-1 text-xs text-muted-foreground" data-addable-failed>
          <span className="min-w-0 flex-1">{t('connected.addableFailed')}</span>
          <Button variant="link" size="3xs" className="shrink-0 px-1" onClick={() => addable.reload()}>{t('retry')}</Button>
        </p>
      ) : addable.devices === null ? (
        <p role="status" className="flex items-center gap-1.5 px-2 pb-1 text-xs text-muted-foreground" data-addable-loading>
          <IconLoader2 className="size-3 shrink-0 animate-spin" aria-hidden />
          {t('connected.addableLoading')}
        </p>
      ) : shown.length > 0 ? (
        <ul>
          {shown.map((device) => {
            const pending = addable.adding === device.id
            return (
              <li key={device.id} className={ROW} data-addable-device={device.id}>
                <DeviceGlyph os={device.os} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-foreground" title={device.name}>{device.name}</span>
                  <span className="flex items-center gap-1 text-2xs text-muted-foreground">
                    <span className="size-1.5 shrink-0 rounded-full bg-status-online" aria-hidden />
                    {t('connected.online')}
                  </span>
                </span>
                <Button
                  variant="secondary"
                  size="3xs"
                  className="shrink-0 gap-1 px-2.5"
                  disabled={addable.adding !== null}
                  aria-busy={pending || undefined}
                  aria-label={t('connected.addOneLabel', { device: device.name })}
                  onClick={() => addable.add(device.id)}
                >
                  {pending && <IconLoader2 className="size-3 animate-spin" aria-hidden />}
                  {t(pending ? 'connected.adding' : 'connected.addOne')}
                </Button>
              </li>
            )
          })}
          {more > 0 && (
            <li>
              <button
                type="button"
                className={`${ROW_BUTTON} text-muted-foreground hover:text-foreground`}
                onClick={() => {
                  close()
                  devices.add()
                }}
              >
                <span className="flex w-8 shrink-0 justify-center"><IconChevronRight className="size-4" aria-hidden /></span>
                <span className="text-xs">{t('connected.addableMore', { count: n(more) }, more)}</span>
              </button>
            </li>
          )}
        </ul>
      ) : (
        <p className="px-2 pb-1 text-xs text-muted-foreground">{t('connected.empty')}</p>
      )}
      <button
        type="button"
        className={`${ROW_BUTTON} text-muted-foreground hover:text-foreground`}
        onClick={() => {
          close()
          devices.addServer()
        }}
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-dashed border-border">
          <IconServer className="size-4" aria-hidden />
        </span>
        <span className="text-xs">{t('connected.addServer')}</span>
      </button>
    </section>
  )
}
