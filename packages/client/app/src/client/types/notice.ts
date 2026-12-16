export type NoticeType = "success" | "error";
export type NoticeDismissReason =
  | "timeout"
  | "close"
  | "action"
  | "replaced"
  | "scopeDisposed";
export interface NoticeAction {
  label: string;
  onClick: () => void;
}
export interface NoticeOptions {
  /** 带可点击词的完整 i18n 句子；操作依次使用 action1 / action2 富文本插槽。 */
  messageKey?: string;
  actions?: NoticeAction[];
  durationMs?: number;
  onDismiss?: (reason: NoticeDismissReason) => void;
  /** 页面模式：位于顶栏下方、按内容撑宽，供设置子页与弹窗等使用。 */
  page?: boolean;
}
/** 已显示的通知：创建选项（时长由调度使用，不保留）加上标识、正文与关闭入口。 */
export interface Notice extends Omit<NoticeOptions, "durationMs"> {
  id: number;
  type: NoticeType;
  message: string;
  dismiss: (reason?: NoticeDismissReason) => void;
}
