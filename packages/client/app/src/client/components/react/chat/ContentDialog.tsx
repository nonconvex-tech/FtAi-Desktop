import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { logger } from '@/lib/logger'
import { turnFileTexts } from '@/lib/turn-changes'
import { displayExternalFilePath, displayFilePath, isFilePathOutsideRoots } from '@/lib/path-display'
import type { TurnChangeFileSummary, TurnChangeSummary } from '@/types'
import type { TurnFileContents } from '@/services/turn-changes.service'
import type { ContentPreview } from '@/stores/react/content'
import { collapseUnchangedRows, createFullFileDiff, MAX_DIFF_PARSE_CHARS, parseUnifiedDiff, type ParsedDiffLine } from '@/lib/change-display'
import type { SyntaxToken } from '@/lib/syntax-highlight'
import { mergeSegments, wordSegments } from '@/composables/react/diff'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../ui/Dialog'
import { Button } from '../ui/Button'
import { Spinner } from '../ui/Spinner'
import { Markdown } from './Markdown'
import { createFileLinesReference } from '@/lib/chat-reference'
import { FilePathLabel } from '../panels/FilePathLabel'

/** 改动记录里的路径按这一轮的工作目录显示：目录内取相对路径，目录外按外部路径缩写；改名显示「旧 → 新」。 */
export function turnChangeDisplayPath(summary: TurnChangeSummary, file: TurnChangeFileSummary) {
  const display = (path: string) => isFilePathOutsideRoots(path, { cwd: summary.cwd }) ? displayExternalFilePath(path, summary.cwd) : displayFilePath(path, { cwd: summary.cwd })
  return file.oldPath ? `${display(file.oldPath)} → ${display(file.path)}` : display(file.path)
}
/** 二进制与超限在记录里就知道，不必看内容；其余按读到的两侧决定（读不到即不可用）。contents 为 undefined 表示还在读取，无需提示。 */
function diffNotice(file: TurnChangeFileSummary, contents: TurnFileContents | null | undefined) {
  if (file.tooLarge) return 'changes.diff.diffTooLarge'
  if (file.binary) return 'changes.diff.binaryFiles'
  if (contents === undefined) return null
  const texts = contents ? turnFileTexts(contents) : null
  return texts?.kind === 'oversized' ? 'changes.diff.diffTooLarge' : texts?.kind === 'binary' ? 'changes.diff.binaryFiles' : texts?.kind === 'text' ? null : 'changes.diff.unavailable'
}
function DiffNotice({ notice }: { notice: string }) {
  const { t } = useCoreMessages()
  return <p className="px-3 py-3 text-xs text-muted-foreground">{t(notice)}</p>
}
function DiffLoading() {
  const { t } = useCoreMessages()
  return <div role="status" className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground"><Spinner />{t('changes.diff.loading')}</div>
}
/** 文件预览正文：缺失、过大、图片、Markdown、文本、二进制各一种，按顺序判定。 */
function FilePreview({ file, escape }: { file: Extract<ContentPreview, { kind: 'file' }>; escape: MutableRefObject<((event: KeyboardEvent) => void) | null> }) {
  const { t } = useCoreMessages(), { snapshot } = file
  if (!snapshot.exists || !snapshot.isFile || snapshot.isDirectory) return <p>{t('chat.sendFile.missing')}</p>
  if (snapshot.tooLarge) return <p>{t('changes.diff.diffTooLarge')}</p>
  if (snapshot.base64 && snapshot.mimeType?.startsWith('image/')) return <img src={`data:${snapshot.mimeType};base64,${snapshot.base64}`} alt={file.path} className="max-h-[70dvh] max-w-full object-contain" />
  if (snapshot.text === null) return <p>{t('changes.diff.binaryFiles')}</p>
  if (/\.(?:md|mdx|markdown)$/i.test(file.path)) return <Markdown source={snapshot.text} cwd={file.path.replace(/[\\/][^\\/]*$/, '')} stockCards={false} />
  return <FileText key={file.path} path={file.path} text={snapshot.text} sessionId={file.sessionId} escape={escape} />
}

