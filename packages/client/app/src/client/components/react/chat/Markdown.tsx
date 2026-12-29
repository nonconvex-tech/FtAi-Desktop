import { memo, useEffect, useMemo, useState, useRef, type FocusEvent, type MouseEvent, type PointerEvent, type RefObject } from 'react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useApplication } from '@/composables/react/useApplication'
import { createMarkdown, type MarkdownDocument } from '@/composables/react/markdown'
import type { ResolvedInlineSkill } from '@/lib/skill-gestures'
import { markdownLinkKind } from '@/lib/markdown-links'
import type { ChatLinkBrowser } from '@/stores/react/browser-settings'
import { IconBrowser, IconExternalLink, IconLink } from '@tabler/icons-react'
import { FeatureMarkdown } from '../FeatureSlot'
import { useChatFeatures } from './context'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/DropdownMenu'
import { readTable, tableHeading, type TableFileFormat } from '@/lib/table-export'
import { logger } from '@/lib/logger'
import type { ChatReference } from '@/lib/chat-reference'
import type { StockCardSnapshot } from '@/types/stock-quote'
import { StockCard } from './StockCard'
import { QuoteDetails, referenceText } from './ReferenceChips'

/**
 * 正文行情卡片的快照参数，一条消息共用一份，调用方保持引用稳定；
 * 段落标识另由 stockCardScope 传入，流式增量时各段正文的 memo 不被打破。
 * 没有 turnId 时卡片没有 id，不读快照也不采集，按实时行情显示（思考、报告等正文即如此）。
 */
export interface MarkdownStockCards {
  turnId?: string
  snapshots?: readonly StockCardSnapshot[]
  captureEnabled?: boolean
  onSnapshot?(snapshot: StockCardSnapshot): Promise<boolean>
}
/** 卡片 id：轮次、段落与本段里的序号；段落标识只留安全字符，与旧版写进会话的快照 id 一致。 */
function stockCardId(turnId: string | undefined, scope: string, cardIndex: number) {
  return turnId ? `${turnId}:${(scope || 'content').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128)}:${cardIndex}` : undefined
}

/**
 * 迟到的高亮/本机图片只属于这次文本与 cwd；改变会话、语言或卸载后丢弃。
 * stockCards 关掉时（用户消息、文件预览）```stock-card 按普通代码块显示。
 * streaming：回复还在生成，表格的复制、下载按钮隐藏（占位保留），生成结束后出现。
 */
