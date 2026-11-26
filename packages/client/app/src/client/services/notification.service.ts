import {
  notificationIpc,
  type NativeNotificationOptions,
  type NotificationClickedPayload,
} from "@shared/ipc/notification";
import { windowIpc } from "@shared/ipc/window";
import { translate } from "@/i18n";
import { call, hasDesktopBridge, subscribe } from "@/lib/ipc";

export interface AppNotificationOptions {
  /** 通知主标题 */
  title: string;
  /** 通知正文内容 */
  body?: string;
  /** 副标题（macOS 原生支持） */
  subtitle?: string;
  /** 是否静音通知 */
  silent?: boolean;
  /** 自定义图标路径 */
  icon?: string;
  /** 紧急程度级别 */
  urgency?: "normal" | "critical" | "low";
  /**
   * 是否仅在应用处于后台（无焦点/最小化）时才发出系统通知。
   * 默认为 true，避免用户正在前台交互时产生不必要的系统级弹窗打扰。
   */
  onlyWhenBackground?: boolean;
  /** 通知所属会话；带上后点击通知会定位到该会话，而不只是唤起窗口 */
  sessionId?: string;
  /** 插件通知的标识，与 sessionId 只给一个；点击后经 onClicked 原样回传 */
  tag?: string;
}

export interface TurnCompletedNotificationParams {
  /** 产生本次回合的会话 id */
  sessionId?: string;
  /** 对话会话标题（作为系统通知的 Title） */
  sessionTitle?: string;
  /** Agent 输出的正文内容（作为系统通知的 Body） */
  content?: string;
}

export interface ApprovalRequiredNotificationParams {
  /** 等待审批的会话 id */
  sessionId?: string;
  /** 对话会话标题（作为系统通知的 Title） */
  sessionTitle?: string;
  /** 审批动作名称或描述（作为系统通知的 Body） */
  actionTitle?: string;
}

export interface AutomationCompletedNotificationParams {
  /** 自动化任务名称 */
  name: string;
  /** 运行终态状态 */
  status: "completed" | "failed";
  /** 定时任务投递到的会话；点击通知时定位到它 */
  sessionId?: string;
  /** 给了时点击回传它而不是会话（由调用方决定去哪），两者只交给原生通知一个。 */
  tag?: string;
}

export interface NotificationService {
  /** 检查当前环境是否支持系统原生桌面通知（供设置页与环境探测使用） */
  isSupported(): Promise<boolean>;
  /** 检测当前应用窗口是否具有前台用户焦点 */
  isWindowFocused(): boolean;
  /**
   * 发送系统原生通知。
   * 当指定 onlyWhenBackground 为 true 且窗口当前处于前台焦点时，会自动静默跳过。
   */
  show(options: AppNotificationOptions): Promise<boolean>;
  /** Agent 长任务/回合执行完毕通知（Title 为对话标题，Body 为 Agent 输出正文） */
  notifyTurnCompleted(params: TurnCompletedNotificationParams): Promise<boolean>;
  /** 人工审批与敏感操作确认请求通知 */
  notifyApprovalRequired(params: ApprovalRequiredNotificationParams): Promise<boolean>;
  /** 自动化任务执行完成或失败通知（严格遵守前台防打扰，前台交给应用内 Toast） */
  notifyAutomationCompleted(params: AutomationCompletedNotificationParams): Promise<boolean>;
  /** 订阅带 tag 或 sessionId 的通知被点击事件；非桌面环境返回空操作的取消函数 */
  onClicked(callback: (payload: NotificationClickedPayload) => void): () => void;
}

/** 会话标题为空时用中性的「对话」兜底，避免标题模板拼出「【已完成】任务已完成」这类语义重复。 */
function sessionSubject(sessionTitle?: string): string {
  return sessionTitle?.trim() || translate("systemNotifications.defaultSessionSubject");
}

