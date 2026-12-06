import { onRemoteDevice } from '@/lib/session-location'
import { useEffect, useRef, useState } from 'react'
import { IconExternalLink, IconFolderOpen } from '@tabler/icons-react'
import { MAX_FILE_VIEW_BYTES } from '@/services/file-viewer.service'
import type { SendFileDisplayFile, SendFileDisplayPayload } from '@/lib/send-file-display'
import { revealInFileManagerKey } from '@/lib/reveal-label'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { FileTypeIcon } from '../panels/FileTypeIcon'
import { MessageImage } from './Images'
import { Button } from '../ui/Button'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'

type Display = { file: SendFileDisplayFile; mode: 'missing' } | { file: SendFileDisplayFile; mode: 'image'; url: string; size: number } | { file: SendFileDisplayFile; mode: 'card'; size: number }
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path

/**
 * `ftai_app.send_file` 的对话展示：整组文件判定完再一起显示；图片内嵌并共用一个灯箱，
 * 超过读取上限或非图片显示卡片，删除的文件在原位置显示「文件已不存在」。
 */
export function SendFiles({ payload, sessionId }: { payload: SendFileDisplayPayload; sessionId?: string }) {
  const app = useApplication()
  // 远程设备上的会话发来的文件在那台设备上：只列出名字，不在本机预览、打开或定位（lib/session-location.ts）
  if (sessionId !== undefined && onRemoteDevice(app.workspace.getSession(sessionId))) return <RemoteFiles payload={payload} />
  return <LocalSendFiles payload={payload} sessionId={sessionId} />
}

/** 远程设备上的文件：只列出文件名与完整路径。 */
function RemoteFiles({ payload }: { payload: SendFileDisplayPayload }) {
  const { t } = useCoreMessages()
  return <div className="flex min-w-0 flex-col gap-1">
    {payload.caption && <p className="text-sm text-muted-foreground">{payload.caption}</p>}
    {payload.files.map((file, index) => <div key={`${index}:${file.path}`} className="flex min-w-0 items-center gap-2 text-sm" title={file.path}>
      <FileTypeIcon name={fileName(file.path)} className="size-4 shrink-0" />
      <span className="min-w-0 truncate">{fileName(file.path)}</span>
    </div>)}
    <p className="text-xs text-muted-foreground">{t('chat.sendFile.remote')}</p>
  </div>
}

function LocalSendFiles({ payload, sessionId }: { payload: SendFileDisplayPayload; sessionId?: string }) {
  const app = useApplication(), { t } = useCoreMessages(), [items, setItems] = useState<Display[] | null>(null)
  // 工具条目每次渲染都会重算 payload，只在文件清单真的变了时重新判定。
  const generation = useRef(0), files = JSON.stringify(payload.files)
  async function inspect(file: SendFileDisplayFile): Promise<Display> {
    const stat = await app.content.inspectFile(file.path).catch(() => null)
    return stat?.exists && stat.isFile && !stat.isDirectory ? { file, mode: 'card', size: stat.sizeBytes } : { file, mode: 'missing' }
  }
  useEffect(() => {
    const own = ++generation.current
    setItems(null)
    void Promise.all(payload.files.map(async (file): Promise<Display> => {
      if (file.kind !== 'image' || (file.size ?? 0) > MAX_FILE_VIEW_BYTES) return inspect(file)
      const snapshot = await app.content.readImageFile(file.path).catch(() => null)
      if (snapshot?.exists && snapshot.isFile && !snapshot.isDirectory && !snapshot.tooLarge && snapshot.base64 && snapshot.mimeType?.startsWith('image/'))
        return { file, mode: 'image', url: `data:${snapshot.mimeType};base64,${snapshot.base64}`, size: file.size ?? snapshot.sizeBytes }
      // 读取成功但不可用（非图片、目录）或已删除都直接显示缺失；只有超限才退化成卡片。
      return snapshot?.tooLarge ? inspect(file) : { file, mode: 'missing' }
    })).then(next => { if (own === generation.current) setItems(next) })
    // 换代/离页后读回的结果不再发布。
    return () => { generation.current++ }
  }, [app, files])
  /** 扩展名像图片但内容不是时只有加载失败才知道：只把这一项按磁盘现状退回卡片（或缺失），其他文件保持原状。 */
  function unavailable(index: number, file: SendFileDisplayFile) {
    const own = generation.current
    void inspect(file).then(next => { if (own === generation.current) setItems(current => current?.map((entry, at) => at === index ? next : entry) ?? current) })
  }
  const gallery = (items ?? []).flatMap((item, index) => item.mode === 'image' ? [{ id: `${index}:${item.file.path}`, source: item.url, name: t('chat.sendFile.imageAlt', { name: fileName(item.file.path) }) }] : [])
  return <div className="flex min-w-0 flex-col gap-2">
    {payload.caption && <p data-send-file-caption={payload.caption} className="text-sm text-muted-foreground">{payload.caption}</p>}
    {items?.map((item, index) => {
      const key = `${index}:${item.file.path}`
      if (item.mode === 'missing') return <p key={key} data-send-file-missing={t('chat.sendFile.missing')} className="text-xs text-muted-foreground">{t('chat.sendFile.missing')}</p>
      if (item.mode === 'image') return <div key={key} data-send-file-image={item.file.path}><MessageImage source={item.url} dragPath={item.file.path} name={t('chat.sendFile.imageAlt', { name: fileName(item.file.path) })} gallery={gallery} index={gallery.findIndex(image => image.id === key)} title={t('chat.sendFile.openImage')} downloadable={false} onUnavailable={() => unavailable(index, item.file)} /></div>
      return <FileCard key={key} path={item.file.path} size={item.size} sessionId={sessionId} />
    })}
  </div>
}

