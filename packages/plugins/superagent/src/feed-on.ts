/**
 * 来源开关的默认由宿主计算，界面通过 FeedView.enabled 获取。
 */
import type { Settings } from './types.ts'

/** 收件箱子来源的 id 前缀。 */
export const INBOX_PREFIX = 'inbox-'

/**
 * 来源在设置里开着。没设过的：Git 与插件注册的来源（如聊天类插件提供的）算开着，用户开了提供它的插件就能直接用；
 * 收件箱（根目录与子来源）算关着，子来源要用户打开时确认取消息的命令。
 */
export const isFeedOn = (settings: Pick<Settings, 'feeds'>, id: string) => settings.feeds[id] ?? !(id === 'inbox' || id.startsWith(INBOX_PREFIX))
