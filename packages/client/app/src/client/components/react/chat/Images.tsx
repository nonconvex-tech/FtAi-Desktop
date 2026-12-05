import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { IconMinus, IconPlus, IconDownload, IconChevronLeft, IconChevronRight, IconLoader2, IconPhoto, IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { browserScreenshotAttachment } from '@/lib/chat-browser-activity'
import { chatImageDrag } from '@/lib/chat-image-drag'
import type { TrajectoryImage } from '@/lib/tool-image'
import { Button, Dialog, DialogClose, DialogOpenMark, DialogPrimitive, DialogTrigger, EscapeLayer, HoverCard, HoverCardContent, HoverCardTrigger, IconButton, usePortalContainer } from '@ftai/design-system'

export interface MessageImageInput {
  id?: string
  source?: string
  path?: string
  attachment?: { sessionId: string; attachmentId: string }
  name: string
  downloadable?: boolean
  downloadName?: string
}
const INLINE_IMAGE_CLASS = 'block h-auto max-h-(--transcript-tool-result-max-height) max-w-full'
/** 缩略图的图片卡外框，草稿与已发送消息的图片附件同一套。 */
const THUMBNAIL_FRAME_CLASS = 'rounded-xl border border-border/70 bg-background/80 shadow-xs aspect-square shrink-0 overflow-hidden bg-muted/40'
/** 单行右侧最多并排展示的轨迹缩略图数量，超出在第 4 张叠显示 +N，灯箱画廊保留全部图片。 */
export const MAX_TRAJECTORY_THUMBS = 4
/** 悬停预览的出现延迟：划过缩略图条时不连闪，停下来看才浮出。 */
const PEEK_OPEN_DELAY = 300

/** 图片只来自本机/宿主附件或 data URL；模型给的网络地址不会作为 img.src 发请求。 */
export function MessageImage({ source, path, attachment, name, thumbnail = false, compact = false, hideMissing = false, gallery, index = 0, openLabel, title: lightboxTitle, downloadable = true, downloadName, dragPath, onUnavailable, draggable = true, buttonClassName, imageClassName = INLINE_IMAGE_CLASS, badge, peek = false }: MessageImageInput & { thumbnail?: boolean; compact?: boolean; hideMissing?: boolean; gallery?: readonly MessageImageInput[]; index?: number; openLabel?: string; title?: string; downloadable?: boolean; downloadName?: string; dragPath?: string; onUnavailable?(): void; draggable?: boolean; buttonClassName?: string; imageClassName?: string; badge?: string; /** 悬停时在上方浮出放大的预览卡（只给轨迹里的小缩略图用）。 */ peek?: boolean }) {
  const application = useApplication(), { t, n } = useCoreMessages(), container = usePortalContainer()
  const direct = !attachment && !path && source?.startsWith('data:image/') ? source : undefined
  const [url, setUrl] = useState<string | undefined>(direct), [failed, setFailed] = useState(false), [resolved, setResolved] = useState(Boolean(direct)), [downloading, setDownloading] = useState(false), [open, setOpen] = useState(false), [activeIndex, setActiveIndex] = useState(index), [shown, setShown] = useState<{ index: number; url?: string }>()
  const [zoom, setZoom] = useState(1), [natural, setNatural] = useState({ width: 0, height: 0 }), [viewport, setViewport] = useState<HTMLDivElement | null>(null), [viewportSize, setViewportSize] = useState({ width: 0, height: 0 }), [panning, setPanning] = useState(false)
  // 悬停预览只认指针：Radix HoverCard 聚焦也会打开，关灯箱后焦点回到缩略图时不该弹出预览。
  const [peeking, setPeeking] = useState(false), hovering = useRef(false)
  const live = useRef(false), dragId = useRef<string | null>(null), panStart = useRef({ pointerId: -1, clientX: 0, clientY: 0, scrollLeft: 0, scrollTop: 0 }), scroll = useRef<'center' | { x: number; y: number } | null>(null), stage = useRef<HTMLDivElement | null>(null), backdropGesture = useRef({ active: false, backdrop: false, startX: 0, startY: 0, moved: false })
  const count = gallery?.length ?? 1, selected = gallery?.[activeIndex]
  async function resolve(value: MessageImageInput) {
    const host = value.attachment ?? (value.source ? browserScreenshotAttachment(value.source) ?? undefined : undefined)
    return host ? application.content.readAttachment(host.sessionId, host.attachmentId) : value.path ? application.content.readImage(value.path) : value.source?.startsWith('data:image/') ? value.source : undefined
  }
  useEffect(() => {
    if (!attachment && !path && source?.startsWith('data:image/')) {
      setUrl(source); setFailed(false); setResolved(true)
      return () => { chatImageDrag.end(dragId.current); dragId.current = null }
    }
    let active = true; setUrl(undefined); setFailed(false); setResolved(false)
    void resolve({ source, path, attachment, name }).then(value => { if (active) { setUrl(value); setResolved(true) } })
    return () => { active = false; chatImageDrag.end(dragId.current); dragId.current = null }
  }, [source, path, attachment?.sessionId, attachment?.attachmentId, application])
  useEffect(() => {
    if (!open || !selected || activeIndex === index) return
    let active = true
    void resolve(selected).then(value => { if (active) setShown({ index: activeIndex, url: value }) })
    return () => { active = false }
  }, [open, activeIndex, selected?.source, selected?.path, selected?.attachment?.sessionId, selected?.attachment?.attachmentId, index])
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  // 视口尺寸决定适配比例；灯箱关闭时视口卸载，观察随之解除。
  useEffect(() => {
    if (!viewport) return
    const update = () => setViewportSize({ width: viewport.clientWidth, height: viewport.clientHeight })
    const observer = new ResizeObserver(update)
    observer.observe(viewport); update()
    return () => observer.disconnect()
  }, [viewport])
  // 百分比相对原图：适配比例只缩不放（上限 1），四周给视口留 16px；缩放后按记下的视口中心回滚。
  const fit = natural.width && natural.height && viewportSize.width && viewportSize.height ? Math.min(1, Math.max(0.01, (viewportSize.width - 32) / natural.width), Math.max(0.01, (viewportSize.height - 32) / natural.height)) : 1
  const scale = fit * zoom, percent = Math.round(scale * 100)
  const canPan = natural.width * scale + 32 > viewportSize.width + 1 || natural.height * scale + 32 > viewportSize.height + 1
  useLayoutEffect(() => {
    const target = scroll.current
    if (!viewport || !target) return
    scroll.current = null
    if (target === 'center') { viewport.scrollLeft = Math.max(0, (viewport.scrollWidth - viewport.clientWidth) / 2); viewport.scrollTop = Math.max(0, (viewport.scrollHeight - viewport.clientHeight) / 2) }
    else { viewport.scrollLeft = target.x * viewport.scrollWidth - viewport.clientWidth / 2; viewport.scrollTop = target.y * viewport.scrollHeight - viewport.clientHeight / 2 }
  }, [viewport, zoom, natural])
  function setAbsoluteScale(next: number) {
    scroll.current = viewport ? { x: (viewport.scrollLeft + viewport.clientWidth / 2) / Math.max(1, viewport.scrollWidth), y: (viewport.scrollTop + viewport.clientHeight / 2) / Math.max(1, viewport.scrollHeight) } : { x: 0.5, y: 0.5 }
    setZoom(Math.min(400, Math.max(10, next * 100)) / 100 / fit)
  }
  // 换图（含翻页）回到适配比例，不保留上一张的缩放与平移。
  function show(next: number) { if (next < 0 || next >= count || next === activeIndex) return; panStart.current.pointerId = -1; setNatural({ width: 0, height: 0 }); setZoom(1); setPanning(false); setActiveIndex(next) }
  function startPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (!viewport || !canPan || event.button !== 0) return
    event.preventDefault()
    panStart.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop }
    setPanning(true)
    viewport.setPointerCapture?.(event.pointerId)
  }
  function movePan(event: ReactPointerEvent<HTMLDivElement>) {
    const start = panStart.current
    if (!viewport || start.pointerId < 0 || event.pointerId !== start.pointerId) return
    event.preventDefault()
    viewport.scrollLeft = start.scrollLeft - (event.clientX - start.clientX); viewport.scrollTop = start.scrollTop - (event.clientY - start.clientY)
  }
  function stopPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (panStart.current.pointerId < 0 || event.pointerId !== panStart.current.pointerId) return
    panStart.current.pointerId = -1; setPanning(false)
    if (viewport?.hasPointerCapture?.(event.pointerId)) viewport.releasePointerCapture?.(event.pointerId)
  }
  if (!url || failed) {
    // 模型给出的网络图只作为待确认的链接，不进入 img.src；与 Markdown 图片的外链门禁一致。
    if (source && /^https?:\/\//i.test(source)) {
      const open = (event: MouseEvent<HTMLAnchorElement>) => { if (event.button !== 0 && event.button !== 1) return; event.preventDefault(); event.stopPropagation(); void application.content.requestLink(source, undefined, undefined, () => live.current) }
      return <a href="#" data-resource-href={source} className="markdown-image-remote text-link underline" title={source} onClick={open} onAuxClick={open}>{t('chat.image.link', { alt: name })}</a>
    }
    if (thumbnail) return <span className={'flex items-center justify-center text-muted-foreground '+THUMBNAIL_FRAME_CLASS+' '+(compact ? 'size-[54px]' : 'size-20')} title={name}><IconPhoto className="size-6" aria-hidden="true" /><span className="sr-only">{t('chat.image.unavailable', { alt: name })}</span></span>
    if (source && /^https?:/i.test(source)) return <Button size="md" variant="link" onClick={() => void application.content.requestLink(source)}>{t('chat.image.link', { alt: name })}</Button>
    return resolved && !hideMissing ? <p className="text-xs text-muted-foreground">{t('chat.image.unavailable', { alt: name })}</p> : null
  }
  const image = activeIndex === index ? url : shown?.index === activeIndex ? shown.url : undefined, missing = activeIndex !== index && shown?.index === activeIndex && !shown.url
  // 说明文字：画廊里取那一张的名字，单张图沿用调用方给的标题。灯箱写翻到的那张，悬停预览写缩略图自己那张。
  const captionAt = (at: number) => gallery?.[at]?.name ?? (lightboxTitle || name)
  const imageName = selected?.name ?? name, canDownload = selected?.downloadable ?? downloadable, targetDownloadName = selected?.downloadName ?? downloadName ?? imageName
  const triggerClass = buttonClassName ?? (thumbnail ? 'hover:bg-accent/80 '+THUMBNAIL_FRAME_CLASS+' '+(compact ? 'size-[54px]' : 'size-20') : 'w-fit overflow-hidden rounded-surface-inner border border-border/60')
  function isBackdropTarget(target: EventTarget | null, dialog: EventTarget) {
    return target === dialog || (stage.current !== null && target === stage.current)
  }
  function closeLightbox() {
    backdropGesture.current.active = false
    panStart.current.pointerId = -1
    setPanning(false)
    setOpen(false)
  }
  function download() {
    if (!image || downloading) return
    setDownloading(true)
    void application.content.downloadImage(image, targetDownloadName).catch(() => { if (live.current) application.foundation.notices.showNotice('error', t('chat.attachments.downloadFailed')) }).finally(() => { if (live.current) setDownloading(false) })
  }
  // 点开的是灯箱，指针用放大镜（对齐 Claude Code）。
  const trigger = <DialogTrigger asChild><button type="button" className={'image-zoom-in soft-ring max-w-full focus-visible:soft-ring-active '+triggerClass} aria-label={openLabel ?? t('chat.sendFile.openImage')}
    onPointerEnter={() => { hovering.current = true }} onPointerLeave={() => { hovering.current = false }}
    onClick={() => { setPeeking(false); setNatural({ width: 0, height: 0 }); setZoom(1); setActiveIndex(index) }}>
    <img key={url} src={url} alt={name} onError={() => { setFailed(true); onUnavailable?.() }} className={thumbnail ? 'size-full object-contain' : imageClassName} draggable={draggable} onDragStart={draggable ? event => { setPeeking(false); dragId.current = chatImageDrag.start(event.nativeEvent, path || dragPath ? { kind: 'path', path: path ?? dragPath! } : { kind: 'dataUrl', dataUrl: url }) } : undefined} onDragEnd={draggable ? () => { chatImageDrag.end(dragId.current); dragId.current = null } : undefined} />
    {badge && <span className="transcript-thumb-more" aria-hidden="true">{badge}</span>}
  </button></DialogTrigger>
  return <Dialog open={open} onOpenChange={value => { if (!value) closeLightbox(); else setOpen(true) }}>
    {peek ? <HoverCard open={peeking && !open} onOpenChange={value => setPeeking(value && hovering.current)} openDelay={PEEK_OPEN_DELAY} closeDelay={0}>
      <HoverCardTrigger asChild>{trigger}</HoverCardTrigger>
      {/* 预览只给看，不接指针：划到相邻缩略图时不会被卡片挡住，也不会因移进卡片而停留。 */}
      <HoverCardContent side="top" align="end" className="image-peek pointer-events-none w-(--image-peek-width) p-0">
        <img src={url} alt="" draggable={false} className="image-peek-image" />
        <p className="image-peek-caption">{captionAt(index)}</p>
      </HoverCardContent>
    </HoverCard> : trigger}
    {/* 覆盖整个内容区的全屏灯箱（对齐 Claude Code：深色遮罩、圆角图片、底栏说明与页码）：适配显示、缩放、
        放大后拖拽平移、多图翻页；点击图片与控件以外的空白遮罩关闭。
        设计系统的对话框是居中卡片，灯箱用 Radix 原语自拼：深色遮罩、无外壳、无右上角关闭键，进出场只淡入淡出；
        Esc 交还（EscapeLayer）、打开登记（DialogOpenMark）与挂载点照设计系统的对话框接上。 */}
    <EscapeLayer>{layer => <DialogPrimitive.Portal container={container}>
    <DialogPrimitive.Overlay className="fixed inset-0 z-(--z-overlay) bg-(--lightbox-backdrop) data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out" />
    <DialogPrimitive.Content {...layer} aria-describedby={undefined} className="window-no-drag-clip fixed inset-0 z-(--z-overlay) outline-none data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out" onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault(); show(activeIndex + (event.key === 'ArrowLeft' ? -1 : 1))
    }} onPointerDown={event => {
      if (event.button !== 0) return
      backdropGesture.current = { active: true, backdrop: isBackdropTarget(event.target, event.currentTarget), startX: event.clientX, startY: event.clientY, moved: false }
    }} onPointerMove={event => {
      const gesture = backdropGesture.current
      if (!gesture.active || gesture.moved) return
      const dx = event.clientX - gesture.startX, dy = event.clientY - gesture.startY
      if (dx * dx + dy * dy > 16) gesture.moved = true
    }} onPointerCancel={() => { backdropGesture.current.active = false }} onClick={event => {
      const { active, backdrop, moved } = backdropGesture.current
      backdropGesture.current.active = false
      if (event.button !== 0) return
      if (active) {
        if (!backdrop || moved) return
        if (event.target !== viewport && !isBackdropTarget(event.target, event.currentTarget)) return
        event.stopPropagation(); closeLightbox(); return
      }
      if (isBackdropTarget(event.target, event.currentTarget)) { event.stopPropagation(); closeLightbox() }
    }}>
      <DialogOpenMark />
      <div className="absolute right-4 top-3 z-20 flex gap-1">
        {canDownload && <IconButton size="lg" variant="ghost" className="lightbox-control" disabled={downloading} label={t('common.lightbox.download')} onClick={download} icon={downloading ? <IconLoader2 className="animate-spin" aria-hidden="true" /> : <IconDownload aria-hidden="true" />} />}
        <DialogClose asChild><IconButton size="lg" variant="ghost" className="lightbox-control" label={t('common.close')} icon={<IconX aria-hidden="true" />} /></DialogClose>
      </div>
      <div ref={setViewport} data-pan={canPan ? panning ? 'active' : 'ready' : undefined} className={'lightbox-viewport absolute inset-x-0 bottom-14 top-14 overflow-auto overscroll-contain '+(canPan ? panning ? 'select-none touch-none' : 'touch-none' : '')} onPointerDown={startPan} onPointerMove={movePan} onPointerUp={stopPan} onPointerCancel={stopPan} onLostPointerCapture={stopPan}>
        <div ref={stage} data-lightbox-backdrop="" className="grid min-h-full min-w-full place-items-center p-4">
          {image ? <img key={activeIndex} src={image} alt={imageName} draggable={false} className="lightbox-image max-w-none object-contain" style={{ width: `${natural.width * scale}px`, height: `${natural.height * scale}px` }} onLoad={event => { scroll.current = 'center'; setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }) }} onDragStart={event => event.preventDefault()} />
            : missing && <p className="lightbox-caption">{t('chat.image.unavailableNoAlt')}</p>}
        </div>
      </div>
      {/* 底栏三列：左说明、中页码（多张时）、右缩放。底栏本身不接指针，空白处的点击落到遮罩上照常关闭。 */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 grid h-14 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4 px-4">
        <DialogPrimitive.Title className="lightbox-caption truncate">{captionAt(activeIndex)}</DialogPrimitive.Title>
        {count > 1 ? <div className="pointer-events-auto flex items-center gap-1">
          <IconButton size="sm" variant="ghost" className="lightbox-control" disabled={activeIndex <= 0} label={t('common.lightbox.previousImage')} onClick={() => show(activeIndex - 1)} icon={<IconChevronLeft aria-hidden="true" />} />
          <span className="lightbox-caption px-1 tabular-nums">{t('common.lightbox.position', { index: n(activeIndex + 1), count: n(count) })}</span>
          <IconButton size="sm" variant="ghost" className="lightbox-control" disabled={activeIndex >= count - 1} label={t('common.lightbox.nextImage')} onClick={() => show(activeIndex + 1)} icon={<IconChevronRight aria-hidden="true" />} />
        </div> : <span />}
        <div className="pointer-events-auto flex items-center justify-self-end">
          <IconButton size="sm" variant="ghost" className="lightbox-control" disabled={percent <= 10} label={t('common.lightbox.zoomOut')} onClick={() => setAbsoluteScale(Math.min(400, Math.max(10, percent - 25)) / 100)} icon={<IconMinus aria-hidden="true" />} />
          <Button size="md" variant="ghost" className="lightbox-control min-w-14 px-2 tabular-nums" aria-label={t('common.lightbox.resetZoom')} onClick={() => setAbsoluteScale(fit)}>{n(percent / 100, { style: 'percent' })}</Button>
          <IconButton size="sm" variant="ghost" className="lightbox-control" disabled={percent >= 400} label={t('common.lightbox.zoomIn')} onClick={() => setAbsoluteScale(Math.min(400, Math.max(10, percent + 25)) / 100)} icon={<IconPlus aria-hidden="true" />} />
        </div>
      </div>
    </DialogPrimitive.Content>
    </DialogPrimitive.Portal>}</EscapeLayer>
  </Dialog>
}

