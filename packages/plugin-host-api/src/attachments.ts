/**
 * 附件（0.12 的 `ctx.attachments`，0.12 的 `attachment` 包）：把图片存进宿主的附件存储，引用可以放进工具结果与
 * 模型请求。名字、引用的字段与错误码照 0.12；引用的形状由扩展点表生成（`ImageRef`、`FileRef`）。用户从本机附上的文件不进附件存储，
 * 消息里是它的原路径（`LocalFileRef`），两种合起来是 `UserFile`。
 * @module
 */
import type { FileRef, FileUpload, ImageAttachmentLimits, ImageMediaType, ImageRef, ImageRequestTarget, ImageUpload, RequestImageVersion, UserFile } from './generated.ts'

/** 0.12 的名字：存下的一张图片（会话日志里也是这个形状），缩小过的带 `originalDimensions`。 */
export type ImageAttachmentRef = ImageRef

/** 0.12 的名字：存下的一个文件。 */
export type FileAttachmentRef = FileRef

export interface SaveImageAttachment {
  readonly data: Uint8Array
  readonly mediaType: ImageMediaType
  readonly name?: string
}

/** 0.12 的名字：base64 编码的图片。只认规范的 base64，`name` 不当路径解释。 */
export type EncodedImageAttachment = ImageUpload

/** 0.12 的名字：base64 编码的文件。只认规范的 base64，空文件可以。 */
export type EncodedFileAttachment = FileUpload

export interface SaveFileAttachment {
  readonly data: Uint8Array
  readonly name?: string
}

export interface SaveFileStreamAttachment {
  /** 文件的字节，按顺序。 */
  readonly data: AsyncIterable<Uint8Array>
  /** 中止时暂存的内容删除，不留下半个附件。 */
  readonly signal?: AbortSignal
  readonly name?: string
}

/** 提示词内容的一块：文本，或待准入的 base64 图片。 */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: ImageMediaType; readonly data: string; readonly name?: string }

/** 待准入的提示词内容：文本、base64 图片，或已有的文件引用（原样带过）。 */
export type AttachmentAdmissionPart = PromptContentPart | { readonly type: 'file'; readonly attachment: UserFile }

/** 准入之后的提示词内容：附件都换成了引用。 */
export type AdmittedPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file'; readonly attachment: UserFile }

/** 读出的图片：字节已经与引用核对过。 */
export interface StoredImageAttachment {
  readonly ref: ImageAttachmentRef
  readonly data: Uint8Array
}

/** 图片的请求版本（0.12 的 `RequestImageAttachment`）。 */
export interface RequestImageAttachment extends Omit<RequestImageVersion, 'data'> {
  readonly data: Uint8Array
  readonly depth: 'uchar'
  readonly space: 'srgb'
}

export const IMAGE_ADMISSION_ERROR_CODES = [
  'TOO_MANY_IMAGES', 'IMAGES_TOO_LARGE', 'UNSUPPORTED_IMAGE_TYPE', 'INVALID_IMAGE_BASE64', 'INVALID_IMAGE', 'IMAGE_TYPE_MISMATCH',
  'IMAGE_TOO_LARGE', 'IMAGE_TOO_MANY_PIXELS', 'IMAGE_DIMENSION_TOO_LARGE',
] as const

export const ATTACHMENT_ERROR_CODES = [
  ...IMAGE_ADMISSION_ERROR_CODES,
  'INVALID_FILE_BASE64', 'INVALID_ATTACHMENT_REF', 'ATTACHMENT_CORRUPT', 'ATTACHMENT_WRITE_FAILED', 'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_READ_FAILED', 'ATTACHMENT_PROJECTION_UNSUPPORTED', 'ATTACHMENT_FILES_UNSUPPORTED',
] as const

/** 图片准入的错误码：图片本身不合要求（个数、大小、格式、像素、边长）。 */
export type ImageAdmissionErrorCode = typeof IMAGE_ADMISSION_ERROR_CODES[number]
export type AttachmentErrorCode = typeof ATTACHMENT_ERROR_CODES[number]