export const Markdown = memo(function Markdown({ source, cwd, messageId, role, segment = 'body', trusted = false, className = '', stockCards = true, stockCard, stockCardScope = 'content', streaming = false, skills }: {
  source: string; cwd?: string; messageId?: string; role?: 'user' | 'assistant'; segment?: string; trusted?: boolean; className?: string
  stockCards?: boolean; stockCard?: MarkdownStockCards; stockCardScope?: string; streaming?: boolean; skills?: readonly ResolvedInlineSkill[]
}) {
  const messages = useCoreMessages(), { t } = messages, locale = messages.locale(), application = useApplication(), features = useChatFeatures()
  const renderer = useMemo(() => createMarkdown(t), [t])
  const prepared = useMemo(() => renderer.prepare(source, { cwd, allowRemoteImages: trusted, stockCards, locale, cache: !streaming, streaming, quoteLinks: role === 'assistant', skills, readImage: path => application.content.readImage(path) }), [source, cwd, trusted, stockCards, renderer, application, locale, streaming, role, skills])
  const nodes = useMarkdownNodes(prepared)
  const sourceGeneration = useRef(0), linkTooltip = useMarkdownTooltip(source, skills, quoteOf), tables = useTableActions(linkTooltip.root, streaming)
  const [linkMenu, setLinkMenu] = useState<{ link: HTMLElement; href: string; ownerId: string; left: number; top: number; keyboard: boolean } | null>(null)
  useEffect(() => { sourceGeneration.current++; return () => { sourceGeneration.current++ } }, [source, cwd, messageId])
  useEffect(() => { setLinkMenu(null) }, [cwd, messageId])
  /** 点击目标所属的会话：优先取资源标注，其次对话容器，最后是当前会话。 */
  function ownerIdOf(target: Element | null) {
    return target?.closest<HTMLElement>('[data-resource-session], [data-chat-session]')?.dataset.resourceSession ?? target?.closest<HTMLElement>('[data-chat-session]')?.dataset.chatSession ?? application.workspace.store.getState().currentSessionId ?? undefined
  }
  /** 指回引用原文的链接对应的引用；对不上时没有详情可看，点击会提示找不到。 */
  function quoteOf(link: HTMLElement) {
    const ownerId = ownerIdOf(link)
    return ownerId ? application.quoteSources.find(ownerId, link.dataset.quoteLink!) : undefined
  }
  // Markdown 也用于文件预览和能力详情。只有对话正文（含消息内的报告）使用对话偏好。
  function isMessageLink(link: HTMLElement) { return !!role || !!link.closest('[data-message-id]') }
  function openLink(href: string, ownerId: string | undefined, browser?: ChatLinkBrowser) {
    const generation = sourceGeneration.current
    void application.content.requestLink(href, cwd, ownerId, () => sourceGeneration.current === generation, browser)
  }
  function contextMenu(event: MouseEvent<HTMLDivElement>) {
    const target = event.target instanceof Element ? event.target : null
    if (!target || target.closest('[data-resource-link-ignore], [data-skill-path]')) return
    const link = target.closest<HTMLElement>('a[data-resource-href]'), href = link?.dataset.resourceHref
    if (!link || !href || !isMessageLink(link) || markdownLinkKind(href) !== 'web') return
    const ownerId = ownerIdOf(link)
    if (!ownerId) return
    event.preventDefault(); event.stopPropagation(); linkTooltip.clear()
    // 仅命中网页链接时挂载菜单，不接管正文选区的右键。流式重绘也不能把选中的地址换成新链接。
    const host = event.currentTarget.getBoundingClientRect(), keyboard = event.button !== 2
    const point = keyboard ? link.getBoundingClientRect() : null
    setLinkMenu({ link, href, ownerId, keyboard, left: (point?.left ?? event.clientX) - host.left, top: (point?.bottom ?? event.clientY) - host.top })
  }
  function click(event: MouseEvent<HTMLDivElement>) {
    const target = event.target instanceof Element ? event.target : null
    const tableAction = target?.closest<HTMLElement>('[data-table-action]')
    if (tableAction) { event.preventDefault(); event.stopPropagation(); linkTooltip.clear(); if (event.type === 'click') tables.run(tableAction, event.detail === 0); return }
    if (target?.closest('[data-resource-link-ignore]')) { event.preventDefault(); return }
    const skill = target?.closest<HTMLElement>('[data-skill-path]')
    if (skill) {
      event.preventDefault(); event.stopPropagation(); linkTooltip.clear()
      const path = skill.dataset.skillPath
      const ownerId = ownerIdOf(target)
      if (path && (event.button === 0 || event.button === 1)) void application.content.previewFile(path, ownerId)
      return
    }
    const quote = target?.closest<HTMLElement>('[data-quote-link]')
    if (quote) {
      event.preventDefault(); event.stopPropagation(); linkTooltip.clear()
      const ownerId = ownerIdOf(quote)
      if (event.button === 0 && ownerId) application.quoteSources.reveal(ownerId, quote.dataset.quoteLink!)
      return
    }
    // 图片提示 span 只提供悬停地址，点击仍属于外层链接，沿用原 resourceAnchorFromTarget 的语义。
    const link = target?.closest<HTMLElement>('a[data-resource-href]')
    if (link) {
      event.preventDefault(); event.stopPropagation(); linkTooltip.clear()
      if (event.button !== 0 && event.button !== 1) return
      // 点击时才读偏好，保存立即生效，不让历史消息订阅整个浏览器设置。
      const browser = isMessageLink(link) ? application.browserSettings?.store.getState().chatLinkBrowser : undefined
      openLink(link.dataset.resourceHref ?? '', ownerIdOf(target), browser)
    }
  }
  return <div ref={linkTooltip.root} className={`markdown-view text-selectable relative ${className}`} data-quote-message-id={messageId} data-quote-message-role={role} data-streaming={streaming || undefined} onClick={click} onAuxClick={click} onContextMenu={contextMenu} {...linkTooltip.handlers} onCopy={event => {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!event.currentTarget.contains(range.startContainer) || !event.currentTarget.contains(range.endContainer)) return
    const fragment = range.cloneContents(), mentions = fragment.querySelectorAll<HTMLElement>('[data-serialized]')
    if (!mentions.length) return
    for (const mention of mentions) mention.replaceWith(document.createTextNode(mention.dataset.serialized ?? mention.textContent ?? ''))
    event.preventDefault(); event.clipboardData.setData('text/plain', fragment.textContent ?? '')
  }}>
    {nodes.map(node => {
      if (node.type === 'stock-card') {
        const cardId = stockCardId(stockCard?.turnId, stockCardScope, node.cardIndex)
        return <StockCard key={node.key} params={node.params} snapshot={cardId ? stockCard?.snapshots?.find(snapshot => snapshot.cardId === cardId) ?? null : null} turnId={stockCard?.turnId} cardId={cardId} cardIndex={node.cardIndex} captureEnabled={stockCard?.captureEnabled} onSnapshot={stockCard?.onSnapshot} />
      }
      const html = <CodeHtml key={node.key} html={node.html} segment={messageId && segment+':'+node.key} allowRemoteImages={trusted} />
      return node.type === 'html' ? html : <FeatureMarkdown key={node.key} host={features} lang={node.lang} content={node.content} fallback={html} />
    })}
    {linkTooltip.tooltip}
    {tables.menu}
    {linkMenu && <DropdownMenu open onOpenChange={open => { if (!open) setLinkMenu(null) }}>
      <DropdownMenuTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute" style={{ left: linkMenu.left, top: linkMenu.top }} /></DropdownMenuTrigger>
      <DropdownMenuContent align="start" onCloseAutoFocus={event => {
        event.preventDefault()
        if (linkMenu.keyboard && linkMenu.link.isConnected) linkMenu.link.focus({ preventScroll: true })
      }}>
        <DropdownMenuItem onSelect={() => openLink(linkMenu.href, linkMenu.ownerId, 'system')}><IconExternalLink />{t('webOpen.openInSystem')}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openLink(linkMenu.href, linkMenu.ownerId, 'builtin')}><IconBrowser />{t('webOpen.openInBuiltIn')}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void application.content.copy(linkMenu.href).catch(() => application.foundation.notices.showNotice('error', t('shell.noticeActionFailed')))}><IconLink />{t('sidePanel.browser.contextMenu.copyLink')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>}
  </div>
})

