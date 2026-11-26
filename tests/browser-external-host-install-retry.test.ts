import { describe, expect, it, vi } from "vitest";
import type { ExternalBrowserStatus, ExternalNativeHostStatus } from "@shared/browser/external/protocol";
import { chromeSettings as createExternalBrowserSettingsState } from "./helpers/chrome-settings";

/**
 * 设置页状态里的「重试」。
 * 只在宿主安装失败时可用；同一时间只发一次确保就绪（连点、正在装时再点都不会再装一次）；
 * 结束后重新读取状态，再次失败还能再试。安装、卸载与卸载确认整套删掉。
 */
function fixture(initial: ExternalNativeHostStatus | undefined) {
  let status: ExternalBrowserStatus = { state: "disconnected", channel: "dev", ...(initial ? { nativeHost: initial } : {}) };
  let notify: (next: ExternalBrowserStatus) => void = () => {};
  const pending: ((result: ExternalNativeHostStatus) => void)[] = [];
  const service = {
    status: vi.fn(async () => ({ ok: true, data: status })),
    subscribe: vi.fn(async (listener: typeof notify) => { notify = listener; return () => {}; }),
    // 每次调用都挂起，由测试决定什么时候、以什么结果结束；结束时同步更新主进程侧的状态
    ensureHost: vi.fn(() => new Promise((resolve) => {
      pending.push((result) => { status = { ...status, nativeHost: result }; resolve({ ok: true, data: result }); });
    })),
  };
  const model = createExternalBrowserSettingsState(service as never);
  return {
    service, model,
    push: (next: ExternalBrowserStatus) => { status = next; notify(next); },
    finish: (result: ExternalNativeHostStatus) => pending.shift()!(result),
  };
}

describe("宿主安装的「重试」", () => {
  it("失败时点「重试」调一次确保就绪；连点两次也只调一次", async () => {
    const f = fixture({ state: "failed", code: "host_install_failed" });
    await f.model.start();

    const first = f.model.retry();
    const second = f.model.retry();
    await vi.waitFor(() => expect(f.service.ensureHost).toHaveBeenCalled());
    f.finish({ state: "ready" });
    await Promise.all([first, second]);

    expect(f.service.ensureHost).toHaveBeenCalledOnce();
    f.model.dispose();
  });

  it("结束后重新读取状态：成功则显示已就绪", async () => {
    const f = fixture({ state: "failed", code: "host_binary_missing" });
    await f.model.start();
    const retry = f.model.retry();
    await vi.waitFor(() => expect(f.service.ensureHost).toHaveBeenCalled());
    f.finish({ state: "ready" });
    await retry;

    expect(f.model.store.getState().status.nativeHost).toEqual({ state: "ready" });
    f.model.dispose();
  });

  it("再次失败可以再试（上一次结束后不再拦着）", async () => {
    const f = fixture({ state: "failed", code: "host_install_failed" });
    await f.model.start();
    const firstRetry = f.model.retry();
    await vi.waitFor(() => expect(f.service.ensureHost).toHaveBeenCalledTimes(1));
    f.finish({ state: "failed", code: "host_install_failed" });
    await firstRetry;

    const secondRetry = f.model.retry();
    await vi.waitFor(() => expect(f.service.ensureHost).toHaveBeenCalledTimes(2));
    f.finish({ state: "ready" });
    await secondRetry;

    expect(f.service.ensureHost).toHaveBeenCalledTimes(2);
    expect(f.model.store.getState().status.nativeHost).toEqual({ state: "ready" });
    f.model.dispose();
  });

  it("正在安装（启动时的检查还没结束）时点「重试」：不会再装一次", async () => {
    const f = fixture({ state: "installing" });
    await f.model.start();
    await f.model.retry();
    expect(f.service.ensureHost).not.toHaveBeenCalled();

    // 推送把状态从失败改成正在装之后，同样不再发
    f.push({ state: "disconnected", channel: "dev", nativeHost: { state: "installing" } });
    await f.model.retry();
    expect(f.service.ensureHost).not.toHaveBeenCalled();
    f.model.dispose();
  });

  it("已就绪或还没开始检查时「重试」什么都不做", async () => {
    for (const initial of [{ state: "ready" } as const, undefined]) {
      const f = fixture(initial);
      await f.model.start();
      await f.model.retry();
      expect(f.service.ensureHost).not.toHaveBeenCalled();
      f.model.dispose();
    }
  });

  it("离开设置页之后不再发起重试", async () => {
    const f = fixture({ state: "failed", code: "host_install_failed" });
    await f.model.start();
    f.model.dispose();
    await f.model.retry();
    expect(f.service.ensureHost).not.toHaveBeenCalled();
  });

  it("设置页状态里不再有安装、卸载与卸载确认", () => {
    const { model } = fixture({ state: "ready" });
    for (const removed of ["install", "installing", "uninstall", "uninstalling", "uninstallConfirmation", "requestUninstall", "cancelUninstall", "confirmUninstall"]) {
      expect(model, removed).not.toHaveProperty(removed);
    }
    expect(typeof model.retry).toBe("function");
  });
});