/**
 * 轨迹行右侧的图片缩略图条：多张图片横向并排（最多 4 张，超出在第 4 张叠显示 +N），
 * 宿主附件或本机图片未读到、已清理时不占位；点击缩略图直接打开全屏灯箱画廊，不展开所在轨迹行。
 */
export function TrajectoryThumbnails({ items }: { items: readonly TrajectoryImage[] }) {
  const application = useApplication(), { t, n } = useCoreMessages()
  const [resolved, setResolved] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set())
  const keys = items.map(item => item.key).join('\n')
  useEffect(() => {
    const pending = items.filter(item => !item.source?.startsWith('data:image/'))
    if (!pending.length) return
    let active = true
    void Promise.all(pending.map(async item => {
      const url = item.attachment
        ? await application.content.readAttachment(item.attachment.sessionId, item.attachment.attachmentId)
        : item.path
          ? await application.content.readImage(item.path)
          : undefined
      return [item.key, url] as const
    })).then(entries => {
      if (!active) return
      setResolved(previous => {
        const next = new Map(previous)
        let changed = false
        for (const [key, url] of entries) {
          if (url && next.get(key) !== url) { next.set(key, url); changed = true }
          else if (!url && next.has(key)) { next.delete(key); changed = true }
        }
        return changed ? next : previous
      })
    })
    return () => { active = false }
  }, [application, keys])
  const available = useMemo(() => items.flatMap(item => {
    if (broken.has(item.key)) return []
    const url = item.source?.startsWith('data:image/') ? item.source : resolved.get(item.key)
    return url ? [{ item, url }] : []
  }), [items, resolved, broken])
  const gallery = useMemo<MessageImageInput[]>(() => available.map(({ item, url }) => ({
    id: item.key,
    source: url,
    name: item.kind === 'screenshot'
      ? t('chat.browserScreenshot.alt')
      : item.label ? t('chat.tool.imagePreviewAlt', { name: item.label }) : t('chat.tool.resultImageAlt'),
    downloadable: item.kind === 'screenshot',
    downloadName: item.kind === 'screenshot' ? 'screenshot' : undefined,
  })), [available, t])
  if (!available.length) return null
  const shown = available.slice(0, MAX_TRAJECTORY_THUMBS), extra = available.length - shown.length
  return <div className="transcript-thumbs" data-trajectory-thumbs="">
    {shown.map(({ item }, index) => {
      const meta = gallery[index]!
      return <MessageImage
        key={item.key}
        source={meta.source}
        dragPath={item.path}
        name={meta.name}
        title={meta.name}
        openLabel={item.kind === 'screenshot' ? t('chat.browserScreenshot.open') : t('chat.tool.openResultImage')}
        downloadable={meta.downloadable}
        downloadName={meta.downloadName}
        gallery={gallery}
        index={index}
        hideMissing
        onUnavailable={() => setBroken(previous => previous.has(item.key) ? previous : new Set([...previous, item.key]))}
        buttonClassName="transcript-thumb"
        peek
        imageClassName="transcript-thumb-image"
        badge={index === shown.length - 1 && extra > 0 ? `+${n(extra)}` : undefined}
      />
    })}
  </div>
}

