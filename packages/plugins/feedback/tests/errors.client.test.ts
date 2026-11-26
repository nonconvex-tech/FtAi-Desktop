/** 界面一半：提交失败时按宿主的错误码与服务端的业务码挑文案。 */
import { expect, it } from 'vitest'
import { feedbackErrorKey } from '../src/client/errors.ts'

it('宿主的错误码：正文、会话与登录各有文案，用户处理不了的落到通用文案', () => {
  expect(feedbackErrorKey('ftai-feedback/details-required', {})).toBe('errors.contentRequired')
  expect(feedbackErrorKey('ftai-feedback/details-too-long', {})).toBe('errors.contentTooLong')
  expect(feedbackErrorKey('ftai-feedback/session-not-found', {})).toBe('errors.sessionUnavailable')
  expect(feedbackErrorKey('ftai-feedback/signed-out', {})).toBe('errors.loginRequired')
  expect(feedbackErrorKey('ftai-feedback/metadata-too-long', {})).toBe('errors.submitFailed')
  expect(feedbackErrorKey('ftai-feedback/unavailable', {})).toBe('errors.submitFailed')
  expect(feedbackErrorKey(null, undefined)).toBe('errors.submitFailed')
})

it('拒绝时按业务码挑文案，不认识的码落到通用文案', () => {
  expect(feedbackErrorKey('ftai-feedback/rejected', { code: 'FEEDBACK_ATTACHMENT_COUNT_EXCEEDED' })).toBe('errors.imageTooMany')
  expect(feedbackErrorKey('ftai-feedback/rejected', { code: 'FEEDBACK_CONTACT_EMAIL_INVALID' })).toBe('errors.contactEmailInvalid')
  expect(feedbackErrorKey('ftai-feedback/rejected', { code: 'FEEDBACK_SOMETHING_NEW' })).toBe('errors.submitFailed')
  expect(feedbackErrorKey('ftai-feedback/rejected', {})).toBe('errors.submitFailed')
})