/** 复制成功后「已复制」状态的保持时间，代码块与表格一致。 */
const COPIED_FEEDBACK_MS = 1800

function blockKindOf(html: string): string | undefined {
  if (html.startsWith('<p')) return 'p'
  if (html.startsWith('<ul') || html.startsWith('<ol')) return 'list'
  if (html.startsWith('<h4')) return 'h4'
  if (html.startsWith('<hr')) return 'hr'
  return undefined
}

const CodeHtml = memo(function CodeHtml({ html, segment, allowRemoteImages = false }: { html: string; segment?: string; allowRemoteImages?: boolean }) {
  const { t } = useCoreMessages(), application = useApplication(), [host, setHost] = useState<HTMLDivElement | null>(null)
  const tRef = useRef(t)
  tRef.current = t
  useEffect(() => {
    if (!host) return
    const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
    let active = true
    const copied = (event: Event) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-code-block-copy]') : null
      if (!target) return
      event.preventDefault(); event.stopPropagation()
      const text = target.closest('[data-code-block]')?.querySelector('code')?.textContent ?? ''
      void application.content.copy(text).then(() => {
        if (!active || !target.isConnected) return
        clearTimeout(timers.get(target)); target.classList.add('is-copied')
        timers.set(target, setTimeout(() => { timers.delete(target); target.classList.remove('is-copied') }, COPIED_FEEDBACK_MS))
      }).catch(() => application.foundation.notices.showNotice('error', tRef.current('shell.noticeActionFailed')))
    }
    host.addEventListener('click', copied)
    return () => { active = false; host.removeEventListener('click', copied); for (const timer of timers.values()) clearTimeout(timer) }
  }, [host, application])
  const innerHtml = useMemo(() => ({ __html: html }), [html])
  const blockKind = blockKindOf(html)
  const blockHan = html.startsWith('<p data-markdown-han-text="true"') ? 'true' : undefined
  return <div ref={setHost} className="markdown-html" data-block-kind={blockKind} data-block-han={blockHan} data-quote-segment-id={segment} dangerouslySetInnerHTML={innerHtml} onErrorCapture={event => {
    if (!(event.target instanceof HTMLImageElement)) return
    // 可信正文的坏图一律保留浏览器原样；模型输出里扩展名像图片、内容却不是的坏图换成与读取失败相同的占位。
    if (allowRemoteImages) return
    const alt = event.target.alt.trim(), fallback = document.createElement('span')
    fallback.className = 'markdown-image-unavailable'; fallback.textContent = alt ? tRef.current('chat.image.unavailable', { alt }) : tRef.current('chat.image.unavailableNoAlt'); event.target.replaceWith(fallback)
  }} />
})

