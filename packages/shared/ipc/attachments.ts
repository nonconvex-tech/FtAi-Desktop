import { defineInvoke, type IpcContractGroup } from "./contract";

export type AttachmentPathKind = "file" | "directory" | "unavailable";

/** 拖入/选择的本地路径探测结果；目录与不可读路径不会成为附件，只计数提示。 */
export interface AttachmentPathInfo {
  path: string;
  /** 解析符号链接后的真实路径；不可读时缺省。 */
  canonicalPath?: string;
  name: string;
  size?: number;
  kind: AttachmentPathKind;
}

export interface AttachmentDownloadResult {
  /** 实际落盘的文件名；与下载目录已有文件重名时会追加序号。 */
  fileName: string;
}

/**
 * 聊天附件：路径探测与另存到下载目录（发送时由宿主读取附件，见宿主插件 sessions）。
 * 预期失败以 `attachment_*` / `image_download_*` / `image_temp_*` 错误码返回，调用方只做降级或通用提示。
 */
export const attachmentsIpc = {
  pathsInspect: defineInvoke<{ paths: string[] }, AttachmentPathInfo[]>("ftai_attachment_paths_inspect"),
  imageDownload: defineInvoke<{ path: string }, AttachmentDownloadResult>("ftai_attachment_image_download"),
  /** Agent 截图等内联图片没有磁盘路径，按 data URL 解码落盘。 */
  imageDataUrlDownload: defineInvoke<{ dataUrl: string; fileName: string }, AttachmentDownloadResult>(
    "ftai_image_data_url_download",
  ),
  /**
   * 对话里的截图拖进输入框：data: 图片按内容哈希落成系统临时目录下的文件，返回绝对路径，
   * 之后与本地文件一样走附件管道；同一张图得到同一路径，重复由附件去重识别。
   */
  imageDataUrlSaveTemp: defineInvoke<{ dataUrl: string }, { path: string }>("ftai_image_data_url_save_temp"),
} as const satisfies IpcContractGroup;
