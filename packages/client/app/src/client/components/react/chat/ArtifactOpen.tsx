import { useRef, useState, type ReactElement } from 'react'
import { IconAppWindow, IconFile, IconFileText, IconFileSpreadsheet, IconFileTypePdf, IconFolderOpen, IconLoader2, IconMusic, IconPhoto, IconPresentation, IconVideo, IconWorldMap } from '@tabler/icons-react'
import type { GeneratedArtifactCandidate } from '@/lib/generated-artifacts'
import type { WebOpenErrorCode, WebOpenTarget } from '@/services/web-open.service'
import type { DocumentOpenErrorCode } from '@/services/document-open.service'
import { revealInFileManagerKey } from '@/lib/reveal-label'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/DropdownMenu'

/** 产物的种类图标：回复下方的产物卡与摘要卡片的「产出」共用。 */
export const ARTIFACT_ICONS = {
  website: IconWorldMap,
  word: IconFileText,
  excel: IconFileSpreadsheet,
  powerpoint: IconPresentation,
  pdf: IconFileTypePdf,
  video: IconVideo,
  audio: IconMusic,
  image: IconPhoto,
  file: IconFile,
}
// 文档通道不涉及网址；每个码都有 documentOpen.errors / webOpen.errors 下的文案，其余一律退回 openFailed。
const DOCUMENT_OPEN_ERRORS: readonly DocumentOpenErrorCode[] = ['invalidPath', 'pathNotFound', 'pathInaccessible', 'unsupportedPathType', 'targetUnavailable', 'openUnavailable', 'openFailed']
const WEB_OPEN_ERRORS: readonly WebOpenErrorCode[] = [...DOCUMENT_OPEN_ERRORS, 'invalidUrl', 'unsupportedProtocol']

/**
 * 网站与文档的「打开方式」菜单，`children` 是触发它的控件（产物卡上的按钮、摘要卡片里的一行）。首次展开才枚举候选并缓存；
 * 选中即收起，失败经 onFailed 交出文案键，由调用方决定显示在哪。只接网站与文档，其余文件由调用方在右栏的文件页打开。
 */
export function ArtifactOpenMenu({ artifact, ownerId, onOpened, onFailed, align = 'end', children }: { artifact: GeneratedArtifactCandidate; ownerId: string; onOpened(): void; onFailed(key: string): void; align?: 'start' | 'end'; children: ReactElement }) {
  const application = useApplication(), { t } = useCoreMessages()
  const [targets, setTargets] = useState<readonly WebOpenTarget[]>([]), [loading, setLoading] = useState(false), [loaded, setLoaded] = useState(false), [loadFailed, setLoadFailed] = useState(false), request = useRef(0)
  const website = artifact.kind === 'website', key = website ? 'webOpen' : 'documentOpen'
  // 菜单可反复开合，递增请求号丢弃过期结果，避免旧列表覆盖新列表。
  function load() {
    const version = ++request.current
    setLoading(true); setLoadFailed(false)
    void application.content.targets(artifact).then(value => { if (version === request.current) { setTargets(value); setLoaded(true) } })
      .catch(() => { if (version === request.current) { setTargets([]); setLoaded(false); setLoadFailed(true) } })
      .finally(() => { if (version === request.current) setLoading(false) })
  }
  function open(target: WebOpenTarget) {
    void application.content.openArtifact(artifact, target, ownerId).then(onOpened, (error: unknown) => {
      const raw = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      const code = (website ? WEB_OPEN_ERRORS : DOCUMENT_OPEN_ERRORS).find(candidate => candidate === raw) ?? 'openFailed'
      // 应用被卸载或改名后缓存列表已失效，清空后下次展开重新枚举。
      if (code === 'targetUnavailable') { setTargets([]); setLoaded(false) }
      onFailed(`${key}.errors.${code}`)
    })
  }
  // 系统定位一个不存在的文件不报错也没反应，先查一次，删掉了就交给调用方提示。
  function reveal() {
    void application.content.inspectFile(artifact.path).then(async stat => {
      if (!stat.exists) return onFailed(`${key}.errors.pathNotFound`)
      await application.content.revealFile(artifact.path)
      onOpened()
    }).catch(() => application.foundation.notices.showNotice('error', t('shell.noticeActionFailed')))
  }
  return <DropdownMenu onOpenChange={value => { if (value && !loaded && !loading) load() }}>
    <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
    <DropdownMenuContent align={align} className="w-56">
      {loading ? <DropdownMenuItem disabled><IconLoader2 className="size-4 animate-spin" aria-hidden="true" />{t(key+'.loading')}</DropdownMenuItem>
        : loadFailed ? <DropdownMenuItem onSelect={event => { event.preventDefault(); load() }}>{t(key+'.loadFailed')}</DropdownMenuItem>
        : loaded && !targets.length ? <DropdownMenuItem disabled>{t(key+'.empty')}</DropdownMenuItem>
        : targets.map(target => <DropdownMenuItem key={`${target.kind}:${target.id}`} onSelect={() => open(target)}>
          {target.icon ? <img className="size-5 shrink-0 rounded-[4px] object-contain" src={target.icon} alt="" /> : website && target.kind === 'builtInPreview' ? <IconWorldMap className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" /> : <IconAppWindow className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span className="min-w-0 truncate">{target.label}</span>
        </DropdownMenuItem>)}
      {/* 不依赖应用列表：加载中、失败或没有可用应用时都能定位文件。 */}
      <DropdownMenuSeparator />
      {/* 图标占 20px 的位与上面的应用图标对齐文字，图形本身保持菜单的 16px。 */}
      <DropdownMenuItem onSelect={reveal}><span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"><IconFolderOpen className="size-4" aria-hidden="true" /></span>{t(revealInFileManagerKey())}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}
