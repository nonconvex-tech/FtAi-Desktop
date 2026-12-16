import { Fragment, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { IconChevronDown, IconCode, IconLayoutList, IconPhoto } from '@tabler/icons-react'
import {
  parseStructuredToolResult,
  type ComputerChangeItem,
  type ComputerElementEntry,
  type ComputerElementFlag,
  type ComputerFocusStolenInfo,
  type ComputerScreenshotInfo,
  type ComputerStateChanges,
  type StructuredToolResult,
} from '@/lib/tool-result-format'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { Badge, type BadgeTone } from '../ui/Badge'
import { Button } from '../ui/Button'
import { StatusDot } from '../ui/StatusDot'

const SKILL_PREVIEW_LINES = 8
const SKILL_PREVIEW_CHARS = 500
const SAFE_HTTP_URL = /^https?:\/\//i

interface ToolResultViewProps {
  parsed: StructuredToolResult
  rawText: string
  /** 动态工具结果容器保留 data-tool-result 属性，兼容既有测试与样式约定。 */
  dataToolResult?: boolean
  onOpenLink?: (href: string) => (event: MouseEvent<HTMLAnchorElement>) => void
}

/**
 * 通用工具文本输出入口：失败态或非受支持 XML 包装时直接退回原始 `<pre>`，
 * 匹配电脑操控 / 浏览器文档 / 技能加载 / 文件包装时以结构化卡片渲染。
 */
export function ToolOutputView({ output, failed = false }: { output: string; failed?: boolean }) {
  const parsed = useMemo(() => (failed ? null : parseStructuredToolResult(output)), [output, failed])
  if (!parsed) {
    return <pre className="transcript-detail-text text-selectable">{output}</pre>
  }
  return <ToolResultView parsed={parsed} rawText={output} />
}

interface ResultCardProps {
  kind: StructuredToolResult['kind']
  rawText: string
  dataToolResult: boolean
  headerLeft: ReactNode
  headerRight: ReactNode
  body: ReactNode
  footer?: ReactNode
}

/**
 * 结构化工具输出卡片：复用 `.transcript-detail-card` 语义令牌与密度，
 * 顶部提供轻量的「原文 / 结构化」切换按钮以便排查原始协议内容。
 */
function ResultCard({ kind, rawText, dataToolResult, headerLeft, headerRight, body, footer }: ResultCardProps) {
  const { t } = useCoreMessages()
  const [showRaw, setShowRaw] = useState(false)
  return (
    <div
      className="transcript-detail-card text-selectable"
      data-tool-result={dataToolResult ? '' : undefined}
      data-tool-structured={kind}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{headerLeft}</div>
        <div className="flex shrink-0 items-center gap-2">
          {headerRight}
          <Button
            variant="ghost"
            size="xs"
            data-tool-raw-toggle=""
            aria-pressed={showRaw}
            title={t(showRaw ? 'chat.tool.structured.viewFormattedTitle' : 'chat.tool.structured.viewRawTitle')}
            onClick={event => {
              event.stopPropagation()
              setShowRaw(value => !value)
            }}
          >
            {showRaw ? <IconLayoutList aria-hidden="true" /> : <IconCode aria-hidden="true" />}
            <span>{t(showRaw ? 'chat.tool.structured.viewFormatted' : 'chat.tool.structured.viewRaw')}</span>
          </Button>
        </div>
      </div>
      {showRaw ? (
        <div className="transcript-detail-section max-h-80 overflow-y-auto">
          <pre className="transcript-detail-pre">{rawText}</pre>
        </div>
      ) : (
        <>
          {body}
          {footer}
        </>
      )}
    </div>
  )
}

export function ToolResultView({ parsed, rawText, dataToolResult = false, onOpenLink }: ToolResultViewProps) {
  const { t } = useCoreMessages()
  const renderCard = (headerLeft: ReactNode, headerRight: ReactNode, body: ReactNode, footer?: ReactNode) => (
    <ResultCard kind={parsed.kind} rawText={rawText} dataToolResult={dataToolResult} headerLeft={headerLeft} headerRight={headerRight} body={body} footer={footer} />
  )

  switch (parsed.kind) {
    case 'computerApps': {
      const countText = t('chat.tool.structured.appsCount', { count: parsed.apps.length }, parsed.apps.length)
      return renderCard(
        <span className="font-medium text-foreground">{t('chat.tool.structured.appsTitle')}</span>,
        <span className="font-mono text-xs text-muted-foreground">{countText}</span>,
        <div className="max-h-72 overflow-y-auto divide-y divide-border/50">
          {parsed.emptyMessage && (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">{parsed.emptyMessage}</div>
          )}
          {parsed.apps.map((app, index) => (
            <div key={`${app.bundleId}:${app.pid ?? index}`} className="flex items-center justify-between gap-2 px-2.5 py-1 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <StatusDot tone={app.running ? 'success' : 'neutral'} />
                <span className="truncate font-medium text-foreground">{app.name}</span>
                <span className="truncate font-mono text-muted-foreground">{app.bundleId}</span>
                {app.blocked && (
                  <Badge tone="warning">{t('chat.tool.structured.appBlocked', { reason: app.blocked })}</Badge>
                )}
              </div>
              <span className="shrink-0 font-mono text-muted-foreground">
                {app.pid !== undefined ? `PID ${app.pid}` : !app.running ? t('chat.tool.structured.appInstalled') : ''}
              </span>
            </div>
          ))}
          {parsed.extraLines.length > 0 && (
            <pre className="transcript-detail-pre px-2.5 py-1.5">{parsed.extraLines.join('\n')}</pre>
          )}
        </div>,
        parsed.trailingNote && <TrailingNote note={parsed.trailingNote} />,
      )
    }

    case 'computerWindows': {
      const countText = t('chat.tool.structured.windowsCount', { count: parsed.windows.length }, parsed.windows.length)
      return renderCard(
        <span className="font-medium text-foreground">{t('chat.tool.structured.windowsTitle')}</span>,
        <span className="font-mono text-xs text-muted-foreground">{countText}</span>,
        <div className="max-h-72 overflow-y-auto divide-y divide-border/50">
          {parsed.windows.map(win => (
            <div key={win.windowId} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1 text-xs">
              <div className="flex min-w-0 items-center gap-1.5">
                <Badge className="font-mono">#{win.windowId}</Badge>
                <span className="truncate font-medium text-foreground">
                  {win.title || t('chat.tool.structured.untitledWindow')}
                </span>
              </div>
              {win.flags.length > 0 && (
                <div className="flex shrink-0 items-center gap-1">
                  {win.flags.map(flag => (
                    <Badge key={flag} className="font-mono">{flag}</Badge>
                  ))}
                </div>
              )}
            </div>
          ))}
          {parsed.extraLines.length > 0 && (
            <pre className="transcript-detail-pre px-2.5 py-1.5">{parsed.extraLines.join('\n')}</pre>
          )}
        </div>,
        parsed.trailingNote && <TrailingNote note={parsed.trailingNote} />,
      )
    }

    case 'computerState': {
      const heading = parsed.windowTitle || parsed.appName || t('chat.tool.structured.stateTitle')
      const metaParts = [
        parsed.bundleId,
        parsed.windowId !== undefined ? `#${parsed.windowId}` : undefined,
        parsed.windowSize,
        parsed.pid !== undefined ? `PID ${parsed.pid}` : undefined,
      ].filter(Boolean)
      const focusedAlreadyListed =
        parsed.focusedElement !== undefined &&
        parsed.elements.some(element => element.index === parsed.focusedElement!.index)
      const showFooterBar = Boolean(
        parsed.focusStolen || parsed.launchMs !== undefined || parsed.stillChangingMs !== undefined || parsed.screenshot?.file,
      )
      const statusPills: ReactNode[] = []
      if (parsed.truncatedReason) {
        statusPills.push(
          <div key="truncated" className="text-xs text-warning">
            {t('chat.tool.structured.truncatedNotice', { reason: parsed.truncatedReason })}
          </div>,
        )
      }
      if (parsed.scrolledOutItems !== undefined && parsed.scrolledOutItems > 0) {
        statusPills.push(
          <div key="scrolled-out" className="text-xs text-muted-foreground">
            {t('chat.tool.structured.scrolledOutNotice', { count: parsed.scrolledOutItems }, parsed.scrolledOutItems)}
          </div>,
        )
      }
      if (parsed.windowMinimized) {
        statusPills.push(
          <div key="minimized" className="text-xs text-warning">
            {t('chat.tool.structured.windowMinimizedNotice')}
          </div>,
        )
      }

      return renderCard(
        <>
          <span className="truncate font-medium text-foreground">{heading}</span>
          {metaParts.length > 0 && (
            <span className="truncate font-mono text-muted-foreground">{metaParts.join(' · ')}</span>
          )}
        </>,
        <>
          {parsed.elementsSummary && (
            <span className="font-mono text-xs text-muted-foreground">
              {t('chat.tool.structured.elementsCount', {
                shown: parsed.elementsSummary.shown,
                total: parsed.elementsSummary.total,
              })}
            </span>
          )}
          <ScreenshotMetaBadge screenshot={parsed.screenshot} />
        </>,
        <div className="max-h-80 overflow-y-auto px-2.5 py-2 space-y-1.5">
          {parsed.elements.length > 0 && <ElementList elements={parsed.elements} />}
          {parsed.hiddenElementsCount !== undefined && parsed.hiddenElementsCount > 0 && (
            <div className="text-xs text-muted-foreground">
              {t('chat.tool.structured.moreElementsHidden', { count: parsed.hiddenElementsCount }, parsed.hiddenElementsCount)}
            </div>
          )}
          {statusPills.length > 0 && <div className="space-y-0.5">{statusPills}</div>}
          {parsed.changes && <ChangesSection changes={parsed.changes} />}
          {parsed.focusedElement && !focusedAlreadyListed && (
            <div className="border-t border-border/50 pt-1.5 space-y-1">
              <div className="text-xs font-medium text-muted-foreground">{t('chat.tool.structured.focusedLabel')}</div>
              <ElementRow element={parsed.focusedElement} />
            </div>
          )}
          {parsed.selectedText !== undefined && (
            <div className="flex items-baseline gap-1.5 border-t border-border/50 pt-1.5 text-xs">
              <span className="shrink-0 text-muted-foreground">{t('chat.tool.structured.selectedTextLabel')}</span>
              <span className="min-w-0 truncate text-foreground" title={parsed.selectedText}>
                {parsed.selectedText}
              </span>
            </div>
          )}
          {parsed.notices.length > 0 && (
            <pre className="transcript-detail-pre border-t border-border/50 pt-1.5 text-muted-foreground">
              {parsed.notices.join('\n')}
            </pre>
          )}
        </div>,
        (showFooterBar || parsed.trailingNote) && (
          <>
            {showFooterBar && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                  {parsed.focusStolen && <FocusStolenText info={parsed.focusStolen} />}
                  {parsed.stillChangingMs !== undefined && (
                    <span className="text-warning">
                      {t('chat.tool.structured.stillChanging', { ms: parsed.stillChangingMs })}
                    </span>
                  )}
                  {parsed.launchMs !== undefined && (
                    <span>{t('chat.tool.structured.launchTook', { ms: parsed.launchMs })}</span>
                  )}
                </div>
                {parsed.screenshot?.file && (
                  <span
                    className="inline-flex max-w-64 shrink-0 items-center gap-1 font-mono text-xs text-muted-foreground"
                    title={parsed.screenshot.file}
                  >
                    <IconPhoto className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{fileBasename(parsed.screenshot.file)}</span>
                  </span>
                )}
              </div>
            )}
            {parsed.trailingNote && <TrailingNote note={parsed.trailingNote} />}
          </>
        ),
      )
    }

    case 'computerElements': {
      return renderCard(
        <span className="font-medium text-foreground">{t('chat.tool.structured.elementsTitle')}</span>,
        <span className="font-mono text-xs text-muted-foreground">
          {t('chat.tool.structured.elementsFoundCount', { count: parsed.elements.length }, parsed.elements.length)}
        </span>,
        <div className="max-h-80 overflow-y-auto px-2.5 py-2 space-y-1">
          <ElementList elements={parsed.elements} />
          {parsed.extraLines.length > 0 && (
            <pre className="transcript-detail-pre pt-1 text-muted-foreground">{parsed.extraLines.join('\n')}</pre>
          )}
        </div>,
        parsed.trailingNote && <TrailingNote note={parsed.trailingNote} />,
      )
    }

    case 'computerGeneric': {
      const titleKey =
        parsed.source === 'apps'
          ? 'chat.tool.structured.appsTitle'
          : parsed.source === 'windows'
            ? 'chat.tool.structured.windowsTitle'
            : parsed.source === 'state'
              ? 'chat.tool.structured.stateTitle'
              : parsed.source === 'find'
                ? 'chat.tool.structured.elementsTitle'
                : 'chat.tool.structured.actionTitle'
      return renderCard(
        <span className="font-medium text-foreground">{t(titleKey)}</span>,
        <ScreenshotMetaBadge screenshot={parsed.screenshot} />,
        <div className="transcript-detail-section max-h-80 overflow-y-auto space-y-1.5">
          {parsed.body && <pre className="transcript-detail-pre">{parsed.body}</pre>}
          {parsed.screenshot?.file && (
            <div className="truncate font-mono text-xs text-muted-foreground">{parsed.screenshot.file}</div>
          )}
        </div>,
        parsed.trailingNote && <TrailingNote note={parsed.trailingNote} />,
      )
    }

    case 'browserDocument': {
      const clickableUrl = Boolean(parsed.url && SAFE_HTTP_URL.test(parsed.url) && onOpenLink)
      return renderCard(
        <div className="min-w-0 space-y-0.5">
          <div className="truncate font-medium text-foreground">
            {parsed.title || t('chat.tool.structured.browserUntitled')}
          </div>
          {parsed.url && (
            clickableUrl ? (
              <a
                href="#"
                className="markdown-resource-link block truncate font-mono text-xs focus-ring"
                title={parsed.url}
                data-resource-href={parsed.url}
                onClick={onOpenLink!(parsed.url)}
              >
                {parsed.url}
              </a>
            ) : (
              <div className="truncate font-mono text-xs text-muted-foreground">{parsed.url}</div>
            )
          )}
        </div>,
        null,
        <div className="max-h-80 overflow-y-auto px-2.5 py-2 whitespace-pre-wrap break-words text-xs leading-5 text-foreground">
          {parsed.segments.map((segment, index) =>
            segment.kind === 'redactedControl' ? (
              <Badge key={index} className="mx-0.5 font-mono">{t('chat.tool.structured.redactedControl')}</Badge>
            ) : (
              <Fragment key={index}>{segment.text}</Fragment>
            ),
          )}
        </div>,
        parsed.truncated && (
          <div className="border-t border-border/60 px-2.5 py-1 text-xs text-warning">
            {t('chat.tool.structured.browserTruncated')}
          </div>
        ),
      )
    }

    case 'skillContent': {
      return (
        <SkillContentCard parsed={parsed} rawText={rawText} dataToolResult={dataToolResult} />
      )
    }

    case 'fileOutput': {
      return renderCard(
        <span className="truncate font-mono text-foreground">{parsed.path}</span>,
        <Badge className="font-mono">{parsed.fileType}</Badge>,
        parsed.content ? (
          <div className="transcript-detail-section max-h-80 overflow-y-auto">
            <pre className="transcript-detail-pre">{parsed.content}</pre>
          </div>
        ) : null,
      )
    }
  }
}

