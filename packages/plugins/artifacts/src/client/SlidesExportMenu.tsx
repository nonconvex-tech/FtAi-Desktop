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
import { exportArtifactPdf, saveArtifactHtml } from '@ftai/plugin-sdk-internal/app'
import { IconCode, IconDownload, IconFileTypePdf, IconLoader2 } from '@tabler/icons-react'
import type { SlideAspect } from '../types.ts'
import type { ArtifactsClientBridge } from './remote-store.ts'

export interface SlidesExportMenuProps {
  readonly artifactId: string
  readonly title: string
  readonly aspect: SlideAspect
  readonly disabled?: boolean
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
  readonly logger: AppLogger
}

/** 顶栏导出菜单：支持高保真 PDF（Electron 无头打印）与单文件离线 HTML。 */
export function SlidesExportMenu({
  artifactId,
  title,
  aspect,
  disabled,
  bridge,
  messages: scope,
  logger,
}: SlidesExportMenuProps) {
  const { t } = useMessages(scope)
  const { showNotice } = useShellNotice()
  const [busy, setBusy] = useState<'pdf' | 'html' | null>(null)

  const handleExportPdf = async () => {
    if (busy) return
    setBusy('pdf')
    try {
      const result = await exportArtifactPdf({ artifactId, title, aspect })
      if (!result.canceled) {
        showNotice('success', t('export.pdfSuccess'))
      }
    } catch (error) {
      logger.warn('export PDF failed', { artifactId, error })
      showNotice('error', t('export.failed'))
    } finally {
      setBusy(null)
    }
  }

  const handleExportHtml = async () => {
    if (busy) return
    setBusy('html')
    try {
      const exported = await bridge.exportStandaloneHtml(artifactId)
      const result = await saveArtifactHtml({ title: exported.title, html: exported.html })
      if (!result.canceled) {
        showNotice('success', t('export.htmlSuccess'))
      }
    } catch (error) {
      logger.warn('export standalone HTML failed', { artifactId, error })
      showNotice('error', t('export.failed'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="xs"
          disabled={disabled || busy !== null}
          className="gap-1.5"
          aria-label={t('toolbar.export')}
        >
          {busy !== null ? (
            <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <IconDownload className="size-3.5" aria-hidden="true" />
          )}
          <span>{busy !== null ? t('export.exporting') : t('toolbar.export')}</span>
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
            void handleExportHtml()
          }}
        >
          <IconCode className="mr-2 size-4 text-muted-foreground" aria-hidden="true" />
          <span>{t('export.html')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