/** 附件存储的失败（同 0.12）：错误码与 0.12 原文的说明。 */
export class AttachmentError extends Error {
  constructor(message: string, readonly code: AttachmentErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AttachmentError'
  }
}

export function isAttachmentError(error: unknown): error is AttachmentError {
  return error instanceof AttachmentError
}

/** 图片本身不合要求：调用方可以把说明交给模型，换一句替代的文字（同 0.12）。 */
export function isImageAdmissionError(error: unknown): error is AttachmentError & { readonly code: ImageAdmissionErrorCode } {
  return isAttachmentError(error) && (IMAGE_ADMISSION_ERROR_CODES as readonly string[]).includes(error.code)
}

export interface AttachmentStoreService {
  /** 图片准入的上限（同步）：这个服务提供时从宿主读的一份快照。宿主里是常量，这个服务在的期间不变。 */
  readonly imageLimits: ImageAttachmentLimits
  /**
   * 只校验一张图片，不存：准入与规范化同 `saveImage`。
   * @throws AttachmentError
   */
  validateImage(input: SaveImageAttachment): Promise<void>
  /**
   * 存一批图片：先整批检查个数、总大小与格式，再逐张准入与规范化，全部通过才写入。
   * @returns 与输入同序的引用。
   * @throws AttachmentError
   */
  saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]>
  /**
   * 准入一条提示词：图片按 `saveImages` 整批准入、换成引用，文本与文件引用原样。没有图片时不碰存储。
   * @returns 与输入同序。
   * @throws AttachmentError
   */
  admitPromptContent(content: readonly AttachmentAdmissionPart[]): Promise<AdmittedPromptContentPart[]>
  /**
   * 存一个 base64 编码的文件（`saveFile` 的另一种写法）。
   * @throws AttachmentError 不是规范的 base64 时 `INVALID_FILE_BASE64`。
   */
  admitEncodedFile(input: EncodedFileAttachment): Promise<FileAttachmentRef>
  /**
   * 存一张图片，不做整批的检查。
   * @throws AttachmentError
   */
  saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef>
  /**
   * 读出一张图片并核对：摘要、格式、尺寸与字节数都与引用一致。
   * @throws AttachmentError
   */
  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>
  /**
   * 图片在宿主上的绝对路径，不读对象。形状有变：0.12 是同步的。
   * @throws AttachmentError 引用不对时 `INVALID_ATTACHMENT_REF`。
   */
  imageHostPath(ref: ImageAttachmentRef): Promise<string>
  /**
   * 原样存下一个文件，不限大小。
   * @throws AttachmentError
   */
  saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef>
  /**
   * 分块存下一个文件，不限大小，内容不会整份留在内存里。每块最多 64 KiB 地发给宿主（大块拆开），宿主写不过来时等着。
   * 中止、失败、两块之间超过 5 分钟没有新块或插件进程退出时暂存的内容删除，不留下半个附件。
   * @throws AttachmentError 超时报 `ATTACHMENT_WRITE_FAILED`；中止时抛 `signal.reason`。
   */
  saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef>
  /**
   * 分块读存下的文件，每块最多 64 KiB，一块向宿主要一次。边读边算摘要，读到结尾与引用不符时迭代以 `ATTACHMENT_CORRUPT` 结束：之前的
   * 块已经交出去了，调用方要到迭代正常结束才算读到了完整的文件。
   */
  readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array>
  /**
   * 文件在宿主上的绝对路径（以文件名结尾），不读对象。形状有变：0.12 是同步的。
   * @throws AttachmentError 引用不对时 `INVALID_ATTACHMENT_REF`。
   */
  fileHostPath(ref: FileAttachmentRef): Promise<string>
  /**
   * 一张图片按 `target` 的请求版本：目标比原图大时保持原图，字节目标达不到时取质量阶梯里最小的。同样的目标读缓存。
   * @throws AttachmentError
   */
  readImageRequest(ref: ImageAttachmentRef, target: ImageRequestTarget, signal?: AbortSignal): Promise<RequestImageAttachment>
}