function SkillContentCard({
  parsed,
  rawText,
  dataToolResult,
}: {
  parsed: Extract<StructuredToolResult, { kind: 'skillContent' }>
  rawText: string
  dataToolResult: boolean
}) {
  const { t } = useCoreMessages()
  const [expanded, setExpanded] = useState(false)
  const lines = parsed.instructions ? parsed.instructions.split('\n') : []
  const collapsible = lines.length > SKILL_PREVIEW_LINES || parsed.instructions.length > SKILL_PREVIEW_CHARS
  const preview = lines.slice(0, SKILL_PREVIEW_LINES).join('\n')
  const shown =
    !collapsible || expanded
      ? parsed.instructions
      : preview.length > SKILL_PREVIEW_CHARS
        ? `${preview.slice(0, SKILL_PREVIEW_CHARS)}…`
        : preview

  return (
    <ResultCard
      kind={parsed.kind}
      rawText={rawText}
      dataToolResult={dataToolResult}
      headerLeft={
        <>
          <Badge className="font-mono">{parsed.name}</Badge>
          <span className="text-muted-foreground">{t('chat.tool.structured.skillLoaded')}</span>
        </>
      }
      headerRight={
        parsed.resourceBase && (
          <span className="max-w-60 truncate font-mono text-xs text-muted-foreground" title={parsed.resourceBase}>
            {parsed.resourceBase}
          </span>
        )
      }
      body={
        <div className="transcript-detail-section max-h-80 overflow-y-auto space-y-1.5">
          {parsed.resourceNotes.length > 0 && (
            <div className="text-xs text-muted-foreground">{parsed.resourceNotes.join('\n')}</div>
          )}
          {shown && <pre className="transcript-detail-pre">{shown}</pre>}
          {collapsible && (
            <Button
              variant="ghost"
              size="xs"
              className="mt-1 self-start"
              aria-expanded={expanded}
              onClick={event => {
                event.stopPropagation()
                setExpanded(value => !value)
              }}
            >
              {t(expanded ? 'chat.tool.data.showLess' : 'chat.tool.data.showAllLines', { count: lines.length })}
              <IconChevronDown className={cn('transition-transform', expanded && 'rotate-180')} aria-hidden="true" />
            </Button>
          )}
        </div>
      }
    />
  )
}

function fileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

/** 将 `AXWebArea` / `AXButton:AXCloseButton` 精简为可读角色标签，完整原始角色放进 hover 提示。 */
function formatRoleLabel(role: string): string {
  return role
    .split(':')
    .map(part => (part.startsWith('AX') && part.length > 2 ? part.slice(2) : part))
    .join(':')
}

/** 精简超长 data URI（如 `data:text/html,<!doctype html>...`），避免把整行控件树撑爆成原始代码墙。 */
function formatElementValue(value: string): { display: string; isCompactDataUri: boolean } {
  if (/^data:/i.test(value) && value.length > 44) {
    const comma = value.indexOf(',')
    const header = comma > 0 ? value.slice(0, comma) : value.slice(0, 32)
    return { display: `${header}…`, isCompactDataUri: true }
  }
  return { display: value, isCompactDataUri: false }
}

const FLAG_BADGE = {
  focused: { labelKey: 'chat.tool.structured.flagFocused', tone: 'info' },
  disabled: { labelKey: 'chat.tool.structured.flagDisabled', tone: 'neutral' },
  selected: { labelKey: 'chat.tool.structured.flagSelected', tone: 'neutral' },
  editable: { labelKey: 'chat.tool.structured.flagEditable', tone: 'neutral' },
} satisfies Record<ComputerElementFlag, { labelKey: string; tone: BadgeTone }>

