/**
 * 对话里的令牌弹框：模型给一个自定义来源要令牌时，在发起的那个对话里弹出（`chatOverlay`），填好直接交给宿主存下，不经过对话。
 * 「取消」或 Esc 就是不填。点遮罩不关：用户多半要切出去拿令牌，回来误点一下不能把这次提问取消掉。
 */
import { useId, useState, useSyncExternalStore } from 'react'
import type { ChatOverlayProps, MessageScope } from '@ftai/plugin-sdk/features'
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Notice, openExternal, Spinner, useMessages } from '@ftai/plugin-sdk/app'
import { IconExternalLink } from '@tabler/icons-react'
import type { TokenRequest } from '../../types.ts'
import { RemoteFailure, type HostPort, type Runtime } from './runtime.ts'

export function createTokenDialog(runtime: Runtime, messages: MessageScope) {
  return function SuperagentTokenDialog({ sessionId, blocked }: ChatOverlayProps) {
    const { host, snapshot } = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const request = snapshot?.tokenRequests?.find(item => item.sessionId === sessionId)
    if (!host || !request || blocked) return null
    return <TokenForm key={request.id} request={request} host={host} messages={messages} />
  }
}

function TokenForm({ request, host, messages }: { request: TokenRequest; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(request.rejected ? t('token.rejected') : null)
  const id = useId()
  // 成功后不用自己关：宿主推来的状态里没有这个请求了，弹框随之卸下
  async function answer(value: string | null) {
    if (busy) return
    setBusy(true); setError(null)
    try {
      await host.answerToken(request.id, value)
    } catch (failure) {
      setError(t(failure instanceof RemoteFailure && failure.code === 'superagent/source-token' ? 'token.invalid' : 'token.failed'))
      setBusy(false)
    }
  }
  const url = request.url
  return <Dialog open>
    <DialogContent hideClose onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) void answer(null) }}>
      <DialogHeader>
        <DialogTitle className="leading-snug">{t('token.title', { name: request.name })}</DialogTitle>
        <DialogDescription>{t('token.description')}</DialogDescription>
      </DialogHeader>
      <form className="contents" onSubmit={event => { event.preventDefault(); if (token.trim()) void answer(token) }}>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={id} className="text-sm font-medium">{request.label}</label>
            {/* 地址由模型给：写明去哪个网站 */}
            {url && <Button type="button" variant="link" size="sm" className="-me-2.5" onClick={() => { void openExternal(url) }}>{t('token.open', { site: new URL(url).host })}<IconExternalLink /></Button>}
          </div>
          <Input id={id} type="password" autoComplete="off" autoFocus value={token} aria-describedby={`${id}-note`} onChange={event => setToken(event.target.value)} />
          <p id={`${id}-note`} className="text-xs text-muted-foreground">{t('token.note')}</p>
          {error && <Notice tone="danger" title={error} />}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => { void answer(null) }}>{t('actions.cancel')}</Button>
          <Button type="submit" disabled={busy || !token.trim()}>{busy && <Spinner size="sm" />}{t('settings.connect')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