function truncateText(text?: string, maxLength = 300): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength)}…`;
}

/**
 * 默认系统通知服务实现。
 *
 * 设计意图：
 * 1. 统一封装 Electron 原生通知调用，处理平台可用性检查与优雅降级；
 * 2. 具备智能防打扰过滤：默认在前台活跃时不弹系统通知，仅在窗口失焦/后台时提醒（前台由 AppShell 的应用内 Toast 呈现）；
 * 3. 严格遵循通知内容规范：Title 为「类型前缀 + 对话/会话标题」，Body 展示 Agent 输出的正文内容。
 *    类型前缀（已完成/待审批/失败）由 i18n 标题模板统一携带，让用户一眼区分通知类型与来源，
 *    因为系统通知区仅凭会话标题无法辨认是 FtAi 发出的哪类提醒。
 */
export class DefaultNotificationService implements NotificationService {
  async isSupported(): Promise<boolean> {
    if (!hasDesktopBridge()) return false;
    try {
      return await call(notificationIpc.isSupported);
    } catch {
      return false;
    }
  }

  isWindowFocused(): boolean {
    if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
      return document.hasFocus();
    }
    return false;
  }

  async show(options: AppNotificationOptions): Promise<boolean> {
    // 智能防打扰：如果配置了仅后台提醒且当前窗口处于前台活跃状态，则不弹出系统通知
    const onlyWhenBackground = options.onlyWhenBackground ?? true;
    if (onlyWhenBackground) {
      // macOS 隐藏窗口后 Chromium 可能保留页面焦点；桌面通知以现有原生窗口状态为准。
      const focused = hasDesktopBridge()
        ? await call(windowIpc.isFocused).catch(() => true)
        : this.isWindowFocused();
      if (focused) return false;
    }

    // 检查当前环境是否支持系统原生通知
    if (!(await this.isSupported())) {
      return false;
    }

    try {
      const nativeOptions: NativeNotificationOptions = {
        title: options.title,
        body: options.body,
        subtitle: options.subtitle,
        silent: options.silent,
        icon: options.icon,
        urgency: options.urgency,
        sessionId: options.sessionId,
        tag: options.tag,
      };
      return await call(notificationIpc.show, nativeOptions);
    } catch {
      return false;
    }
  }

  async notifyTurnCompleted(params: TurnCompletedNotificationParams): Promise<boolean> {
    const title = translate("systemNotifications.turnCompletedTitle", { subject: sessionSubject(params.sessionTitle) });
    const body = truncateText(params.content) || translate("systemNotifications.turnCompletedDefaultBody");
    return this.show({
      title,
      body,
      urgency: "normal",
      onlyWhenBackground: true,
      sessionId: params.sessionId,
    });
  }

  async notifyApprovalRequired(params: ApprovalRequiredNotificationParams): Promise<boolean> {
    const title = translate("systemNotifications.approvalRequiredTitle", { subject: sessionSubject(params.sessionTitle) });
    const body = params.actionTitle?.trim() || translate("systemNotifications.approvalRequiredDefaultBody");
    return this.show({
      title,
      body,
      urgency: "critical",
      onlyWhenBackground: true,
      sessionId: params.sessionId,
    });
  }

  async notifyAutomationCompleted(params: AutomationCompletedNotificationParams): Promise<boolean> {
    const isSuccess = params.status === "completed";
    const title = isSuccess
      ? translate("systemNotifications.automationSuccessTitle", { name: params.name })
      : translate("systemNotifications.automationFailedTitle", { name: params.name });
    const body = isSuccess
      ? translate("systemNotifications.automationSuccessBody", { name: params.name })
      : translate("systemNotifications.automationFailedBody", { name: params.name });

    return this.show({
      title,
      body,
      urgency: isSuccess ? "normal" : "critical",
      onlyWhenBackground: true, // 遵循前台防打扰机制：前台由 AppShell 应用内 Toast 消费展示，失焦后台时才弹操作系统通知
      ...(params.tag ? { tag: params.tag } : { sessionId: params.sessionId }),
    });
  }

  onClicked(callback: (payload: NotificationClickedPayload) => void): () => void {
    return subscribe(notificationIpc.clicked, callback);
  }
}

export const notificationService = new DefaultNotificationService();