function ElementFlagBadge({ flag }: { flag: ComputerElementFlag }) {
  const { t } = useCoreMessages()
  const { labelKey, tone } = FLAG_BADGE[flag]
  return <Badge tone={tone}>{t(labelKey)}</Badge>
}

/** 控件的名称、值与标记，「控件」与「变更」两处共用：超长 data URI 压成一枚截断的徽标。 */
function EntrySummary({ entry, emphasize }: { entry: Omit<ComputerElementEntry, 'indent' | 'index'>; emphasize: boolean }) {
  const primaryText = entry.title || entry.desc
  const formattedValue = entry.value ? formatElementValue(entry.value) : null
  return (
    <>
      {primaryText && (
        <span className={cn('min-w-0 truncate text-foreground', emphasize && 'font-medium')} title={primaryText}>
          {primaryText}
        </span>
      )}
      {formattedValue &&
        (formattedValue.isCompactDataUri ? (
          <Badge className="max-w-52 font-mono" title={entry.value}>
            <span className="truncate">{formattedValue.display}</span>
          </Badge>
        ) : (
          <span className="min-w-0 truncate text-muted-foreground" title={entry.value}>
            {formattedValue.display}
          </span>
        ))}
      {entry.flags?.map(flag => (
        <ElementFlagBadge key={flag} flag={flag} />
      ))}
    </>
  )
}