/**
 * 插件给的正文：不解析业务代码块，不读本机图片；异步渲染代际与链接操作沿用核心资源服务。
 * 与 {@link Markdown} 不同，它不认识会话：没有引用回跳、消息锚点、行情快照与链接右键菜单。
 * streaming：正文还在生成，未写完的代码块先不高亮，表格按钮隐藏（占位保留）；tableActions：表格带复制、下载按钮。
 * onLinkClick：点链接时先问调用方，返回 true 表示已接管；正文不是在本机写的时，用它拦下指向本机文件的链接。
 */
export const PluginMarkdown = memo(function PluginMarkdown({ source, allowRemoteImages = false, streaming = false, tableActions = false, className = '', onLinkClick }: {
  source: string; allowRemoteImages?: boolean; streaming?: boolean; tableActions?: boolean; className?: string; onLinkClick?(href: string): boolean | void
}) {
  const messages = useCoreMessages(), application = useApplication(), locale = messages.locale()
  const sourceGeneration = useRef(0), linkTooltip = useMarkdownTooltip(source), tables = useTableActions(linkTooltip.root, streaming)
  useEffect(() => { sourceGeneration.current++; return () => { sourceGeneration.current++ } }, [application, source, allowRemoteImages])
  const renderer = useMemo(() => createMarkdown(messages.t), [messages.t])
  const prepared = useMemo(() => renderer.prepare(source, { allowRemoteImages, tableActions, locale, cache: !streaming, streaming, readImage: async () => undefined }), [renderer, source, allowRemoteImages, tableActions, locale, streaming])
  const nodes = useMarkdownNodes(prepared)
  function click(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0 && event.button !== 1) return
    const target = event.target instanceof Element ? event.target : null
    const tableAction = target?.closest<HTMLElement>('[data-table-action]')
    if (tableAction) { event.preventDefault(); event.stopPropagation(); linkTooltip.clear(); if (event.type === 'click') tables.run(tableAction, event.detail === 0); return }
    const link = target?.closest<HTMLElement>('a[data-resource-href]')
    if (!link) return
    event.preventDefault(); event.stopPropagation(); linkTooltip.clear()
    const href = link.dataset.resourceHref ?? ''
    if (onLinkClick?.(href) === true) return
    const generation = sourceGeneration.current
    void application.content.requestLink(href, undefined, undefined, () => sourceGeneration.current === generation)
  }
  return <div ref={linkTooltip.root} className={`markdown-view text-selectable relative ${className}`} data-streaming={streaming || undefined} onClick={click} onAuxClick={click} {...linkTooltip.handlers}>
    {nodes.map(node => node.type !== 'stock-card' && <CodeHtml key={node.key} html={node.html} allowRemoteImages={allowRemoteImages} />)}
    {linkTooltip.tooltip}
    {tables.menu}
  </div>
})

