/**
 * 提交失败时给用户看的文案：按宿主的稳定错误码与服务端的业务码挑文案键（相对于本插件的文案）。
 * 元数据超长、打包失败等用户处理不了的，落到通用的提交失败。
 * @module @ftai/plugin-feedback/client/errors
 */

const KEY_BY_HOST_CODE: Record<string, string> = {
  'ftai-feedback/details-required': 'errors.contentRequired',
  'ftai-feedback/details-too-long': 'errors.contentTooLong',
  'ftai-feedback/session-required': 'errors.sessionUnavailable',
  'ftai-feedback/session-not-found': 'errors.sessionUnavailable',
  'ftai-feedback/session-read-failed': 'errors.sessionUnavailable',
  'ftai-feedback/signed-out': 'errors.loginRequired',
}

/** 服务端（以及宿主先行拦下图片时）用的业务码。 */
const KEY_BY_SERVER_CODE: Record<string, string> = {
  FEEDBACK_CONTENT_REQUIRED: 'errors.contentRequired',
  FEEDBACK_CONTENT_TOO_LONG: 'errors.contentTooLong',
  FEEDBACK_CONTACT_EMAIL_INVALID: 'errors.contactEmailInvalid',
  FEEDBACK_ATTACHMENT_TYPE_INVALID: 'errors.imageTypeInvalid',
  FEEDBACK_ATTACHMENT_TOO_LARGE: 'errors.attachmentTooLarge',
  FEEDBACK_ATTACHMENT_COUNT_EXCEEDED: 'errors.imageTooMany',
  FEEDBACK_ATTACHMENT_QUOTA_EXCEEDED: 'errors.attachmentQuotaExceeded',
  FEEDBACK_ATTACHMENT_NOT_FOUND: 'errors.uploadFailed',
}

/**
 * @param code - 宿主的错误码（`ftai-feedback/*`）；不是宿主给的失败（如插件撤销）传 null。
 * @param details - 错误的附带信息；`ftai-feedback/rejected` 的 `code` 是业务码。
 * @returns 文案键。`errors.imageTooMany` 要插值张数上限。
 */
export function feedbackErrorKey(code: string | null, details: unknown): string {
  if (code === 'ftai-feedback/rejected') {
    const serverCode = typeof details === 'object' && details !== null ? (details as { code?: unknown }).code : undefined
    return (typeof serverCode === 'string' ? KEY_BY_SERVER_CODE[serverCode] : undefined) ?? 'errors.submitFailed'
  }
  return (code === null ? undefined : KEY_BY_HOST_CODE[code]) ?? 'errors.submitFailed'
}