/** 缩进按层级取固定档（0.25rem 起、每层 0.75rem，最多 6 层）。 */
const INDENT_PADDING = ['pl-1', 'pl-4', 'pl-7', 'pl-10', 'pl-13', 'pl-16', 'pl-19'] as const

function ElementRow({ element }: { element: ComputerElementEntry }) {
  const hasStructuredFields = Boolean(
    element.bounds || element.title || element.value || element.desc || element.flags?.length || element.actions?.length,
  )

  return (
    <div className={cn('flex items-baseline justify-between gap-2 rounded py-0.5 pr-1 text-xs leading-5 hover:bg-accent/40', INDENT_PADDING[Math.min(element.indent, 6)])}>
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-1.5">
        <Badge className="font-mono">[{element.index}]</Badge>
        <span className="shrink-0 font-mono text-muted-foreground" title={element.role}>
          {formatRoleLabel(element.role)}
        </span>
        {hasStructuredFields ? (
          <EntrySummary entry={element} emphasize />
        ) : (
          element.detail && <span className="min-w-0 break-words font-mono text-foreground">{element.detail}</span>
        )}
      </div>
      {element.bounds && (
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{element.bounds}</span>
      )}
    </div>
  )
}

function ElementList({ elements }: { elements: readonly ComputerElementEntry[] }) {
  return (
    <div className="space-y-0.5">
      {elements.map((element, idx) => (
        <ElementRow key={`${element.index}:${idx}`} element={element} />
      ))}
    </div>
  )
}

