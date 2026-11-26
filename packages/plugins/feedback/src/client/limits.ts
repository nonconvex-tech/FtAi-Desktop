/**
 * 选图时先拦下的上限，与服务端一致：单张图片 5 MiB、一条反馈至多 10 张、只收这四种格式。
 * 宿主上传前按同样的上限再查一遍（界面一半不能在运行时引用宿主一半，所以各写一份）。
 * @module @ftai/plugin-feedback/client/limits
 */
import type { FeedbackImageType } from '../types.ts'

export const FEEDBACK_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const FEEDBACK_MAX_IMAGES = 10
export const FEEDBACK_IMAGE_TYPES: readonly FeedbackImageType[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
