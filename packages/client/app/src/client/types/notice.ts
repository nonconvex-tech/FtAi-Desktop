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
export interface Notice {
  id: number;
  type: NoticeType;
  message: string;
  messageKey?: string;
  actions?: NoticeAction[];
  page?: boolean;
  dismiss: (reason?: NoticeDismissReason) => void;
  onDismiss?: (reason: NoticeDismissReason) => void;
}