const CHANGE_SIGN = {
  added: { sign: '+', tone: 'text-success' },
  removed: { sign: '-', tone: 'text-destructive' },
  changed: { sign: '~', tone: 'text-warning' },
} satisfies Record<ComputerChangeItem['kind'], { sign: string; tone: string }>

function ChangeRow({ item }: { item: ComputerChangeItem }) {
  const { sign, tone } = CHANGE_SIGN[item.kind]
  const entry = item.element ?? item.removedEntry
  if (!entry) return null

  return (
    <div className="flex items-baseline justify-between gap-2 rounded px-1 py-0.5 text-xs leading-5 hover:bg-accent/40">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-1.5">
        <span className={cn('w-3 shrink-0 text-center font-mono font-semibold', tone)}>{sign}</span>
        {item.element && <Badge className="font-mono">[{item.element.index}]</Badge>}
        <span className="shrink-0 font-mono text-muted-foreground" title={entry.role}>
          {formatRoleLabel(entry.role)}
        </span>
        <EntrySummary entry={entry} emphasize={false} />
        {item.before && (
          <span className="truncate font-mono text-xs text-muted-foreground" title={item.before}>
            ({item.before})
          </span>
        )}
      </div>
      {entry.bounds && (
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{entry.bounds}</span>
      )}
    </div>
  )
}

