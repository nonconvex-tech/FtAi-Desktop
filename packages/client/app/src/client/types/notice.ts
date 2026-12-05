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
  /** 不带 messageKey 时只显示第一个操作，排在文字后面。 */
  actions?: NoticeAction[];
  durationMs?: number;
  onDismiss?: (reason: NoticeDismissReason) => void;
  /** 页面模式：提示区下移到顶栏下方，供设置子页与弹窗等使用。 */
  page?: boolean;
}
export interface Notice {
  id: number;
  type: NoticeType;
  message: string;
  messageKey?: string;
  actions?: NoticeAction[];
  page?: boolean;
  durationMs: number;
  dismiss: (reason?: NoticeDismissReason) => void;
  onDismiss?: (reason: NoticeDismissReason) => void;
}
