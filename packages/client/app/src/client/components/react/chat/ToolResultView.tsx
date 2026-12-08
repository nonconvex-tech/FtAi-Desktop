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

/**
 * 结构化工具输出卡片：复用 `.transcript-detail-card` 语义令牌与密度，
 * 顶部提供轻量的「原文 / 结构化」切换按钮以便排查原始协议内容。
 */
export function ToolResultView({ parsed, rawText, dataToolResult = false, onOpenLink }: ToolResultViewProps) {
  const { t } = useCoreMessages()
  const [showRaw, setShowRaw] = useState(false)

  const toggleButton = (
    <button
      type="button"
      data-tool-raw-toggle=""
      aria-pressed={showRaw}
      title={t(showRaw ? 'chat.tool.structured.viewFormattedTitle' : 'chat.tool.structured.viewRawTitle')}
      className="soft-ring inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-3xs text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:soft-ring-active"
      onClick={event => {
        event.stopPropagation()
        setShowRaw(value => !value)
      }}
    >
      {showRaw ? <IconLayoutList className="size-3" aria-hidden="true" /> : <IconCode className="size-3" aria-hidden="true" />}
      <span>{t(showRaw ? 'chat.tool.structured.viewFormatted' : 'chat.tool.structured.viewRaw')}</span>
    </button>
  )

  const renderCard = (headerLeft: ReactNode, headerRight: ReactNode, body: ReactNode, footer?: ReactNode) => (
    <div
      className="transcript-detail-card text-selectable"
      data-tool-result={dataToolResult ? '' : undefined}
      data-tool-structured={parsed.kind}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5 text-2xs">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{headerLeft}</div>
        <div className="flex shrink-0 items-center gap-2">
          {headerRight}
          {toggleButton}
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

  switch (parsed.kind) {
    case 'computerApps': {
      const countText = t('chat.tool.structured.appsCount', { count: parsed.apps.length }, parsed.apps.length)
      return renderCard(
        <span className="font-medium text-foreground">{t('chat.tool.structured.appsTitle')}</span>,
        <span className="font-mono text-2xs text-muted-foreground">{countText}</span>,
        <div className="max-h-72 overflow-y-auto divide-y divide-border/50">
          {parsed.emptyMessage && (
            <div className="px-2.5 py-2 text-2xs text-muted-foreground">{parsed.emptyMessage}</div>
          )}
          {parsed.apps.map((app, index) => (
            <div key={`${app.bundleId}:${app.pid ?? index}`} className="flex items-center justify-between gap-2 px-2.5 py-1 text-2xs">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`size-1.5 shrink-0 rounded-full ${app.running ? 'bg-success' : 'bg-muted-foreground/40'}`}
                  aria-hidden="true"
                />
                <span className="truncate font-medium text-foreground">{app.name}</span>
                <span className="truncate font-mono text-muted-foreground">{app.bundleId}</span>
                {app.blocked && (
                  <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-3xs text-warning">
                    {t('chat.tool.structured.appBlocked', { reason: app.blocked })}
                  </span>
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
        <span className="font-mono text-2xs text-muted-foreground">{countText}</span>,
        <div className="max-h-72 overflow-y-auto divide-y divide-border/50">
          {parsed.windows.map(win => (
            <div key={win.windowId} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1 text-2xs">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="shrink-0 rounded bg-secondary px-1 py-0.5 font-mono text-3xs text-secondary-foreground">
                  #{win.windowId}
                </span>
                <span className="truncate font-medium text-foreground">
                  {win.title || t('chat.tool.structured.untitledWindow')}
                </span>
              </div>
              {win.flags.length > 0 && (
                <div className="flex shrink-0 items-center gap-1">
                  {win.flags.map(flag => (
                    <span key={flag} className="rounded bg-secondary px-1 py-0.5 font-mono text-3xs text-muted-foreground">
                      {flag}
                    </span>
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
          <div key="truncated" className="text-2xs text-warning">
            {t('chat.tool.structured.truncatedNotice', { reason: parsed.truncatedReason })}
          </div>,
        )
      }
      if (parsed.scrolledOutItems !== undefined && parsed.scrolledOutItems > 0) {
        statusPills.push(
          <div key="scrolled-out" className="text-2xs text-muted-foreground">
            {t('chat.tool.structured.scrolledOutNotice', { count: parsed.scrolledOutItems }, parsed.scrolledOutItems)}
          </div>,
        )
      }
      if (parsed.windowMinimized) {
        statusPills.push(
          <div key="minimized" className="text-2xs text-warning">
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
            <span className="font-mono text-2xs text-muted-foreground">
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
            <div className="text-2xs text-muted-foreground">
              {t('chat.tool.structured.moreElementsHidden', { count: parsed.hiddenElementsCount }, parsed.hiddenElementsCount)}
            </div>
          )}
          {statusPills.length > 0 && <div className="space-y-0.5">{statusPills}</div>}
          {parsed.changes && <ChangesSection changes={parsed.changes} />}
          {parsed.focusedElement && !focusedAlreadyListed && (
            <div className="border-t border-border/50 pt-1.5 space-y-1">
              <div className="text-3xs font-medium text-muted-foreground">{t('chat.tool.structured.focusedLabel')}</div>
              <ElementRow element={parsed.focusedElement} />
            </div>
          )}
          {parsed.selectedText !== undefined && (
            <div className="flex items-baseline gap-1.5 border-t border-border/50 pt-1.5 text-2xs">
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
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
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
                    className="inline-flex max-w-64 shrink-0 items-center gap-1 font-mono text-3xs text-muted-foreground"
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
        <span className="font-mono text-2xs text-muted-foreground">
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
            <div className="truncate font-mono text-3xs text-muted-foreground">{parsed.screenshot.file}</div>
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
                className="markdown-resource-link block truncate font-mono text-2xs soft-ring focus-visible:soft-ring-active"
                title={parsed.url}
                data-resource-href={parsed.url}
                onClick={onOpenLink!(parsed.url)}
              >
                {parsed.url}
              </a>
            ) : (
              <div className="truncate font-mono text-2xs text-muted-foreground">{parsed.url}</div>
            )
          )}
        </div>,
        null,
        <div className="max-h-80 overflow-y-auto px-2.5 py-2 whitespace-pre-wrap break-words text-2xs leading-5 text-foreground">
          {parsed.segments.map((segment, index) =>
            segment.kind === 'redactedControl' ? (
              <span
                key={index}
                className="mx-0.5 inline-flex items-center rounded bg-secondary px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
              >
                {t('chat.tool.structured.redactedControl')}
              </span>
            ) : (
              <Fragment key={index}>{segment.text}</Fragment>
            ),
          )}
        </div>,
        parsed.truncated && (
          <div className="border-t border-border/60 px-2.5 py-1 text-2xs text-warning">
            {t('chat.tool.structured.browserTruncated')}
          </div>
        ),
      )
    }

    case 'skillContent': {
      return (
        <SkillContentCard
          parsed={parsed}
          renderCard={renderCard}
        />
      )
    }

    case 'fileOutput': {
      return renderCard(
        <span className="truncate font-mono text-foreground">{parsed.path}</span>,
        <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
          {parsed.fileType}
        </span>,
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
  renderCard,
}: {
  parsed: Extract<StructuredToolResult, { kind: 'skillContent' }>
  renderCard: (headerLeft: ReactNode, headerRight: ReactNode, body: ReactNode, footer?: ReactNode) => ReactNode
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
    <>
      {renderCard(
        <>
          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono font-medium text-secondary-foreground">
            {parsed.name}
          </span>
          <span className="text-muted-foreground">{t('chat.tool.structured.skillLoaded')}</span>
        </>,
        parsed.resourceBase && (
          <span className="max-w-60 truncate font-mono text-3xs text-muted-foreground" title={parsed.resourceBase}>
            {parsed.resourceBase}
          </span>
        ),
        <div className="transcript-detail-section max-h-80 overflow-y-auto space-y-1.5">
          {parsed.resourceNotes.length > 0 && (
            <div className="text-2xs text-muted-foreground">{parsed.resourceNotes.join('\n')}</div>
          )}
          {shown && <pre className="transcript-detail-pre">{shown}</pre>}
          {collapsible && (
            <button
              type="button"
              className="soft-ring mt-1 flex items-center gap-1 self-start rounded-sm text-2xs text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
              aria-expanded={expanded}
              onClick={event => {
                event.stopPropagation()
                setExpanded(value => !value)
              }}
            >
              {t(expanded ? 'chat.tool.data.showLess' : 'chat.tool.data.showAllLines', { count: lines.length })}
              <IconChevronDown className={'size-3 transition-transform' + (expanded ? ' rotate-180' : '')} aria-hidden="true" />
            </button>
          )}
        </div>,
      )}
    </>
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

function ElementFlagBadge({ flag }: { flag: ComputerElementFlag }) {
  const { t } = useCoreMessages()
  const labelKey =
    flag === 'focused'
      ? 'chat.tool.structured.flagFocused'
      : flag === 'disabled'
        ? 'chat.tool.structured.flagDisabled'
        : flag === 'selected'
          ? 'chat.tool.structured.flagSelected'
          : 'chat.tool.structured.flagEditable'
  const toneClass =
    flag === 'focused'
      ? 'bg-primary/10 text-primary'
      : flag === 'disabled'
        ? 'bg-secondary text-muted-foreground'
        : 'bg-secondary text-secondary-foreground'
  return <span className={`shrink-0 rounded px-1 py-0.5 text-3xs ${toneClass}`}>{t(labelKey)}</span>
}

function ElementRow({ element }: { element: ComputerElementEntry }) {
  const hasStructuredFields = Boolean(
    element.bounds || element.title || element.value || element.desc || element.flags?.length || element.actions?.length,
  )
  const primaryText = element.title || element.desc
  const formattedValue = element.value ? formatElementValue(element.value) : null

  return (
    <div
      className="flex items-baseline justify-between gap-2 rounded px-1 py-0.5 text-2xs leading-5 hover:bg-accent/40"
      style={element.indent > 0 ? { paddingLeft: `${Math.min(element.indent, 6) * 0.75 + 0.25}rem` } : undefined}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-1.5">
        <span className="shrink-0 rounded bg-secondary px-1 font-mono text-3xs text-secondary-foreground">
          [{element.index}]
        </span>
        <span className="shrink-0 font-mono text-muted-foreground" title={element.role}>
          {formatRoleLabel(element.role)}
        </span>
        {hasStructuredFields ? (
          <>
            {primaryText && (
              <span className="min-w-0 truncate font-medium text-foreground" title={primaryText}>
                {primaryText}
              </span>
            )}
            {formattedValue && (
              <span
                className={
                  formattedValue.isCompactDataUri
                    ? 'max-w-52 truncate rounded bg-secondary/70 px-1 font-mono text-3xs text-muted-foreground'
                    : 'min-w-0 truncate text-muted-foreground'
                }
                title={element.value}
              >
                {formattedValue.display}
              </span>
            )}
            {element.flags?.map(flag => (
              <ElementFlagBadge key={flag} flag={flag} />
            ))}
          </>
        ) : (
          element.detail && <span className="min-w-0 break-words font-mono text-foreground">{element.detail}</span>
        )}
      </div>
      {element.bounds && (
        <span className="shrink-0 font-mono text-3xs text-muted-foreground">{element.bounds}</span>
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

function ChangeRow({ item }: { item: ComputerChangeItem }) {
  const sign = item.kind === 'added' ? '+' : item.kind === 'removed' ? '-' : '~'
  const signTone =
    item.kind === 'added'
      ? 'text-success'
      : item.kind === 'removed'
        ? 'text-destructive'
        : 'text-warning'
  const entry = item.element ?? item.removedEntry
  if (!entry) return null
  const primaryText = entry.title || entry.desc
  const formattedValue = entry.value ? formatElementValue(entry.value) : null

  return (
    <div className="flex items-baseline justify-between gap-2 rounded px-1 py-0.5 text-2xs leading-5 hover:bg-accent/40">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-1.5">
        <span className={`w-3 shrink-0 text-center font-mono font-semibold ${signTone}`}>{sign}</span>
        {item.element && (
          <span className="shrink-0 rounded bg-secondary px-1 font-mono text-3xs text-secondary-foreground">
            [{item.element.index}]
          </span>
        )}
        <span className="shrink-0 font-mono text-muted-foreground" title={entry.role}>
          {formatRoleLabel(entry.role)}
        </span>
        {primaryText && (
          <span className="min-w-0 truncate text-foreground" title={primaryText}>
            {primaryText}
          </span>
        )}
        {formattedValue && (
          <span
            className={
              formattedValue.isCompactDataUri
                ? 'max-w-44 truncate rounded bg-secondary/70 px-1 font-mono text-3xs text-muted-foreground'
                : 'min-w-0 truncate text-muted-foreground'
            }
            title={entry.value}
          >
            {formattedValue.display}
          </span>
        )}
        {entry.flags?.map(flag => (
          <ElementFlagBadge key={flag} flag={flag} />
        ))}
        {item.before && (
          <span className="truncate font-mono text-3xs text-muted-foreground" title={item.before}>
            ({item.before})
          </span>
        )}
      </div>
      {entry.bounds && (
        <span className="shrink-0 font-mono text-3xs text-muted-foreground">{entry.bounds}</span>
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
      <div className="border-t border-border/50 pt-1.5 text-2xs text-muted-foreground">
        {t('chat.tool.structured.noChanges')}
      </div>
    )
  }

  return (
    <div className="border-t border-border/50 pt-1.5 space-y-1">
      <button
        type="button"
        className="soft-ring flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left text-2xs hover:bg-accent/40 focus-visible:soft-ring-active"
        aria-expanded={expanded}
        onClick={event => {
          event.stopPropagation()
          setExpanded(value => !value)
        }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-muted-foreground">{t('chat.tool.structured.changesTitle')}</span>
          {changes.addedCount > 0 && (
            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-3xs text-success">
              {t('chat.tool.structured.changesAdded', { count: changes.addedCount })}
            </span>
          )}
          {changes.removedCount > 0 && (
            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-3xs text-destructive">
              {t('chat.tool.structured.changesRemoved', { count: changes.removedCount })}
            </span>
          )}
          {changes.changedCount > 0 && (
            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-3xs text-warning">
              {t('chat.tool.structured.changesChanged', { count: changes.changedCount })}
            </span>
          )}
        </div>
        {changes.items.length > 0 && (
          <IconChevronDown
            className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        )}
      </button>
      {expanded && changes.items.length > 0 && (
        <div className="space-y-0.5">
          {changes.items.map((item, idx) => (
            <ChangeRow key={`${item.kind}:${item.element?.index ?? idx}:${idx}`} item={item} />
          ))}
          {changes.moreCount !== undefined && changes.moreCount > 0 && (
            <div className="px-1 text-2xs text-muted-foreground">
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
      <span className="font-mono text-2xs text-muted-foreground">
        {t('chat.tool.structured.screenshotMeta', {
          dimensions: screenshot.dimensions,
          scale: formatScreenshotScale(screenshot.scale),
        })}
      </span>
    )
  }
  if (screenshot.dimensions) {
    return (
      <span className="font-mono text-2xs text-muted-foreground">
        {t('chat.tool.structured.screenshotDimensionsOnly', {
          dimensions: screenshot.dimensions,
        })}
      </span>
    )
  }
  if (screenshot.unavailable) {
    return (
      <span className="font-mono text-2xs text-warning">
        {t('chat.tool.structured.screenshotUnavailable', { reason: screenshot.unavailable })}
      </span>
    )
  }
  return null
}

function TrailingNote({ note }: { note: string }) {
  return (
    <div className="border-t border-border/60 px-2.5 py-1.5 whitespace-pre-wrap break-words text-2xs text-warning">
      {note}
    </div>
  )
}
