import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {releaseChromeGroup} from '@/services/chrome-group-release'
import {browserExternalService} from '@/services/browser-external.service'
// 收尾调用跟随最后一次 setEnabled 告诉主进程的值（关着时不发），这里先开着
beforeEach(async()=>{
  vi.stubGlobal('window',{electronAPI:{invoke:vi.fn(async()=>({ok:true,data:null})),on:vi.fn(()=>()=>{})}})
  await browserExternalService.setEnabled({enabled:true})
})
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals()})
describe("releaseChromeGroup", () => {
  it("通知扩展收掉这个对话的分组", async () => {
    const closeGroup = vi.spyOn(browserExternalService, "closeGroup").mockResolvedValue({ ok: true, data: { closed: 1, released: 0 } });
    releaseChromeGroup("session-1");
    await vi.waitFor(() => expect(closeGroup).toHaveBeenCalledExactlyOnceWith({ conversationId: "session-1" }));
  });

  it.each([
    ["返回失败", () => Promise.resolve({ ok: false, error: { code: "browser_disconnected" } })],
    ["直接抛错", () => Promise.reject(new Error("ipc down"))],
  ] as const)("Chrome 没连着（%s）：不抛出、不重试、不记下来补做", async (_label, outcome) => {
    vi.useFakeTimers();
    try {
      const closeGroup = vi.spyOn(browserExternalService, "closeGroup").mockImplementation(outcome as never);
      expect(() => releaseChromeGroup("session-1")).not.toThrow();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(closeGroup).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
