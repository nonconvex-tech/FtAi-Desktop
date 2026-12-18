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

  async copyImage(url) {
    const blob = await (await fetch(url)).blob()
    await writeImageBlob(blob)
  },
}

async function writeImageBlob(blob: Blob) {
  const write = (png: Blob) => navigator.clipboard.write([new ClipboardItem({ "image/png": png })])
  // 渲染进程剪贴板只保证支持 image/png；WebP/GIF/SVG 等先经画布转成 PNG 再写入。
  // 原图就是 PNG 时直接写入，个别 PNG 过不了剪贴板校验再退回画布重编码。
  if (blob.type === "image/png") {
    try { await write(blob); return } catch { /* 走下方画布重编码 */ }
  }
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("image_decode_failed")
    const canvas = document.createElement("canvas")
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext("2d")
    if (!context) throw new Error("image_canvas_unavailable")
    context.drawImage(image, 0, 0)
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("image_encode_failed")), "image/png")
    })
    await write(png)
  } finally {
    URL.revokeObjectURL(url)
  }
}
