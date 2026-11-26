import { describe, expect, it } from 'vitest';
import { shouldFocusAddressOnActivation } from '@/lib/browser/browser-address-focus';
import { browserEntryPlacement } from '@/lib/browser/browser-entry-placement';
import { BROWSER_BLANK_URL } from '@shared/browser/browser-navigation';
const SHOP = 'https://shop.example';
const turnIdOf = (id: string, turn: number) => `${id}:${turn}`;
import { parseBrowserGuestEvent } from '@shared/browser/browser-guest-events';
// 新开、前后台与聚焦的应用编排由 browser-application-focus.test.ts 测真实 React 应用；以下纯规则保持。
describe("地址栏聚焦", () => {
  it("用户自己新开的空白标签：聚焦", () => {
    expect(shouldFocusAddressOnActivation({ url: BROWSER_BLANK_URL })).toBe(true);
    expect(shouldFocusAddressOnActivation({ url: BROWSER_BLANK_URL, openedBy: "user" })).toBe(true);
  });

  it("agent 开的标签：刚建出来还是空白页时不聚焦", () => {
    expect(shouldFocusAddressOnActivation({ url: BROWSER_BLANK_URL, openedBy: "agent", agentTurnId: turnIdOf("s1", 1) })).toBe(false);
  });

  it("agent 开的标签：一轮结束后（agentTurnId 已清）日后被用户点到，也不聚焦", () => {
    expect(shouldFocusAddressOnActivation({ url: BROWSER_BLANK_URL, openedBy: "agent" })).toBe(false);
    expect(shouldFocusAddressOnActivation({ url: `${SHOP}/cart`, openedBy: "agent" })).toBe(false);
  });

  it("用户的空白标签正被 agent 本轮使用（带 agentTurnId）：不聚焦", () => {
    expect(shouldFocusAddressOnActivation({ url: BROWSER_BLANK_URL, agentTurnId: turnIdOf("s1", 1) })).toBe(false);
  });

  it("用户的已经打开网页的标签：不聚焦", () => {
    expect(shouldFocusAddressOnActivation({ url: "https://user.example/" })).toBe(false);
  });
});

describe("内置整页截图：渲染进程一侧的落点", () => {
  const VIEWPORT = { width: 1440, height: 900 };
  const base = { hostRect: { left: 1000, top: 60, width: 420, height: 800 }, viewport: VIEWPORT };

  it("撑大尺寸比窗口小：webview 放进窗口内、透明，尺寸就是整页尺寸", () => {
    const placement = (browserEntryPlacement as (input: unknown) => any)({ ...base, visible: false, armedForCapture: true, captureSurface: { width: 800, height: 600 } });
    expect(placement.mode).toBe("armed");
    expect(placement.rect).toMatchObject({ width: 800, height: 600 });
    expect(placement.rect.left).toBeGreaterThanOrEqual(0);
    expect(placement.rect.top).toBeGreaterThanOrEqual(0);
    expect(placement.rect.left + placement.rect.width).toBeLessThanOrEqual(VIEWPORT.width);
    expect(placement.rect.top + placement.rect.height).toBeLessThanOrEqual(VIEWPORT.height);
  });

  it("撑大尺寸超出窗口：与窗口取小，不超出窗口（超出会截出平铺重复的错图）", () => {
    const placement = (browserEntryPlacement as (input: unknown) => any)({ ...base, visible: false, armedForCapture: true, captureSurface: { width: 1400, height: 10_000 } });
    expect(placement.mode).toBe("armed");
    expect(placement.rect).toMatchObject({ width: 1400, height: 900 });
    expect(placement.rect.top + placement.rect.height).toBeLessThanOrEqual(VIEWPORT.height);
  });

  it("用户正看着这个标签也一样：撑大期间透明（用户看不到撑大过程）", () => {
    const placement = (browserEntryPlacement as (input: unknown) => any)({ ...base, visible: true, armedForCapture: true, captureSurface: { width: 2000, height: 600 } });
    expect(placement.mode).toBe("armed");
    expect(placement.rect).toMatchObject({ width: 1440, height: 600 });
  });

  it("没有撑大请求：落点与原来一样（回归）", () => {
    const placement = (browserEntryPlacement as (input: unknown) => any)({ ...base, visible: true, armedForCapture: false, captureSurface: null });
    expect(placement).toEqual({ mode: "visible", rect: base.hostRect });
  });

  it("Guest 事件：撑大与复原两种事件都能被解析；坏数据丢弃", () => {
    expect(parseBrowserGuestEvent({ type: "agent-capture-surface", guestWebContentsId: 7, size: { width: 800, height: 600 } }))
      .toEqual({ type: "agent-capture-surface", guestWebContentsId: 7, size: { width: 800, height: 600 } });
    expect(parseBrowserGuestEvent({ type: "agent-capture-surface", guestWebContentsId: 7, size: null }))
      .toEqual({ type: "agent-capture-surface", guestWebContentsId: 7, size: null });
    expect(parseBrowserGuestEvent({ type: "agent-capture-surface", guestWebContentsId: 7, size: { width: -1, height: 600 } })).toBeNull();
    expect(parseBrowserGuestEvent({ type: "agent-capture-surface", guestWebContentsId: 7, size: { width: "800", height: 600 } })).toBeNull();
    expect(parseBrowserGuestEvent({ type: "agent-capture-surface", guestWebContentsId: 7 })).toBeNull();
  });
});