export function ContentDialog() {
  const application = useApplication(), { t, n } = useCoreMessages(), state = useStore(application.content.store), origin = useRef<HTMLElement | null>(null)
  const fileEscape = useRef<((event: KeyboardEvent) => void) | null>(null)
  // 链接解析期间不开弹窗：解析成功再弹确认，失败由 content store 弹顶部提示。
  const open = !!(state.preview || state.target || state.error || (state.pending && state.pending !== 'link'))
  const file = state.preview?.kind === 'file' ? state.preview : null, diff = state.preview?.kind === 'diff' ? state.preview : null
  const texts = diff?.contents ? turnFileTexts(diff.contents) : null, changed = diff?.summary.files[diff.index]
  const notice = changed ? diffNotice(changed, diff?.contents ?? null) : null
  return <Dialog open={open} onOpenChange={value => { if (!value) application.content.close() }}><DialogContent className="max-w-4xl" onEscapeKeyDown={event => fileEscape.current?.(event)} onOpenAutoFocus={() => { origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }} onCloseAutoFocus={event => { event.preventDefault(); if (origin.current?.isConnected) origin.current.focus({ preventScroll: true }) }}>
    {/* 单文件对比的标题行：相对路径（目录弱化）加本文件的增删行数。 */}
    {diff && changed ? <DialogTitle className="flex min-w-0 items-baseline gap-3 pr-8 text-xs font-normal leading-normal tracking-normal"><FilePathLabel path={turnChangeDisplayPath(diff.summary, changed)} className="min-w-0 flex-1" /><span className="shrink-0 text-success">+{n(changed.added)}</span><span className="shrink-0 text-destructive">−{n(changed.removed)}</span></DialogTitle>
      : <DialogTitle>{file?.path.split(/[\\/]/).pop() ?? t(state.target ? 'chatContent.openLinkTitle' : 'chatContent.previewTitle')}</DialogTitle>}
    <DialogDescription className={diff ? 'sr-only' : undefined}>{state.target ? t('chatContent.openLinkDescription', { target: state.target.value }) : file?.path ?? t('chatContent.readOnly')}</DialogDescription>
    {state.pending === 'diff' ? <DiffLoading />
      : state.pending === 'file' && <p role="status">{t('chatContent.historyLoading')}</p>}
    {state.error && <p role="alert" className="text-sm text-destructive">{t('externalResource.errors.'+state.error)}</p>}
    {state.target && <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => application.content.close()}>{t('common.cancel')}</Button><Button disabled={state.opening} onClick={() => void application.content.confirmLink()}>{t('common.open')}</Button></div>}
    {file && <FilePreview file={file} escape={fileEscape} />}
    {diff && (notice ? <DiffNotice notice={notice} /> : texts?.kind === 'text' && <FileDiff path={changed?.path ?? ''} before={texts.before ?? ''} after={texts.after ?? ''} />)}
  </DialogContent></Dialog>
}
/** 单列行号：删除行显示旧文件位置，其余显示当前文件位置。 */
const displayLine = (row: ParsedDiffLine) => row.kind === 'remove' ? row.oldLine : row.newLine
/** 文件对比：完整上下文、折叠未修改行（预览不可展开）、单列行号、不显示空白差异。 */
export function FileDiff({ path, before, after, scrollClassName = 'max-h-[70dvh] overflow-auto' }: { path: string; before: string; after: string; scrollClassName?: string }) {
  const { t, n } = useCoreMessages(), [syntax, setSyntax] = useState<SyntaxToken[][] | null>(null)
  const diff = useMemo(() => createFullFileDiff(path, before, after, false), [path, before, after])
  const rows = useMemo(() => collapseUnchangedRows(parseUnifiedDiff(diff)), [diff])
  // 行号列宽最小按 4 位数字预留，超过 4 位时才加宽。
  const gutter = `calc(${Math.max(4, String(rows.reduce((max, row) => Math.max(max, row.oldLine ?? 0, row.newLine ?? 0), 0)).length)}ch + 1.5rem)`
  const words = useMemo(() => diff.length <= MAX_DIFF_PARSE_CHARS ? wordSegments(rows) : new Map(), [rows, diff])
  useEffect(() => {
    let active = true; setSyntax(null)
    if (rows.length <= 2000) void import('@/lib/syntax-highlight').then(async module => module.tokenizeLines(rows.map(row => row.text), module.languageForPath(path) ?? '')).then(value => { if (active) setSyntax(value) }).catch(error => { if (active) logger.warn('[react:content] diff syntax unavailable', error) })
    return () => { active = false }
  }, [rows, path])
  if (!rows.length) return <p className="px-3 py-4 text-xs text-muted-foreground">{t('changes.diff.empty')}</p>
  return <div className={scrollClassName+' py-1 font-mono text-xs leading-[1.125rem]'}><div className="w-max min-w-full">{rows.map((row: ParsedDiffLine, index) => row.kind === 'fold'
    ? <div key={index} className="sticky left-0 min-w-full bg-muted/45 px-3 py-1 font-sans text-xs text-muted-foreground">{t('changes.diff.unmodifiedLines', { count: row.foldedLineCount ?? 0 }, row.foldedLineCount ?? 0)}</div>
    : row.kind === 'meta' ? <div key={index} className="flex w-full min-w-max whitespace-pre px-3 py-0.5 italic text-tertiary">{row.metaKind ? t('changes.diff.'+row.metaKind) : row.text || ' '}</div>
    // 增删由语义色与左侧竖条表达。
    : <div key={index} className={'flex w-full min-w-max items-baseline '+(row.kind === 'add' ? 'relative review-diff-line-add before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-success' : row.kind === 'remove' ? 'relative review-diff-line-remove before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-destructive' : 'text-foreground')}>
      <span style={{ width: gutter }} className="relative shrink-0 self-stretch select-none border-r border-border/60 text-right text-xs tabular-nums"><span className={'block pr-2 '+(row.kind === 'add' ? 'text-success' : row.kind === 'remove' ? 'text-destructive' : 'text-tertiary')}>{displayLine(row) ? n(displayLine(row)!, { useGrouping: false }) : ''}</span></span>
      <code className="shrink-0 whitespace-pre pl-2 pr-4">{mergeSegments(words.get(index) ?? [{ text: row.text || ' ', changed: false }], syntax?.[index] ?? [{ text: row.text, className: '' }]).map((segment, part) => <span key={part} className={segment.className+' '+(segment.changed ? row.kind === 'add' ? 'review-diff-word-add' : 'review-diff-word-remove' : '')}>{segment.text}</span>)}</code>
    </div>)}</div></div>
}

