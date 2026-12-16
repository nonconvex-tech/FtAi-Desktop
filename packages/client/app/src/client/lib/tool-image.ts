import type { ChatItem } from '@/types'
import { browserScreenshotAttachment, isBrowserScreenshotItem, isBrowserScreenshotSource } from './chat-browser-activity'
import { isSubAgentToolCall, taskItemStatus } from './chat-task'
import { resolveFileReference } from './local-file-reference'
import { displayFilePath } from './path-display'
import { isSendFileItem } from './send-file-display'
import { asRecord } from './tool-display-title'

/**
 * 执行轨迹右侧缩略图的数据描述。
 *
 * 合并行（活动组头、浏览器子组头）按 `key` 去重：例如模型先 `browser_screenshot`
 * 再对落盘截图调用 `read_image`，两边指向同一个宿主图片附件 ID，合并行只展示一张缩略图。
 */
export interface TrajectoryImage {
  key: string
  source?: string
  path?: string
  attachment?: { sessionId: string; attachmentId: string }
  kind: 'screenshot' | 'toolImage'
  /** 读取图片文件时的展示路径，用于无障碍文本与灯箱标题。 */
  label?: string
}

function fileArgument(item: ChatItem): string | undefined {
  if (item.type !== 'toolCall') return undefined
  const args = asRecord(item.arguments)
  if (!args) return undefined
  const { file_path: filePath, path } = args
  const value = typeof filePath === 'string' && filePath ? filePath : path
  return typeof value === 'string' && value ? value : undefined
}

const attachmentKey = (attachment: { sessionId: string; attachmentId: string }) =>
  `attachment:${attachment.sessionId}:${attachment.attachmentId}`
const dataKey = (imageUrl: string) => `data:${imageUrl}`

/** 旧 read 记录未保存结果图片时才按路径预览；宿主附件优先，避免原文件已变更或重复读取。 */
export function legacyReadImagePath(item: ChatItem, cwd?: string): string | null {
  if (item.type !== 'toolCall' || item.tool !== 'read' || item.status === 'failed' || item.resultImages?.length) return null
  const args = asRecord(item.arguments)
  if (!args || args.type !== 'image' || typeof args.path !== 'string') return null
  const resolved = resolveFileReference(args.path, cwd)
  return resolved?.kind === 'local' ? resolved.path : null
}

/**
 * 提取单步工具调用产出的轨迹缩略图（图片读取、浏览器截图、内联图片结果）。
 *
 * 仅处理已完成的过程工具：`send_file` 属于正文交付卡片，失败或进行中的调用尚未产生可靠图片，
 * 远程 `http(s):` 地址一律排除以免渲染进程外发请求。
 */
export function toolTrajectoryImages(item: ChatItem, cwd?: string): TrajectoryImage[] {
  if (isSendFileItem(item) || isSubAgentToolCall(item) || taskItemStatus(item) !== 'completed') return []
  if (item.type === 'toolCall') {
    const rawPath = fileArgument(item)
    const label = rawPath ? displayFilePath(rawPath, { cwd }) : undefined
    if (item.resultImages?.length) {
      return item.resultImages.map(image => ({
        key: attachmentKey(image),
        attachment: image,
        kind: 'toolImage',
        ...(label ? { label } : {}),
      }))
    }
    const localPath = legacyReadImagePath(item, cwd)
    return localPath ? [{ key: `path:${localPath}`, path: localPath, kind: 'toolImage', label: displayFilePath(localPath, { cwd }) }] : []
  }
  if (item.type === 'dynamicToolCall') {
    const screenshot = isBrowserScreenshotItem(item)
    return (item.contentItems ?? []).flatMap((content): TrajectoryImage[] => {
      if (content.type !== 'inputImage') return []
      if (screenshot) {
        if (!isBrowserScreenshotSource(content.imageUrl)) return []
        const attachment = browserScreenshotAttachment(content.imageUrl)
        return [attachment
          ? { key: attachmentKey(attachment), source: content.imageUrl, attachment, kind: 'screenshot' }
          : { key: dataKey(content.imageUrl), source: content.imageUrl, kind: 'screenshot' }]
      }
      return content.imageUrl.startsWith('data:image/')
        ? [{ key: dataKey(content.imageUrl), source: content.imageUrl, kind: 'toolImage' }]
        : []
    })
  }
  return []
}

/** 按 `key` 保序去重，供活动组头与浏览器子组头汇总缩略图。 */
export function dedupeTrajectoryImages(images: readonly TrajectoryImage[]): TrajectoryImage[] {
  const seen = new Set<string>()
  const out: TrajectoryImage[] = []
  for (const image of images) {
    if (seen.has(image.key)) continue
    seen.add(image.key)
    out.push(image)
  }
  return out
}
