/**
 * 对话「来源」卡片里的「电脑操控」区块：本对话已允许的应用，每行可以撤销（apps/computer-use/README.md）。
 *
 * 列表来自宿主的 `watchSessionGrants` 流：先推当前列表；之后本对话的授权、撤销或「始终允许」名单变化时宿主重算，
 * 列表变了才推。推来的列表已按授权时间排好、滤掉了「始终允许」名单里的应用，这里照推来的画。
 * 撤销只发请求，不在本地删行：宿主写下撤销记录后推来的新列表里没有这一行，行就消失了；写不进去时宿主不推，行保留。
 * 远程设备上的会话由应用整张收起摘要卡，这里不用判断。
 *
 * 撤销失败的提示由插件常驻的全局浮层弹：切会话时应用按会话重挂「来源」卡片，发起撤销的区块已经卸掉，
 * 而应用给插件的提示接口只在调用它的组件还挂着时才弹，区块自己弹会被丢掉。
 *
 * 撤销的那一行消失后，焦点交给相邻的行，免得键盘焦点掉到页面上：先给原来排在它后面的行的撤销按钮，
 * 没有就给排在它前面的，整个区块都没了就回到这个对话的输入框。鼠标点的撤销也按同一套规则。
 */
import { useEffect, useRef, useState } from 'react'
import { ChatSummaryRow, ChatSummarySection, useMessages, useShellNotice } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { ClientRemote } from '@ftai/plugin-sdk/remote'
import { IconAppWindow, IconX } from '@tabler/icons-react'
import type { ComputerUseHostRemote, SessionGrant } from '../host-remote.ts'
import type { TrackingValue } from '@ftai/plugin-sdk-internal/app'

const NO_GRANTS: readonly SessionGrant[] = []

/** 一次撤销在等宿主推来的新列表：那一行消失时交出焦点；失败时把焦点还给这一行。 */
interface FocusHandoff {
  sessionId: string
  bundleId: string
  failed: boolean
}

/**
 * 「来源」卡片里的区块，与替它弹撤销失败提示的常驻浮层。两者共用这里建的状态，在插件的每次 `apply` 里各建一份，
 * 不跨代共享。
 */
