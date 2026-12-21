/**
 * 发送失败在对话里的样子：附件相关的有界面文案，即宿主插件暂存附件时的错误（`ftai-sessions/*`）与宿主接收提示词时对
 * 图片的检查（`session/attachment-invalid`）；远程会话的设备没连上（断开或等就绪超时）说「设备没连上」，原文只进日志，
 * 不带设备编号；其余按说不清来源的失败显示，原文进技术详情。
 */
import { DEVICE_NOT_CONNECTED, knownError, chatErrorOf, type ChatErrorInfo } from "@/lib/chat-error";
import { RustHostError } from "./rust-client";

/** 换算成整数 MB，文案里显示上限用。 */
function megabytes(bytes: number): number {
  return Math.floor(bytes / (1024 * 1024));
}

interface AttachmentErrorDetails {
  name?: string;
  limitBytes?: number;
  reason?: string;
  image?: { name?: string | null; declared?: string | null; detected?: string | null };
}

function imageFormat(type: string | null | undefined): string | undefined {
  switch (type) {
    case "image/png": return "PNG";
    case "image/jpeg": return "JPEG";
    case "image/gif": return "GIF";
    case "image/webp": return "WebP";
  }
}

/** 图片在发送前被拒，不是模型回复失败。旧宿主只有原因码，不能据此推断文件格式或断言原图损坏。 */
function imageError({ reason, image }: AttachmentErrorDetails): ChatErrorInfo | undefined {
  const failed = (key: string, params?: Record<string, string>): ChatErrorInfo => ({
    type: "known", title: "chat.attachments.imageSendFailed", key, ...(params && { params }),
  });
  const format = imageFormat(image?.detected);
  switch (reason) {
    case "UNSUPPORTED_IMAGE_TYPE":
      return failed("chat.attachments.imageUnsupported");
    case "IMAGE_TYPE_MISMATCH": {
      const declared = imageFormat(image?.declared);
      return declared && format
        ? failed("chat.attachments.imageFormatMismatch", { declared, format })
        : failed("chat.attachments.imageTypeMismatch");
    }
    case "INVALID_IMAGE":
      if (!image?.name) return failed("chat.attachments.imageInvalid");
      return format
        ? failed("chat.attachments.imageDecodeFailed", { name: image.name, format })
        : failed("chat.attachments.imageUnrecognized", { name: image.name });
    case "INVALID_IMAGE_BASE64":
      return failed("chat.attachments.imageDataInvalid");
    default:
      return undefined;
  }
}

/** 附件相关的失败对应的文案；不是这几种时为 undefined。 */
function attachmentError(error: RustHostError): ChatErrorInfo | undefined {
  const details = (error.details ?? {}) as AttachmentErrorDetails;
  switch (error.code) {
    case "ftai-sessions/attachment-unreadable":
      return knownError("chat.attachments.unreadable", { name: details.name ?? "" });
    case "ftai-sessions/image-too-large":
      return knownError("chat.attachments.imageTooLarge", { name: details.name ?? "", limit: megabytes(details.limitBytes ?? 0) });
    case "ftai-sessions/files-too-large":
      return knownError("chat.attachments.filesTooLarge", { limit: megabytes(details.limitBytes ?? 0) });
    case "ftai-remote-control/file-too-large":
      return knownError("chat.attachments.remoteFileTooLarge", { name: details.name ?? "", limit: megabytes(details.limitBytes ?? 0) });
    case "ftai-remote-control/attachment-transfer-failed":
      return knownError("chat.attachments.remoteTransferFailed");
    case "session/attachment-invalid":
      switch (details.reason) {
        case "TOO_MANY_IMAGES":
          return knownError("chat.attachments.tooManyImages");
        case "IMAGES_TOO_LARGE":
        case "IMAGE_TOO_LARGE":
        case "IMAGE_TOO_MANY_PIXELS":
        case "IMAGE_DIMENSION_TOO_LARGE":
          return knownError("chat.attachments.imagesTooLarge");
        default:
          return imageError(details);
      }
    default:
      return undefined;
  }
}

/** 远程设备没连上的错误码（services/rust/remote-devices.ts 与 rust-client.ts 给的）。 */
const DEVICE_GONE = new Set(["disconnected", "device-timeout"]);

/** 远程会话（`device` 是它所在的设备）因设备没连上而失败时的错误；别的失败为 undefined。 */
export function deviceNotConnected(error: unknown, device: string | undefined): ChatErrorInfo | undefined {
  if (device === undefined || !(error instanceof RustHostError) || !DEVICE_GONE.has(error.code)) return undefined;
  console.warn("[send] the remote device is not connected:", error.message);
  return { type: "known", key: "chat.error.message.deviceNotConnected", code: DEVICE_NOT_CONNECTED, title: "chat.error.title.deviceNotConnected" };
}

/** `device` 是会话所在的远程设备，本机会话不给。 */
export function sendErrorInfo(error: unknown, device?: string): ChatErrorInfo {
  return deviceNotConnected(error, device) ?? (error instanceof RustHostError ? attachmentError(error) : undefined) ?? chatErrorOf(error);
}
