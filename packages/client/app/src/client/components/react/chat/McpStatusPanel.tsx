import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import { IconPuzzle, IconRefresh, IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { capabilityError } from '@/stores/react/capabilities'
import type { McpServerEntry } from '@/services/mcp.service'
import { authLabelKey, stateLabelKey } from '../../app/mcp/mcp-presentation'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

// 只有要引起注意的状态才上色，正常的就绪、停用与认证方式都用次级色，免得一列颜色抢眼。
const STATE_CLASSES = {
  disabled: 'text-muted-foreground',
  starting: 'text-warning',
  ready: 'text-muted-foreground',
  failed: 'text-destructive',
} as const
const unsubscribed = () => () => {}

/** 输入框上方的 `/mcp` 状态面板；按下不夺走编辑器焦点。 */
export function McpStatusPanel({ onClose }: { onClose(): void }) {
  const application = useApplication(),
    { composer, foundation } = application,
    shell = useOptionalShell(),
    { t } = useCoreMessages()
  const servers = useStore(composer.store, (state) => state.servers),
    loading = useStore(composer.store, (state) => state.loading),
    error = useStore(composer.store, (state) => state.catalogErrors.servers)
  // 认证失败原因只在能力中心的 OAuth 记录里；没有能力中心时按无失败处理。
  const capabilities = application.capabilities
  const oauth = useSyncExternalStore(
    capabilities ? capabilities.store.subscribe : unsubscribed,
    () => capabilities?.store.getState().oauth,
  )
  const [reloading, setReloading] = useState(false)
  const reloadActive = useRef(false),
    alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // 插件登记的服务器由插件自己展示；被同名盖住、不会启动的不列。
  const rows = servers.filter(
    (server) => server.shadowed !== true && server.provider === undefined,
  )
  const authError = (row: McpServerEntry) => oauth?.[row.name]?.error
  const authLabel = (row: McpServerEntry) =>
    row.authStatus === 'notLoggedIn' && authError(row)
      ? t('settings.mcp.authFailed')
      : t(authLabelKey(row.authStatus))
  const authClass = (row: McpServerEntry) =>
    authError(row)
      ? 'text-destructive'
      : row.authStatus === 'notLoggedIn'
        ? 'text-warning'
        : 'text-muted-foreground'
  const busy = reloading || loading
  function reload() {
    if (reloadActive.current) return
    reloadActive.current = true
    setReloading(true)
    void composer
      .reloadMcp()
      .catch(() => {
        if (alive.current)
          foundation.notices.showNotice('error', t('shell.noticeActionFailed'))
      })
      .finally(() => {
        reloadActive.current = false
        if (alive.current) setReloading(false)
      })
  }
  const centerAvailable = !!shell && !!capabilities
  const headerButton = 'size-7 rounded-full text-muted-foreground'
  return (
    <div
      className="react-mcp-status-panel glass-panel"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="react-mcp-status-header">
        <span className="text-sm font-medium text-foreground">MCP</span>
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className={headerButton}
                aria-label={t('settings.reloadMcp')}
                disabled={busy}
                onClick={reload}
              >
                <IconRefresh className={'size-4' + (busy ? ' animate-spin' : '')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t('settings.mcp.reload')}</TooltipContent>
          </Tooltip>
          {centerAvailable && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={headerButton}
                  aria-label={t('capabilityCenter.mcp.manage')}
                  onClick={() => {
                    shell.openCapabilities({ tab: 'mcp' })
                    onClose()
                  }}
                >
                  <IconPuzzle className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('capabilityCenter.mcp.manage')}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className={headerButton}
                aria-label={t('settings.mcp.closeStatus')}
                onClick={onClose}
              >
                <IconX className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t('common.close')}</TooltipContent>
          </Tooltip>
        </div>
      </div>
      {error !== undefined ? (
        <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {capabilityError(error, t)}
        </div>
      ) : (
        // 只有列表滚动：标题栏固定在上面，滚动条落在卡片内边距里、不贴着圆角边缘。
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain">
          {loading && !rows.length ? (
            <div className="px-2 py-4 text-sm text-muted-foreground">
              {t('settings.mcp.loadingEllipsis')}
            </div>
          ) : !rows.length ? (
            <div className="px-2 py-4 text-sm text-muted-foreground">
              {t('settings.mcp.noneConfigured')}
            </div>
          ) : (
            rows.map((row) => (
              <div key={`${row.pack ?? ''}/${row.name}`} className="react-mcp-status-row">
                <div className="flex min-w-0 items-center gap-2 text-sm">
                  <span className="max-w-[60%] flex-none truncate text-foreground">{row.name}</span>
                  <span className={'min-w-0 flex-1 truncate ' + STATE_CLASSES[row.state]}>
                    {t(stateLabelKey(row))}
                  </span>
                </div>
                {authError(row) ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div className={'w-fit max-w-full truncate text-xs ' + authClass(row)}>
                        {authLabel(row)}
                      </div>
                    </TooltipTrigger>
                    <TooltipContent side="top">{authError(row)}</TooltipContent>
                  </Tooltip>
                ) : (
                  <div className={'truncate text-xs ' + authClass(row)}>{authLabel(row)}</div>
                )}
                {row.error && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <p className="mt-0.5 line-clamp-2 break-words text-xs text-destructive">
                        {row.error}
                      </p>
                    </TooltipTrigger>
                    <TooltipContent side="top" className="whitespace-pre-wrap text-xs">
                      {row.error}
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  )
}