/** 一次工具调用返回的全部图片：读取期间一行提示，读不到的合并成一条错误，其余组成同一个灯箱画廊（不提供下载）。 */
export function ToolResultImages({ images }: { images: readonly { sessionId: string; attachmentId: string }[] }) {
  const application = useApplication(), { t } = useCoreMessages(), [urls, setUrls] = useState<readonly (string | undefined)[] | null>(null)
  useEffect(() => {
    // 切换调用或收起时作废旧读取，迟到的附件不会混进下一张卡片。
    let active = true; setUrls(null)
    void Promise.all(images.map(image => application.content.readAttachment(image.sessionId, image.attachmentId))).then(value => { if (active) setUrls(value) })
    return () => { active = false }
  }, [application, images])
  const name = t('chat.tool.resultImageAlt')
  const gallery = useMemo(() => urls ? images.flatMap((image, index) => urls[index] ? [{ id: `${image.sessionId}:${image.attachmentId}:${index}`, attachment: image, name }] : []) : [], [images, urls, name])
  return <div className="transcript-tool-results">
    {!urls && <p className="transcript-detail-empty">{t('chat.tool.loadingImagePreview')}</p>}
    {gallery.map((image, index) => <MessageImage key={image.id} attachment={image.attachment} name={name} title={name} openLabel={t('chat.tool.openResultImage')} gallery={gallery} index={index} downloadable={false} imageClassName="transcript-tool-result-image" />)}
    {urls?.some(url => !url) && <p className="transcript-detail-error">{t('chat.tool.imagePreviewUnavailable')}</p>}
  </div>
}
