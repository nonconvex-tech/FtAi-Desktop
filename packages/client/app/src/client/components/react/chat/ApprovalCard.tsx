import { useEffect, useRef, useState } from 'react'
import { IconChevronDown, IconShieldQuestion } from '@tabler/icons-react'
import type { ApprovalChoice } from '@/types'
import type {
  ApprovalGrant,
  ChatApprovalRequest,
} from '@/services/chat.service'
import {
  approvalOptions,
  browserPermissionOptions,
  computerUseOptions,
  remoteApprovalOptions,
} from '@/lib/chat-approval-options'
import { useApplication } from '@/composables/react/useApplication'
import { useInteractionStatus } from '@/composables/react/useInteractionStatus'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button, IconButton } from '@ftai/design-system'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/DropdownMenu'
import { AgentInteractionCard } from './AgentInteractionCard'

/** 「批准，以后让插件代答」的选项 id：不是宿主的审批选项，卡片自己处理。 */
const PLUGIN_ANSWER = 'plugin-answer'

export function ApprovalCard({
  request,
  globalKeyboardNavigation = true,
}: {
  request: ChatApprovalRequest & { type: 'approval' }
  globalKeyboardNavigation?: boolean
}) {
  const { interactions, pluginTrust } = useApplication(),
    { t } = useCoreMessages()
  const [menu, setMenu] = useState(false),
    [expanded, setExpanded] = useState(false)
  const card = useRef<HTMLElement>(null)
  const status = useInteractionStatus(request)
  const permission = request.browserPermission
  // 电脑操控的工具名都以 `computer_` 开头（核心不引用插件代码，标题与选项靠这个名字认）。
  const computerUse = !permission && request.toolName.startsWith('computer_')
  // 远程会话：被控端的审批协议只认「允许这一次」与「拒绝」，授权范围（本对话、始终、命令前缀）记在本机兑现不了，不给
  const choices = status.location !== null
    ? remoteApprovalOptions(t)
    : permission
    ? browserPermissionOptions(t, permission.kind)
    : computerUse
      ? computerUseOptions(t)
      : approvalOptions(t, request.commandPrefix, request.mcpTool?.remember)
  const primary =
    choices.find((choice) => choice.id === 'once') ??
    choices.find(
      (choice) => choice.decision === 'accept' && choice.recommended,
    ) ??
    choices.find((choice) => choice.decision === 'accept')
  // 想代答、但没有授权的插件：多一个「批准，以后让它代答」，批准这一次并授权（docs/plugins/capabilities.md）
  const suggested = request.suggestedBy
  const pluginAnswer: ApprovalChoice | undefined =
    suggested && pluginTrust && primary && status.location === null
      ? {
          id: PLUGIN_ANSWER,
          decision: 'accept',
          label: t('chat.approval.letPluginAnswer', { plugin: suggested }),
        }
      : undefined
  const alternatives = [
    ...choices.filter(
      (choice) => choice.decision === 'accept' && choice !== primary,
    ),
    ...(pluginAnswer ? [pluginAnswer] : []),
  ]
  const decline = choices.find((choice) => choice.decision === 'decline')
  const title = permission
    ? t(
        permission.kind === 'access'
          ? 'chat.browserPermission.siteTitle'
          : 'chat.browserPermission.uploadTitle',
        { origin: permission.origin },
      )
    : computerUse
      ? t('chat.computerUse.title')
      : request.kind === 'commandExecution'
        ? t('chat.approval.executeCommand')
        : request.kind === 'fileChange'
          ? t('chat.approval.writeFiles')
          : request.mcpTool
            ? t('chat.approval.useMcpTool', {
                name: request.mcpTool.title,
                server: request.mcpTool.server,
              })
            : t('chat.approval.useTool', { name: request.toolName })
  function decide(choice: ApprovalChoice) {
    if (choice.id === PLUGIN_ANSWER && suggested && pluginTrust && primary) {
      void pluginTrust.grant(suggested, 'approval.answer')
      choice = primary
    }
    const grant: ApprovalGrant = {
      ...(choice.commandPrefixGrant
        ? { commandPrefix: choice.commandPrefixGrant }
        : {}),
      ...(choice.mcpApprovalGrant
        ? { mcpApproval: choice.mcpApprovalGrant }
        : {}),
      ...(choice.browserGrant ? { browserGrant: choice.browserGrant } : {}),
      ...(choice.computerUseGrant
        ? { computerUseGrant: choice.computerUseGrant }
        : {}),
    }
    void interactions.approve(
      request,
      choice.decision,
      Object.keys(grant).length ? grant : undefined,
    )
  }
  useEffect(() => {
    setExpanded(false)
    setMenu(false)
  }, [request])
  useEffect(() => {
    if (!globalKeyboardNavigation || menu || !primary || status.blocked) return
    const keydown = (event: KeyboardEvent) => {
      // 设置页只隐藏工作区以保活资源；隐藏/inert 卡片不能继续监听全局批准键。
      if (
        !card.current?.getClientRects().length ||
        card.current.closest('[hidden],[inert]') ||
        document.querySelector('[role="dialog"][aria-modal="true"],[role="menu"][data-state="open"]')
      )
        return
      // 主聊天与侧聊会并列出现；Enter 必须留给已聚焦的控件，也不能把 IME 上屏当成批准。
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.key !== 'Enter'
      )
        return
      if (
        event.target instanceof Element &&
        event.target.closest(
          'button,a,input,textarea,select,[contenteditable="true"],[role="button"],[role="menuitem"],[role="textbox"]',
        )
      )
        return
      event.preventDefault()
      event.stopImmediatePropagation()
      decide(primary)
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  })
  return (
    <AgentInteractionCard
      cardRef={card}
      status={status}
      title={title}
      icon={
        <IconShieldQuestion
          className="agent-interaction-header-icon"
          aria-hidden
        />
      }
      footer={
        <>
          {decline && (
            <Button
              size="xs"
              variant="outline"
              className="agent-interaction-button"
              onClick={() => decide(decline)}
            >
              {decline.label}
            </Button>
          )}
          {primary &&
            (alternatives.length ? (
              <DropdownMenu open={menu} onOpenChange={setMenu}>
                <div className="agent-interaction-split-button">
                  <Button
                    size="xs"
                    variant="primary"
                    className="agent-interaction-button agent-interaction-primary-button agent-interaction-split-button-main"
                    onClick={() => decide(primary)}
                  >
                    {primary.label}
                  </Button>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      variant="primary"
                      size="xs"
                      className="agent-interaction-primary-button agent-interaction-split-button-trigger"
                      label={t('chat.approval.moreAllowOptions')}
                      icon={<IconChevronDown className="size-3.5" aria-hidden />}
                    />
                  </DropdownMenuTrigger>
                </div>
                <DropdownMenuContent
                  align="end"
                  side="top"
                  className="w-80 max-w-[calc(100vw-1.5rem)]"
                >
                  {[primary, ...alternatives].map((choice) => (
                    <DropdownMenuItem
                      key={choice.id}
                      onSelect={() => decide(choice)}
                    >
                      <span className="min-w-0 flex-1 whitespace-normal break-words">
                        {choice.label}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <Button
                size="xs"
                variant="primary"
                className="agent-interaction-button agent-interaction-primary-button"
                onClick={() => decide(primary)}
              >
                {primary.label}
              </Button>
            ))}
        </>
      }
    >
      {permission && (
        <>
          <p className="agent-interaction-meta">
            {t('chat.browserPermission.source', {
              browser: t(
                `chat.browserPermission.browsers.${permission.browser}`,
              ),
            })}
          </p>
          <p
            className={
              'agent-interaction-meta text-selectable ' +
              (!expanded ? 'agent-interaction-meta-clamp' : '')
            }
          >
            {t('chat.browserPermission.page', { url: permission.url })}
          </p>
          {permission.url.length > 60 && (
            <Button
              variant="link"
              size="md"
              className="h-auto self-start px-0"
              aria-expanded={expanded}
              aria-label={t(
                expanded
                  ? 'chat.browserPermission.collapseUrlLabel'
                  : 'chat.browserPermission.expandUrlLabel',
              )}
              onClick={() => setExpanded(!expanded)}
            >
              {t(
                expanded
                  ? 'chat.browserPermission.collapseUrl'
                  : 'chat.browserPermission.expandUrl',
              )}
            </Button>
          )}
          {permission.kind === 'access' ? (
            <p className="agent-interaction-meta">
              {t('chat.browserPermission.siteDescription')}
            </p>
          ) : (
            !!permission.paths?.length && (
              <>
                <p className="agent-interaction-meta">
                  {t('chat.browserPermission.files')}
                </p>
                <div className="agent-interaction-panel">
                  <pre className="agent-interaction-code text-selectable">
                    {permission.paths.join('\n')}
                  </pre>
                </div>
              </>
            )
          )}
        </>
      )}
      {suggested && (
        <p className="agent-interaction-meta">
          {t('chat.approval.pluginSuggests', { plugin: suggested })}
        </p>
      )}
      {request.reason && (
        <p className="agent-interaction-meta whitespace-pre-line text-selectable">
          {/* 电脑操控的 reason 本身就是完整句子（允许 FtAi 操控某应用？），
              不再套「原因：」前缀——那是给其他审批卡的。 */}
          {computerUse
            ? request.reason
            : t('chat.approval.reason', { reason: request.reason })}
        </p>
      )}
      {/* 电脑操控的 command 是工具参数原文（bundle_id 等），标题里已写了应用名，对用户没有信息量，不渲染。 */}
      {!computerUse && request.command && (
        <div className="agent-interaction-panel">
          <pre className="agent-interaction-code text-selectable">
            {request.command}
          </pre>
        </div>
      )}
    </AgentInteractionCard>
  )
}