function FileCard({ path, size, sessionId }: { path: string; size: number; sessionId?: string }) {
  const app = useApplication(), shell = useOptionalShell(), { t, n } = useCoreMessages()
  const live = useRef(false), operation = useRef<object | null>(null), name = fileName(path)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  // 同一时刻只执行一个动作；按钮不置灰。
  async function act(run: () => Promise<unknown>) {
    if (!live.current || operation.current) return
    const owner = {}; operation.current = owner
    try { await run() }
    catch { if (live.current) app.foundation.notices.showNotice('error', t('shell.noticeActionFailed')) }
    finally { if (operation.current === owner) operation.current = null }
  }
  // 在右栏打开固定的文件标签；没有外壳或右栏不可用时退回内容预览。
  const open = () => { void act(async () => { if (!shell?.panels.openFile(path, sessionId)) await app.content.previewFile(path, sessionId) }) }
  const unit = size >= 1024 * 1024 ? 'MB' : size >= 1024 ? 'KB' : 'B', amount = unit === 'MB' ? size / 1024 / 1024 : unit === 'KB' ? Math.round(size / 1024) : size
  return <section data-send-file-card={path} data-send-file-size={size} className="flex cursor-pointer items-center gap-3 rounded-surface border border-border/70 bg-background px-3 py-3" onClick={open}>
    {/* 主体和系统动作并列，键盘激活子按钮不会再触发预览，避免嵌套 button。 */}
    <button type="button" className="soft-ring flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left focus-visible:soft-ring-active" onClick={event => { event.stopPropagation(); open() }}>
      <span className="flex size-9 shrink-0 items-center justify-center text-primary"><FileTypeIcon name={name} /></span>
      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-foreground">{name}</span><span className="mt-0.5 block text-xs text-muted-foreground">{t('chat.sendFile.fileSize', { size: n(amount, { maximumFractionDigits: 1 }), unit })}</span></span>
    </button>
    <div className="flex shrink-0 items-center gap-1">
      <Tooltip><TooltipTrigger asChild><Button data-send-file-action="open-system" size="icon-xs" variant="ghost" className="text-muted-foreground active:bg-accent" aria-label={t('sidePanel.tabMenu.file.openInDefault')} onClick={event => { event.stopPropagation(); void act(() => app.content.openExternalPath(path)) }}><IconExternalLink aria-hidden="true" /></Button></TooltipTrigger><TooltipContent side="top">{t('sidePanel.tabMenu.file.openInDefault')}</TooltipContent></Tooltip>
      <Tooltip><TooltipTrigger asChild><Button data-send-file-action="reveal" size="icon-xs" variant="ghost" className="text-muted-foreground active:bg-accent" aria-label={t(revealInFileManagerKey())} onClick={event => { event.stopPropagation(); void act(() => app.content.revealFile(path)) }}><IconFolderOpen aria-hidden="true" /></Button></TooltipTrigger><TooltipContent side="top">{t(revealInFileManagerKey())}</TooltipContent></Tooltip>
    </div>
  </section>
}