export function createSessionGrants(
  port: ComputerUseHostRemote,
  streams: Pick<ClientRemote, '$stream'>,
  messages: MessageScope,
  warn: (message: string, error: unknown) => void,
  /** 埋点：撤销本对话里允许的一个应用（宿主确认之后）。 */
  track: (name: string, properties?: Record<string, TrackingValue>) => void = () => {},
) {
  // 常驻浮层挂着时在这里登记弹提示的函数。插件停用时浮层随注册撤销卸载，登记随之撤掉。
  const failureNotices = new Set<() => void>()

  /** 撤销失败：交给常驻浮层弹提示。浮层没挂着（应用还没画出主界面）时没有提示，日志由调用方记。 */
  function noticeRevokeFailed() {
    for (const show of failureNotices) show()
  }

  /** 全局浮层，本身不画任何东西：只替可能已经卸掉的区块弹撤销失败的提示。 */
  function RevokeFailureNotices() {
    const { showNotice } = useShellNotice()
    useEffect(() => {
      // 弹的时候才取文案，用当时的界面语言。
      const show = () => showNotice('error', messages.t('sessionGrants.revokeFailed'))
      failureNotices.add(show)
      return () => {
        failureNotices.delete(show)
      }
    }, [showNotice])
    return null
  }

  /** 订阅这个会话已允许的应用。连接断开后由 `$stream` 重开，重开时宿主先推一份完整列表。 */
  function useSessionGrants(sessionId: string): readonly SessionGrant[] {
    const [state, setState] = useState<{ sessionId: string; grants: readonly SessionGrant[] }>({ sessionId, grants: NO_GRANTS })
    useEffect(() => {
      const stream = streams.$stream<SessionGrant[]>({
        name: 'computer-use session grants',
        open: signal => port.watchSessionGrants({ sessionId }, signal),
        ended: () => new Error('computer-use session grants stream ended'),
      })
      let active = true
      void (async () => {
        for await (const item of stream) {
          if (!active) return
          setState({ sessionId, grants: item.value })
          item.accept()
        }
      })().catch((error: unknown) => {
        if (active) warn('computer-use: following session grants failed', error)
      })
      return () => {
        active = false
        void stream.dispose().catch((error: unknown) => warn('computer-use: closing the session grants stream failed', error))
      }
    }, [sessionId])
    // 换了会话、新会话的第一份还没到时，不显示上一个会话的列表。
    return state.sessionId === sessionId ? state.grants : NO_GRANTS
  }

  function SessionGrantsSection({ sessionId }: { sessionId: string }) {
    const { t, n } = useMessages(messages), grants = useSessionGrants(sessionId)
    // 正在撤销的行（会话 + 包名）：只禁用这一行，别的行照常能撤销。带上会话，切会话后不会把同名应用的行当成进行中。
    const [revoking, setRevoking] = useState<ReadonlySet<string>>(() => new Set())
    // 各行的容器，每行一个、标着包名：交接焦点时按包名找行。
    const rows = useRef<HTMLDivElement>(null)
    // 上一次画出来的列表：那一行消失后，按它找出原来排在前后的行。
    const shown = useRef<readonly SessionGrant[]>(NO_GRANTS)
    const handoff = useRef<FocusHandoff | null>(null)

    const revokeLabel = (grant: SessionGrant) => t('sessionGrants.revoke', { name: grant.name })

    /**
     * 这个应用那一行的撤销按钮：先按包名找到行，再在行里按撤销按钮的读屏名找（SDK 约定 `action.label` 就是它的
     * `aria-label`）。行可点时行主体也是按钮，所以不按「行里第几个按钮」取。
     */
    function revokeButton(grant: SessionGrant): HTMLButtonElement | undefined {
      const row = [...(rows.current?.children ?? [])]
        .find((child): child is HTMLElement => child instanceof HTMLElement && child.dataset.bundleId === grant.bundleId)
      const label = revokeLabel(grant)
      return [...(row?.querySelectorAll('button') ?? [])].find(button => button.getAttribute('aria-label') === label)
    }

    useEffect(() => {
      const before = shown.current
      shown.current = grants
      const pending = handoff.current
      if (!pending) return
      if (pending.sessionId !== sessionId) {
        handoff.current = null
        return
      }
      // 新列表里的这个应用；名字以新列表为准，撤销按钮的读屏名跟着它。
      const current = (bundleId: string) => grants.find(grant => grant.bundleId === bundleId)
      if (pending.failed) {
        // 失败：等这一行的按钮恢复可点再还焦点。按钮禁用时浏览器可能把焦点挪回页面，挪走了才还；焦点还留在按钮上时不用动。
        if (revoking.has(rowKey(sessionId, pending.bundleId))) return
        handoff.current = null
        const grant = current(pending.bundleId)
        if (grant && focusLost()) revokeButton(grant)?.focus()
        return
      }
      if (current(pending.bundleId)) return
      handoff.current = null
      // 这期间用户已经把焦点放到别处（比如在输入框里打字）时不抢。
      if (!focusLost()) return
      // 按撤销前的列表排出候选：先是原来排在它后面的，由近到远；再是排在它前面的，由近到远。取第一个还在的。
      const at = before.findIndex(grant => grant.bundleId === pending.bundleId)
      const candidates = [...before.slice(at + 1), ...before.slice(0, Math.max(at, 0)).reverse()]
      const neighbour = candidates.map(grant => current(grant.bundleId)).find(grant => grant !== undefined)
      if (neighbour) revokeButton(neighbour)?.focus()
      else composerOf(sessionId)?.focus()
    }, [grants, revoking, sessionId])

    if (!grants.length) return null

    async function revoke(bundleId: string) {
      const key = rowKey(sessionId, bundleId)
      handoff.current = { sessionId, bundleId, failed: false }
      setRevoking(current => new Set(current).add(key))
      try {
        const result = await port.revokeSessionGrant({ sessionId, bundleId })
        if (result.ok) track('session_grant.revoke')
        else {
          // 会话写不进去（session_not_writable）与别的写入失败（revoke_failed）提示相同：授权仍在，稍后再试即可。
          // 结果回来时区块可能已随切会话卸掉，提示交给常驻浮层弹。
          warn(`computer-use: revoking ${bundleId} in ${sessionId} failed`, result.error)
          noticeRevokeFailed()
          if (handoff.current?.bundleId === bundleId) handoff.current = { sessionId, bundleId, failed: true }
        }
      } finally {
        setRevoking(current => {
          const next = new Set(current)
          next.delete(key)
          return next
        })
      }
    }

    return <ChatSummarySection title={t('sessionGrants.title')} count={n(grants.length)}>
      <div ref={rows}>{grants.map(grant => <div key={grant.bundleId} data-bundle-id={grant.bundleId}>
        <ChatSummaryRow
          // 没有真实的应用图标（要给小程序加协议方法），每行用同一个应用图标，靠名字区分。
          icon={IconAppWindow}
          label={grant.name}
          title={grant.bundleId}
          action={{
            icon: IconX,
            label: revokeLabel(grant),
            busy: revoking.has(rowKey(sessionId, grant.bundleId)),
            onClick: () => { void revoke(grant.bundleId) },
          }}
        />
      </div>)}</div>
    </ChatSummarySection>
  }

  return { Section: SessionGrantsSection, FailureNotices: RevokeFailureNotices }
}

function rowKey(sessionId: string, bundleId: string): string {
  return `${sessionId}\n${bundleId}`
}

/** 焦点已经不在任何控件上：撤销的按钮被移除了，或者按钮禁用时浏览器把焦点挪回了页面（挪不挪看浏览器）。 */
function focusLost(): boolean {
  const active = document.activeElement
  return !active || active === document.body || !active.isConnected
}

/**
 * 这个对话的输入框。插件拿不到应用的组件，SDK 也没有聚焦输入框的接口，这里依赖应用页面上的标记：聊天窗格的
 * `data-chat-pane` 与 `data-chat-session`（会话 id），输入框的 `data-composer-editor`。这几个标记不属于插件契约，
 * 应用改了它们，这里就找不到输入框，焦点留在页面上，不报错；渲染真实工作区的用例（tests/computer-use-session-grants.test.ts）
 * 会因此变红。逐个比对会话 id，不拼选择器，免得 id 里的字符要转义。
 */
function composerOf(sessionId: string): HTMLElement | null {
  for (const pane of document.querySelectorAll<HTMLElement>('[data-chat-pane][data-chat-session]')) {
    if (pane.dataset.chatSession === sessionId) return pane.querySelector<HTMLElement>('[data-composer-editor]')
  }
  return null
}
