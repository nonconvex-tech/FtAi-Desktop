import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { notificationIpc } from "@shared/ipc/notification";
import { windowIpc } from "@shared/ipc/window";
import { DefaultNotificationService } from "@/services/notification.service";
import { applyLocale } from "@/i18n";

describe("DefaultNotificationService 桌面原生通知服务", () => {
  let service: DefaultNotificationService;
  let mockShow: ReturnType<typeof vi.fn>;
  let mockIsSupported: ReturnType<typeof vi.fn>;
  let mockIsFocused: ReturnType<typeof vi.fn>;
  let mockOn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockShow = vi.fn().mockResolvedValue(true);
    mockIsSupported = vi.fn().mockResolvedValue(true);
    // 默认模拟原生窗口失焦（后台状态）
    mockIsFocused = vi.fn().mockResolvedValue(false);
    mockOn = vi.fn(() => () => undefined);

    service = new DefaultNotificationService();
    // Node 环境 navigator.language 为 en-US，标题前缀断言依赖中文文案，固定语言避免环境差异
    applyLocale("zh-CN");

    // 契约桥：按通道把请求路由到各自的替身，响应包成 Result 信封
    const routes: Record<string, (payload: unknown) => Promise<unknown>> = {
      [notificationIpc.show.channel]: (payload) => mockShow(payload),
      [notificationIpc.isSupported.channel]: () => mockIsSupported(),
      [windowIpc.isFocused.channel]: () => mockIsFocused(),
    };
    (globalThis as any).window = {
      electronAPI: {
        invoke: async (channel: string, payload: unknown) => {
          try {
            return { ok: true, data: await routes[channel](payload) };
          } catch (error) {
            return { ok: false, error: { code: (error as Error).message } };
          }
        },
        on: mockOn,
      },
    };

    (globalThis as any).document = {
      hasFocus: vi.fn(() => false),
    };
  });

  afterEach(() => {
    applyLocale("system");
    vi.restoreAllMocks();
    delete (globalThis as any).window;
  });

  it("isSupported 能正确识别 Electron 原生通知能力", async () => {
    expect(await service.isSupported()).toBe(true);
    expect(mockIsSupported).toHaveBeenCalledTimes(1);

    mockIsSupported.mockResolvedValueOnce(false);
    expect(await service.isSupported()).toBe(false);
  });

  it("isWindowFocused 能够读取 document.hasFocus 状态", () => {
    expect(service.isWindowFocused()).toBe(false);

    (globalThis as any).document.hasFocus.mockReturnValue(true);
    expect(service.isWindowFocused()).toBe(true);
  });

  it("当 onlyWhenBackground 为 true 且窗口处于前台时，自动防打扰不触发系统通知", async () => {
    mockIsFocused.mockResolvedValue(true);

    const result = await service.show({
      title: "测试标题",
      body: "测试内容",
      onlyWhenBackground: true,
    });

    expect(result).toBe(false);
    expect(mockShow).not.toHaveBeenCalled();
  });

  it("当 onlyWhenBackground 为 true 且窗口处于后台时，正常下发系统通知", async () => {
    const result = await service.show({
      title: "测试标题",
      body: "测试内容",
      onlyWhenBackground: true,
    });

    expect(result).toBe(true);
    expect(mockShow).toHaveBeenCalledWith({
      title: "测试标题",
      body: "测试内容",
    });
  });

  it("原生窗口焦点优先于隐藏后残留的页面焦点，读取失败不弹通知", async () => {
    (globalThis as any).document.hasFocus.mockReturnValue(true);
    expect(await service.show({ title: "后台通知" })).toBe(true);
    mockShow.mockClear();
    mockIsFocused.mockResolvedValue(true);
    expect(await service.show({ title: "前台通知" })).toBe(false);
    mockIsFocused.mockRejectedValue(new Error("unavailable"));
    expect(await service.show({ title: "状态未知" })).toBe(false);
    expect(mockShow).not.toHaveBeenCalled();
  });

  it("非桌面环境不支持系统通知，不发起任何桌面调用", async () => {
    delete (globalThis as any).window;
    expect(await service.isSupported()).toBe(false);
    expect(await service.show({ title: "浏览器预览", onlyWhenBackground: false })).toBe(false);
    expect(mockShow).not.toHaveBeenCalled();
  });

  it("当 onlyWhenBackground 为 false 时，即使前台有焦点也正常触发系统通知", async () => {
    mockIsFocused.mockResolvedValue(true);

    const result = await service.show({
      title: "强制通知",
      body: "内容",
      onlyWhenBackground: false,
    });

    expect(result).toBe(true);
    expect(mockShow).toHaveBeenCalledTimes(1);
  });

  it("notifyTurnCompleted 的 Title 为「已完成」前缀 + 对话 title，Body 使用 Agent 输出正文", async () => {

    const result = await service.notifyTurnCompleted({
      sessionTitle: "重构登录逻辑",
      content: "已成功实现用户登录与 JWT 鉴权流程，所有单元测试通过。",
    });

    expect(result).toBe(true);
    expect(mockShow).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "【已完成】重构登录逻辑",
        body: "已成功实现用户登录与 JWT 鉴权流程，所有单元测试通过。",
        urgency: "normal",
      }),
    );
  });

  it("notifyTurnCompleted 与 notifyApprovalRequired 透传 sessionId，供点击后定位会话", async () => {

    await service.notifyTurnCompleted({ sessionId: "session-1", sessionTitle: "任务", content: "完成" });
    expect(mockShow).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "session-1" }));

    await service.notifyApprovalRequired({ sessionId: "session-2", sessionTitle: "任务" });
    expect(mockShow).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "session-2" }));
  });

  it("show 透传插件通知的 tag，供点击后找回插件的回调", async () => {
    await service.show({ title: "团队知识处理未完成", body: "正文", tag: "tag-1" });
    expect(mockShow).toHaveBeenLastCalledWith(expect.objectContaining({ tag: "tag-1" }));
  });

  it("onClicked 订阅通知点击事件；桥接缺失时返回空操作的取消函数", () => {
    const unsubscribe = vi.fn();
    mockOn.mockReturnValue(unsubscribe);
    const callback = vi.fn();

    expect(service.onClicked(callback)).toBe(unsubscribe);
    expect(mockOn).toHaveBeenCalledWith(notificationIpc.clicked.channel, expect.any(Function));
    const deliver = mockOn.mock.calls[0][1] as (payload: unknown) => void;
    deliver({ sessionId: "session-1" });
    expect(callback).toHaveBeenCalledWith({ sessionId: "session-1" });

    delete (globalThis as any).window;
    expect(() => service.onClicked(callback)()).not.toThrow();
  });

  it("notifyTurnCompleted 当正文超长时适度截断", async () => {
    const longContent = "A".repeat(400);

    const result = await service.notifyTurnCompleted({
      sessionTitle: "超长输出任务",
      content: longContent,
    });

    expect(result).toBe(true);
    expect(mockShow).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "【已完成】超长输出任务",
        body: `${"A".repeat(300)}…`,
      }),
    );
  });

  it("会话标题为空时，Title 用「对话」兜底，不与前缀语义重复", async () => {

    await service.notifyTurnCompleted({ sessionTitle: "  ", content: "done" });
    expect(mockShow).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "【已完成】对话" }),
    );

    await service.notifyApprovalRequired({});
    expect(mockShow).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "【待审批】对话", body: "请求执行操作，请前往确认" }),
    );
  });

  it("notifyApprovalRequired 能够设置 critical 紧急度，Title 为「待审批」前缀 + 会话标题", async () => {

    const result = await service.notifyApprovalRequired({
      sessionTitle: "自动化部署流程",
      actionTitle: "请求执行命令: pnpm deploy:prod",
    });

    expect(result).toBe(true);
    expect(mockShow).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "【待审批】自动化部署流程",
        body: "请求执行命令: pnpm deploy:prod",
        urgency: "critical",
      }),
    );
  });

  it("notifyAutomationCompleted 遵循前台防打扰：前台失焦时正确区分成功与失败通知，前台聚焦时静默不弹窗", async () => {
    // 1. 后台失焦状态：成功状态触发通知
    await service.notifyAutomationCompleted({
      name: "每日代码巡检",
      status: "completed",
    });

    expect(mockShow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "【已完成】每日代码巡检",
        body: expect.stringContaining("每日代码巡检"),
        urgency: "normal",
      }),
    );

    // 2. 后台失焦状态：失败状态触发 critical 通知
    await service.notifyAutomationCompleted({
      name: "定时构建任务",
      status: "failed",
    });

    expect(mockShow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "【失败】定时构建任务",
        body: expect.stringContaining("定时构建任务"),
        urgency: "critical",
      }),
    );

    // 3. 前台聚焦状态：静默跳过系统通知，交由 AppShell 应用内 Toast 呈现
    mockIsFocused.mockResolvedValue(true);
    mockShow.mockClear();
    const result = await service.notifyAutomationCompleted({
      name: "前台任务",
      status: "completed",
    });
    expect(result).toBe(false);
    expect(mockShow).not.toHaveBeenCalled();
  });
});
