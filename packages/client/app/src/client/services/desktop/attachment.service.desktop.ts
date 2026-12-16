import { call, callResult, hasDesktopBridge } from "@/lib/ipc"
import { attachmentsIpc } from "@shared/ipc/attachments"
import { clipboardIpc } from "@shared/ipc/clipboard"
import { dialogIpc } from "@shared/ipc/dialog"
import type { ChatAttachment } from "@/types"
import type { AttachmentService } from "@/services/attachment.service"
import { attachmentKindForPath, imageMimeTypeForPath } from "@/lib/chat-attachment"
import { genId, nowMs } from "@/lib/utils"

export const attachmentServiceDesktop: AttachmentService = {
  async chooseFiles() {
    if (!hasDesktopBridge()) return []
    const res = await call(dialogIpc.showOpenDialog, { properties: ["openFile", "multiSelections"] })
    return res.canceled ? [] : res.filePaths
  },

  async readClipboardFiles() {
    if (!hasDesktopBridge()) return []
    return await call(clipboardIpc.readFiles)
  },

  async inspectPaths(paths) {
    if (!paths.length) return { attachments: [], directoryCount: 0, unavailableCount: 0 }
    const res = await callResult(attachmentsIpc.pathsInspect, { paths: [...paths] })
    // 探测失败时按「没有可用附件」处理，不打断拖放/粘贴流程
    const inspected = res.ok ? res.data : []
    const attachments: ChatAttachment[] = []
    let directoryCount = 0
    let unavailableCount = 0
    for (const item of inspected) {
      if (item.kind === "directory") {
        directoryCount += 1
        continue
      }
      if (item.kind !== "file") {
        unavailableCount += 1
        continue
      }
      const kind = attachmentKindForPath(item.path)
      attachments.push({
        id: genId("attachment-"),
        kind,
        name: item.name,
        path: item.path,
        canonicalPath: item.canonicalPath,
        size: item.size,
        mimeType: kind === "image" ? imageMimeTypeForPath(item.path) : undefined,
        createdAt: nowMs(),
      })
    }
    return { attachments, directoryCount, unavailableCount }
  },

  downloadImage(path) {
    return call(attachmentsIpc.imageDownload, { path })
  },

  downloadImageDataUrl(dataUrl, fileName) {
    return call(attachmentsIpc.imageDataUrlDownload, { dataUrl, fileName })
  },

  // 对话里的截图只有 data: 地址，交主进程落成临时文件后才能走附件管道；
  // 失败要抛出去（call 以 IpcError 抛出错误码），调用方据此提示「添加附件失败」，不能像 inspectPaths 那样静默返回空。
  async saveImageDataUrlToTemp(dataUrl) {
    const { path } = await call(attachmentsIpc.imageDataUrlSaveTemp, { dataUrl })
    return path
  },
}