/** 公开 SDK 的 `MarkdownView`：只给契约里的参数，流式与表格操作不对第三方插件开放。 */
export const MarkdownView = memo(function MarkdownView({ source, allowRemoteImages, className }: { source: string; allowRemoteImages?: boolean; className?: string }) {
  return <PluginMarkdown source={source} allowRemoteImages={allowRemoteImages} className={className} />
})

type Anchor = { left: number; top: number; width: number; height: number }
/** 正文里元素相对根节点（relative）的位置，用来放与它同位同尺寸的隐形锚点。 */
function anchorOf(element: HTMLElement, host: HTMLElement): Anchor {
  const box = element.getBoundingClientRect(), base = host.getBoundingClientRect()
  return { left: box.left - base.left, top: box.top - base.top, width: box.width, height: box.height }
}

/**
 * 正文链接与表格按钮悬停或键盘聚焦时在上方浮出提示：链接显示真实地址，按钮显示 data-markdown-tooltip。
 * 它们都在 innerHTML 里，Tooltip 挂不上去：根节点（relative）里放一个与元素同位同尺寸、不接收指针的隐形锚点作为 Trigger；没有锚点时不挂 Tooltip。
 * 指回引用原文的链接显示所选文本与评论，由 quoteOf 按链接查出。
 * 取最近的 data-resource-href：图片文字嵌在外层链接里时显示图片自己的网址；批注编号等 ignore 区域主动撤下提示。
 */
function useMarkdownTooltip(source: string, skills?: readonly ResolvedInlineSkill[], quoteOf?: (link: HTMLElement) => ChatReference | undefined) {
  const root = useRef<HTMLDivElement>(null), hovered = useRef<HTMLElement | null>(null), focused = useRef<HTMLElement | null>(null), [anchor, setAnchor] = useState<Anchor & { text?: string; title?: string; desc?: string; quote?: ChatReference } | null>(null)
  function sync() {
    const element = hovered.current ?? focused.current, text = element?.dataset.resourceHref ?? element?.dataset.markdownTooltip, host = root.current
    const quote = element?.dataset.quoteLink ? quoteOf?.(element) : undefined
    if (!element || !(text || quote) || !host) { setAnchor(null); return }
    setAnchor({ text, quote, title: element.dataset.markdownTooltipTitle, desc: element.dataset.markdownTooltipDesc, ...anchorOf(element, host) })
  }
  function resolve(target: EventTarget | null) {
    const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
    return element?.closest('[data-resource-link-ignore]') ? 'ignore' : element?.closest<HTMLElement>('[data-resource-href], [data-markdown-tooltip], [data-quote-link]') ?? null
  }
  function enter(slot: typeof hovered, target: EventTarget | null) {
    const element = resolve(target)
    if (!element) return
    slot.current = element === 'ignore' ? null : element; sync()
  }
  function leave(slot: typeof hovered, related: EventTarget | null) {
    if (!slot.current || (related instanceof Node && slot.current.contains(related))) return
    slot.current = null; sync()
  }
  function clear() { hovered.current = null; focused.current = null; setAnchor(null) }
  // 正文重渲染会整块替换 innerHTML，旧锚点随之作废；没有提示时不写状态，流式增量不多出一次提交。
  useEffect(() => { if (hovered.current || focused.current) clear() }, [source, skills])
  return {
    root, clear,
    handlers: {
      onPointerOver: (event: PointerEvent<HTMLDivElement>) => enter(hovered, event.target),
      onPointerOut: (event: PointerEvent<HTMLDivElement>) => leave(hovered, event.relatedTarget),
      onFocus: (event: FocusEvent<HTMLDivElement>) => enter(focused, event.target),
      onBlur: (event: FocusEvent<HTMLDivElement>) => leave(focused, event.relatedTarget),
    },
    tooltip: anchor && <Tooltip open onOpenChange={open => { if (!open) clear() }}>
      <TooltipTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute" style={{ left: anchor.left, top: anchor.top, width: anchor.width, height: anchor.height }} /></TooltipTrigger>
      {anchor.quote ? <TooltipContent side="top" className="max-w-md whitespace-pre-wrap text-left"><QuoteDetails content={referenceText(anchor.quote)} comment={anchor.quote.comment} /></TooltipContent> : anchor.title
        ? <TooltipContent side="top" className="max-w-md text-left">
          <div className="font-medium">{anchor.title}</div>
          {anchor.desc && <div className="mt-0.5 text-muted-foreground">{anchor.desc}</div>}
          <div className="mt-0.5 break-all text-muted-foreground">{anchor.text}</div>
        </TooltipContent>
        : <TooltipContent side="top" className="max-w-80 break-all">{anchor.text}</TooltipContent>}
    </Tooltip>,
  }
}

