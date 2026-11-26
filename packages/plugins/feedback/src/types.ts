/**
 * remote 边界上的类型与上限（界面从 `@ftai/plugin-feedback/types` 引用）。
 * @module @ftai/plugin-feedback/types
 */

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap {
    /** 反馈正文为空（去首尾空白后）。 */
    'ftai-feedback/details-required': {}
    /** 反馈正文超过 32 KiB。 */
    'ftai-feedback/details-too-long': {}
    /** 会话或用户 id 超过 1 KiB。 */
    'ftai-feedback/metadata-too-long': {}
    /** 勾选了附带会话历史，但没有给会话 id。 */
    'ftai-feedback/session-required': {}
    /** 宿主上没有这个会话。 */
    'ftai-feedback/session-not-found': {}
    /** 会话日志读不出来；`message` 是技术说明。 */
    'ftai-feedback/session-read-failed': { message: string }
    /** 打包失败；`message` 是技术说明。 */
    'ftai-feedback/bundle-failed': { message: string }
    /** 未登录，或服务端不认这个令牌（401）。 */
    'ftai-feedback/signed-out': {}
    /**
     * 按业务规则拒绝；`code` 是服务端的稳定错误码（`FEEDBACK_*`），界面按它翻译。
     * 宿主自己先拦下的图片（格式、大小、张数）用同一套码。
     */
    'ftai-feedback/rejected': { code: string }
    /** 反馈接口不可达、超时、返回非 2xx 或响应不对，或发请求的账号插件不在；可以重试。 */
    'ftai-feedback/unavailable': {}
  }
}

/** 服务端只收这四种图片。 */
export type FeedbackImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

/** 一张要附上的图片。remote 的参数只能是 JSON，字节按 base64 传。 */
export interface FeedbackImage {
  /** 文件名，服务端照存。 */
  name: string
  type: FeedbackImageType
  dataBase64: string
}

/** 联系方式：用户选择留下的邮箱，不留时为 null。 */
export interface FeedbackContact {
  email: string | null
}

/**
 * 会话预览里的一条，按会话日志里的顺序。正文按预览的上限截断（`truncated`），发送的会话日志不截断。
 * - `user`：用户亲自发出的消息；`images` 是附的图片张数，会话日志里只有图片的引用，图片本身不随会话发送。
 * - `assistant`：FtAi 回复的正文，不含推理过程。
 * - `context`：FtAi 附加给模型、不是用户亲自发出的消息（运行环境、Skill 说明、提醒等）。
 * - `tool`：一次工具调用的参数与结果的文本；结果还没回来时为空串。
 */
export type FeedbackPreviewItem =
  | { kind: 'user'; text: string; images: number; truncated: boolean }
  | { kind: 'assistant' | 'context'; text: string; truncated: boolean }
  | { kind: 'tool'; name: string; input: string; output: string; truncated: boolean }

/** 「附上当前会话」会发送的内容，整理成界面能读的样子。 */
export interface FeedbackSessionPreview {
  /** 会话标题；还没有时为 null。 */
  title: string | null
  /** 会随反馈发送的会话日志大小（UTF-8 字节，打包压缩前）。 */
  bytes: number
  items: FeedbackPreviewItem[]
}

/** 提交一条反馈。日志包由宿主当场打包、上传；应用版本、平台与登录用户 id 由宿主补上，界面不传。 */
export interface FeedbackSubmitRequest {
  /** 用户写的反馈正文：去首尾空白后不能为空，按 UTF-8 至多 32 KiB（服务端另限 4000 字）。 */
  details: string
  /** 附带当前会话的历史（会话日志）；勾选时必须给 `sessionId`。 */
  includeSession: boolean
  /** 当前会话的 id，写进 feedback.md。 */
  sessionId: string | null
  contact: FeedbackContact
  /** 已上传图片的附件 id（`uploadImage` 的返回值）。 */
  imageIds: string[]
}