function ChangesSection({ changes }: { changes: ComputerStateChanges }) {
  const { t } = useCoreMessages()
  const total = changes.addedCount + changes.removedCount + changes.changedCount
  const [expanded, setExpanded] = useState(changes.items.length <= 4)

  if (total === 0) {
    return (
      <div className="border-t border-border/50 pt-1.5 text-xs text-muted-foreground">
        {t('chat.tool.structured.noChanges')}
      </div>
    )
  }

  return (
    <div className="border-t border-border/50 pt-1.5 space-y-1">
      <Button
        variant="ghost"
        size="xs"
        className="w-full justify-between"
        aria-expanded={expanded}
        onClick={event => {
          event.stopPropagation()
          setExpanded(value => !value)
        }}
      >
        <span className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{t('chat.tool.structured.changesTitle')}</span>
          {changes.addedCount > 0 && (
            <Badge tone="success" className="font-mono">{t('chat.tool.structured.changesAdded', { count: changes.addedCount })}</Badge>
          )}
          {changes.removedCount > 0 && (
            <Badge tone="danger" className="font-mono">{t('chat.tool.structured.changesRemoved', { count: changes.removedCount })}</Badge>
          )}
          {changes.changedCount > 0 && (
            <Badge tone="warning" className="font-mono">{t('chat.tool.structured.changesChanged', { count: changes.changedCount })}</Badge>
          )}
        </span>
        {changes.items.length > 0 && (
          <IconChevronDown className={cn('text-muted-foreground transition-transform', expanded && 'rotate-180')} aria-hidden="true" />
        )}
      </Button>
      {expanded && changes.items.length > 0 && (
        <div className="space-y-0.5">
          {changes.items.map((item, idx) => (
            <ChangeRow key={`${item.kind}:${item.element?.index ?? idx}:${idx}`} item={item} />
          ))}
          {changes.moreCount !== undefined && changes.moreCount > 0 && (
            <div className="px-1 text-xs text-muted-foreground">
              {t('chat.tool.structured.moreChangesHidden', { count: changes.moreCount }, changes.moreCount)}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function FocusStolenText({ info }: { info: ComputerFocusStolenInfo }) {
  const { t } = useCoreMessages()
  const key = info.otherApp
    ? info.restored
      ? 'chat.tool.structured.focusOtherAppRestored'
      : 'chat.tool.structured.focusOtherAppNotRestored'
    : info.restored
      ? 'chat.tool.structured.focusStolenRestored'
      : 'chat.tool.structured.focusStolenNotRestored'
  return <span>{t(key, { app: info.by })}</span>
}

function formatScreenshotScale(raw: string): string {
  const num = Number(raw)
  if (!Number.isFinite(num)) return raw
  // 界面展示最多保留两位小数并去除尾零，避免长浮点尾数挤占卡片头部；原文与模型侧仍保留完整精度。
  return Number(num.toFixed(2)).toString()
}

function ScreenshotMetaBadge({ screenshot }: { screenshot?: ComputerScreenshotInfo }) {
  const { t } = useCoreMessages()
  if (!screenshot) return null
  if (screenshot.dimensions && screenshot.scale) {
    return (
      <span className="font-mono text-xs text-muted-foreground">
        {t('chat.tool.structured.screenshotMeta', {
          dimensions: screenshot.dimensions,
          scale: formatScreenshotScale(screenshot.scale),
        })}
      </span>
    )
  }
  if (screenshot.dimensions) {
    return (
      <span className="font-mono text-xs text-muted-foreground">
        {t('chat.tool.structured.screenshotDimensionsOnly', {
          dimensions: screenshot.dimensions,
        })}
      </span>
    )
  }
  if (screenshot.unavailable) {
    return (
      <span className="font-mono text-xs text-warning">
        {t('chat.tool.structured.screenshotUnavailable', { reason: screenshot.unavailable })}
      </span>
    )
  }
  return null
}

function TrailingNote({ note }: { note: string }) {
  return (
    <div className="border-t border-border/60 px-2.5 py-1.5 whitespace-pre-wrap break-words text-xs text-warning">
      {note}
    </div>
  )
}