/**
 * 表格卡片顶栏的复制与下载。按钮在 innerHTML 里，由根节点的点击委托到这里；
 * 下载菜单与悬停提示一样挂在与按钮同位的隐形锚点上，关闭后焦点还给按钮。生成中不响应（按钮也已隐藏）。
 */
function useTableActions(root: RefObject<HTMLDivElement | null>, streaming: boolean) {
  const { t } = useCoreMessages(), application = useApplication(), copied = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>())
  const [menu, setMenu] = useState<Anchor & { button: HTMLElement; keyboard: boolean } | null>(null)
  useEffect(() => () => { for (const timer of copied.current.values()) clearTimeout(timer) }, [])
  const failed = () => application.foundation.notices.showNotice('error', t('shell.noticeActionFailed'))
  function find(button: HTMLElement) {
    const card = button.closest('[data-table-block]'), table = card?.querySelector('table')
    return card && table ? { card, table } : null
  }
  function run(button: HTMLElement, keyboard: boolean) {
    const found = find(button), host = root.current
    if (streaming || !found || !host) return
    if (button.dataset.tableAction === 'download') { setMenu({ button, keyboard, ...anchorOf(button, host) }); return }
    // 复制成功后图标换成对勾，同代码块的时长后复原；按钮已被重渲染替换时不再改它。
    void application.content.copyTable(readTable(found.table)).then(() => {
      if (!button.isConnected) return
      clearTimeout(copied.current.get(button)); button.classList.add('is-copied')
      copied.current.set(button, setTimeout(() => { copied.current.delete(button); button.classList.remove('is-copied') }, COPIED_FEEDBACK_MS))
    }).catch(failed)
  }
  function download(format: TableFileFormat) {
    const found = menu && find(menu.button)
    if (!found) return
    // 文件名的候选：表格上方的标题、表格所在会话的标题、默认名。
    const sessionId = menu.button.closest<HTMLElement>('[data-chat-session]')?.dataset.chatSession
    const sessionTitle = sessionId ? application.workspace.store.getState().sessions.get(sessionId)?.title ?? '' : ''
    void application.content.exportTable(readTable(found.table), format, [tableHeading(found.card), sessionTitle, t('chat.table.defaultFileName')]).catch(failed)
  }
  return {
    run,
    menu: menu && <DropdownMenu open onOpenChange={open => { if (!open) setMenu(null) }}>
      <DropdownMenuTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute" style={{ left: menu.left, top: menu.top, width: menu.width, height: menu.height }} /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={event => { event.preventDefault(); if (menu.button.isConnected) menu.button.focus({ preventScroll: true, focusVisible: menu.keyboard }) }}>
        <DropdownMenuItem onSelect={() => download('csv')}>{t('chat.table.downloadCsv')}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => download('xlsx')}>{t('chat.table.downloadXlsx')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  }
}

/** 普通增量直接消费派生结果；资源完成才更新 state，旧文本/卸载后的结果不能覆盖当前文档。 */
function useMarkdownNodes(document: MarkdownDocument) {
  const [resolved, setResolved] = useState<{ document: MarkdownDocument; nodes: MarkdownDocument['nodes'] } | null>(null)
  useEffect(() => {
    if (!document.resolve) return
    let active = true
    void document.resolve().then(nodes => { if (active) setResolved({ document, nodes }) }).catch(error => { if (active) logger.warn('[react:markdown] render failed', error) })
    return () => { active = false }
  }, [document])
  return resolved?.document === document ? resolved.nodes : document.nodes
}
