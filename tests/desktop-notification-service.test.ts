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

});
