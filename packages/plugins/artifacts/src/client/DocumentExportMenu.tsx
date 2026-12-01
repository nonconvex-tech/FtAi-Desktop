import { useState } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  useMessages,
  useShellNotice,
  type AppLogger,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { exportArtifactPdf, saveArtifactFile } from '@ftai/plugin-sdk-internal/app'
import {
  IconCheck,
  IconCopy,
  IconDownload,
  IconFileTypeDocx,
  IconFileTypePdf,
  IconLoader2,
  IconMarkdown,
} from '@tabler/icons-react'
import type { DocumentPaper, DocumentVisualSnapshot } from '../types.ts'
import type { ArtifactsClientBridge } from './remote-store.ts'

export interface DocumentExportMenuProps {
  readonly artifactId: string
  readonly title: string
  readonly paper: DocumentPaper
  readonly disabled?: boolean
  /** 面板极窄时仅展示图标，避免挤占标题与按钮空间。 */
  readonly compact?: boolean
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
  readonly logger: AppLogger
  /** 导出 Word 前向沙箱视图抓取实时渲染的 ECharts / Mermaid 高清 PNG 截图。 */
  readonly onCaptureVisuals: () => Promise<Record<string, DocumentVisualSnapshot>>
}

/** 文档顶栏导出控件：一键复制 Markdown + 三格式导出菜单（PDF / Word .docx / Markdown .md）。 */
export function DocumentExportMenu({
  artifactId,
  title,
  paper,
  disabled,
  compact = false,
  bridge,
  messages: scope,
  logger,
  onCaptureVisuals,
}: DocumentExportMenuProps) {
  const { t } = useMessages(scope)
  const { showNotice } = useShellNotice()
  const [busy, setBusy] = useState<'pdf' | 'docx' | 'md' | null>(null)
  const [copied, setCopied] = useState(false)

  const handleCopyMarkdown = async () => {
    try {
      const exported = await bridge.exportDocumentMarkdown(artifactId)
      await navigator.clipboard.writeText(exported.markdown)
      setCopied(true)
      showNotice('success', t('doc.copyMdSuccess'))
      window.setTimeout(() => setCopied(false), 1800)
    } catch (error) {
      logger.warn('copy document markdown failed', { artifactId, error })
      showNotice('error', t('doc.copyMdFailed'))
    }
  }

  const handleExportPdf = async () => {
    if (busy) return
    setBusy('pdf')
    try {
      const result = await exportArtifactPdf({ artifactId, title, type: 'document', paper })
      if (!result.canceled) {
        showNotice('success', t('export.pdfSuccess'))
      }
    } catch (error) {
      logger.warn('export document PDF failed', { artifactId, error })
      showNotice('error', t('export.failed'))
    } finally {
      setBusy(null)
    }
  }

  const handleExportDocx = async () => {
    if (busy) return
    setBusy('docx')
    try {
      const visuals = await onCaptureVisuals().catch(() => ({}))
      const exported = await bridge.exportDocumentDocx(artifactId, visuals)
      const result = await saveArtifactFile({
        title: exported.title,
        extension: 'docx',
        filterName: 'Word Document',
        encoding: 'base64',
        content: exported.base64,
      })
      if (!result.canceled) {
        showNotice('success', t('export.docxSuccess'))
      }
    } catch (error) {
      logger.warn('export document DOCX failed', { artifactId, error })
      showNotice('error', t('export.failed'))
    } finally {
      setBusy(null)
    }
  }

  const handleExportMarkdown = async () => {
    if (busy) return
    setBusy('md')
    try {
      const exported = await bridge.exportDocumentMarkdown(artifactId)
      const result = await saveArtifactFile({
        title: exported.title,
        extension: 'md',
        filterName: 'Markdown',
        encoding: 'utf8',
        content: exported.markdown,
      })
      if (!result.canceled) {
        showNotice('success', t('export.mdSuccess'))
      }
    } catch (error) {
      logger.warn('export document Markdown failed', { artifactId, error })
      showNotice('error', t('export.failed'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon-xs"
        disabled={disabled}
        onClick={() => void handleCopyMarkdown()}
        title={t('doc.copyMd')}
        aria-label={t('doc.copyMd')}
      >
        {copied ? (
          <IconCheck className="size-3.5 text-success" aria-hidden="true" />
        ) : (
          <IconCopy className="size-3.5" aria-hidden="true" />
        )}
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size={compact ? 'icon-xs' : 'xs'}
            disabled={disabled || busy !== null}
            className={compact ? '' : 'gap-1.5'}
            title={t('toolbar.export')}
            aria-label={t('toolbar.export')}
          >
            {busy !== null ? (
              <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <IconDownload className="size-3.5" aria-hidden="true" />
            )}
            {!compact && <span>{busy !== null ? t('export.exporting') : t('toolbar.export')}</span>}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="bottom">
          <DropdownMenuItem
            disabled={busy !== null}
            onSelect={() => {
              void handleExportPdf()
            }}
          >
            <IconFileTypePdf className="mr-2 size-4 text-muted-foreground" aria-hidden="true" />
            <span>{t('export.pdf')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={busy !== null}
            onSelect={() => {
              void handleExportDocx()
            }}
          >
            <IconFileTypeDocx className="mr-2 size-4 text-muted-foreground" aria-hidden="true" />
            <span>{t('export.docx')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={busy !== null}
            onSelect={() => {
              void handleExportMarkdown()
            }}
          >
            <IconMarkdown className="mr-2 size-4 text-muted-foreground" aria-hidden="true" />
            <span>{t('export.markdown')}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
