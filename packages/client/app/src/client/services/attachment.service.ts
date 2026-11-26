import type { ChatAttachment } from "@/types"
import type { AttachmentDownloadResult } from "@shared/ipc/attachments"

export interface AttachmentSelectionResult {
  attachments: ChatAttachment[]
  directoryCount: number
  unavailableCount: number
}

export interface AttachmentService {
  chooseFiles(): Promise<string[]>
  readClipboardFiles(): Promise<string[]>
  inspectPaths(paths: readonly string[]): Promise<AttachmentSelectionResult>
  /** 把本地附件图片另存到下载目录，返回实际落盘的文件名 */
  downloadImage(path: string): Promise<AttachmentDownloadResult>
  /** Agent 截图等内联图片没有磁盘路径，按 data URL 解码后另存到下载目录 */
  downloadImageDataUrl(dataUrl: string, fileName: string): Promise<AttachmentDownloadResult>
  /** 把 data: 图片存成临时文件，返回绝对路径；失败时抛错。 */
  saveImageDataUrlToTemp(dataUrl: string): Promise<string>
}