/**
 * 悬停预览里一个文件的对比：挂载即预览打开时才向宿主读两侧内容，
 * 不改动对话框的预览与读取状态；记录里已知二进制或超限时不等内容直接提示。
 */
export function TurnFileDiff({ summary, index }: { summary: TurnChangeSummary; index: number }) {
  const application = useApplication(), file = summary.files[index]
  // undefined 表示读取中，null 表示读不到。
  const [contents, setContents] = useState<TurnFileContents | null>()
  useEffect(() => {
    let active = true
    setContents(undefined)
    application.content.turnFileContents(summary, index).then(value => { if (active) setContents(value) }, () => { if (active) setContents(null) })
    return () => { active = false }
  }, [application, summary, index])
  if (!file) return null
  const notice = diffNotice(file, contents)
  if (notice) return <DiffNotice notice={notice} />
  if (contents === undefined) return <DiffLoading />
  const texts = contents ? turnFileTexts(contents) : null
  // 外层预览框负责纵向滚动，这里只留横向滚动，避免两层纵向滚动条。
  return texts?.kind === 'text' ? <FileDiff path={file.path} before={texts.before ?? ''} after={texts.after ?? ''} scrollClassName="overflow-x-auto" /> : null
}

/** 临时文件 Dialog 只对原始文本换算源码行，不从 Markdown 预览猜行号。 */
function FileText({ path, text, sessionId, escape }: { path: string; text: string; sessionId?: string; escape: MutableRefObject<((event: KeyboardEvent) => void) | null> }) {
  const application = useApplication(), { t } = useCoreMessages(), host = useRef<HTMLPreElement>(null)
  const [selection, setSelection] = useState<{ startLine: number; endLine: number; content: string; left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    // Dialog 的捕获监听先于正文；经它的公开回调先关闭文件浮标，下一次 Esc 才关预览。
    const key = (event: KeyboardEvent) => {
      if (selection && sessionId && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); setSelection(null) }
    }
    escape.current = key
    return () => { if (escape.current === key) escape.current = null }
  }, [escape, selection, sessionId])
  function capture() {
    const selected = window.getSelection(), root = host.current
    if (!root || !selected?.rangeCount || selected.isCollapsed) { setSelection(null); return }
    const range = selected.getRangeAt(0)
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) { setSelection(null); return }
    const prefix = document.createRange(); prefix.selectNodeContents(root); prefix.setEnd(range.startContainer, range.startOffset)
    const start = prefix.toString().length, content = range.toString()
    if (!content.trim()) { setSelection(null); return }
    const rect = range.getBoundingClientRect(), bounds = root.getBoundingClientRect()
    setSelection({ content, startLine: text.slice(0, start).split('\n').length, endLine: text.slice(0, start + content.length - (content.endsWith('\n') ? 1 : 0)).split('\n').length, left: Math.max(0, Math.min(rect.left - bounds.left, bounds.width - 100)), top: rect.top - bounds.top - 36 })
  }
  return <div className="relative"><pre ref={host} onPointerUp={capture} onKeyUp={event => { if (event.key !== 'Escape') capture() }} onScroll={() => setSelection(null)} className="max-h-[70dvh] overflow-auto whitespace-pre text-chat-code">{text}</pre>{selection && sessionId && <div data-file-quote-menu className="absolute z-10 rounded-md border border-border bg-popover p-0.5 shadow-[var(--popover-shadow)]" style={{ left: selection.left, top: selection.top }} onPointerDown={event => event.preventDefault()}><Button size="sm" variant="ghost" onClick={() => {
    application.composer.addReference(sessionId, createFileLinesReference({ path, content: selection.content, startLine: selection.startLine, endLine: selection.endLine }))
    setSelection(null); window.getSelection()?.removeAllRanges(); application.content.close()
  }}>{t('chat.quote.reply')}</Button></div>}</div>
}
