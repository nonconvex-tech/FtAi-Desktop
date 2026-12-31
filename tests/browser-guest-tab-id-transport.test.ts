import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_GUEST_RESTORED_PREF_KEY,
  BROWSER_GUEST_TAB_ID_PREF_KEY,
  buildBrowserGuestWebPreferences,
} from "@shared/browser/browser-navigation";
import { genId } from "@/lib/utils";

vi.mock("electron", () => ({
  session: { fromPartition: vi.fn() },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  webContents: { fromId: vi.fn() },
}));

const {
  parseGuestRestoredFromWebPreferences,
  parseGuestTabIdFromWebPreferences,
} = await import(
  "../apps/electron/main/browser/browser-guest-manager"
);

describe("parseGuestTabIdFromWebPreferences", () => {
  it("从渲染进程真实写出的串里取出标签 id", () => {
    // 渲染进程写、主进程读，两侧共用同一个键名常量；键名写错在各自的单测里都发现不了，
    // 只有把生成与解析串起来才能锁死这条跨进程约定
    for (let i = 0; i < 20; i++) {
      const tabId = genId("browser:");
      expect(parseGuestTabIdFromWebPreferences(buildBrowserGuestWebPreferences(tabId))).toBe(tabId);
    }
  });

  it("键的位置无关，排在最前面也认", () => {
    expect(parseGuestTabIdFromWebPreferences(
      `${BROWSER_GUEST_TAB_ID_PREF_KEY}=browser:abc,sandbox=yes`,
    )).toBe("browser:abc");
  });

  it("没有这个键时返回 null，不误把别的值当标签 id", () => {
    expect(parseGuestTabIdFromWebPreferences("contextIsolation=yes,sandbox=yes")).toBeNull();
    expect(parseGuestTabIdFromWebPreferences("")).toBeNull();
  });

  it("值来自 Renderer，形状不合 genId 产出一律拒绝", () => {
    // 这串会被主进程当成持久化文件的 key 去查记录，放宽校验等于让 Renderer 点名读任意键
    const reject = [
      "browser:", // 空 id
      "browser:ABC", // 大写不在 genId 字符集里
      "browser:has space",
      "file-tab:1", // 别的标签类型
      `browser:${"a".repeat(17)}`, // 超长
      "../../etc/passwd",
      "__proto__",
    ];
    for (const value of reject) {
      expect(parseGuestTabIdFromWebPreferences(
        `${BROWSER_GUEST_TAB_ID_PREF_KEY}=${value}`,
      )).toBeNull();
    }
  });

  it("非字符串输入不抛异常，attach 路径不能被畸形 params 打断", () => {
    for (const value of [undefined, null, 123, {}, []]) {
      expect(parseGuestTabIdFromWebPreferences(value)).toBeNull();
      expect(parseGuestRestoredFromWebPreferences(value)).toBe(false);
    }
  });

  it("快照恢复标记与标签 id 同串回环解析，仅精确值为 1 时成立", () => {
    const tabId = genId("browser:");
    const normal = buildBrowserGuestWebPreferences(tabId);
    expect(parseGuestTabIdFromWebPreferences(normal)).toBe(tabId);
    expect(parseGuestRestoredFromWebPreferences(normal)).toBe(false);

    const restored = buildBrowserGuestWebPreferences(tabId, { restored: true });
    expect(parseGuestTabIdFromWebPreferences(restored)).toBe(tabId);
    expect(parseGuestRestoredFromWebPreferences(restored)).toBe(true);

    for (const invalid of [
      `${BROWSER_GUEST_RESTORED_PREF_KEY}=true`,
      `${BROWSER_GUEST_RESTORED_PREF_KEY}=yes`,
      `${BROWSER_GUEST_RESTORED_PREF_KEY}=0`,
      `${BROWSER_GUEST_RESTORED_PREF_KEY}=`,
      "sandbox=yes",
    ]) {
      expect(parseGuestRestoredFromWebPreferences(invalid)).toBe(false);
    }
  });
});
