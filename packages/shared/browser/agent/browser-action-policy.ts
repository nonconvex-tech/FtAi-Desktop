/**
 * Agent 浏览器动作的类别。
 *
 * 系统只审批「访问这个站点」与上传（在渲染进程的权限入口里按站点做），不按动作类别
 * 或模型自报的后果弹卡；也不让路。类别只用来判断要不要登记回声：
 * 写操作发出前记下时刻，随后到达宿主的 will-navigate 算这次动作的回声；只读动作不改页面，不登记。
 */

export type BrowserActionCategory = "read" | "scroll" | "wait" | "navigate" | "interact";

/** 不碰页面状态的类别：发出前不登记回声。 */
export const BROWSER_READONLY_CATEGORIES = ["read", "scroll", "wait"] as const;
