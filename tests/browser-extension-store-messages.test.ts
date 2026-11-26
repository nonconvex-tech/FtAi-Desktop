// @vitest-environment jsdom
import { act, createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createMessages } from '@/i18n/core';
import zhCN from '@/i18n/messages/zh-CN';
import enUS from '@/i18n/messages/en-US';
import type { ExternalBrowserStatus } from '@shared/browser/external/protocol';
import { BrowserSettings } from '@/components/react/settings/BrowserSettings';
import { renderFixture } from './helpers/react-render';
import { browserSettingsFixture } from './helpers/react-browser-settings';
/**
 * 浏览器扩展文案：商店引导、开发档说明、按档区分升级提示，中英文同步。
 * 只读文案、不改文案；键缺失时这里就红。
 */
type Messages = Record<string, any>;
const LOCALES = { "zh-CN": zhCN as Messages, "en-US": enUS as Messages };
const ext = (messages: Messages) => messages.settings.browserExtension as Messages;

/** 收集一段消息里的全部叶子文本，用于「不该出现某种说法」这类否定断言。 */
function leafTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap(leafTexts);
}

/**
 * 「打不开商店」「需要能访问 Google」这类说明：引导里不加。
 *
 * 规则与语言无关，中英两份文案都要用**两套**规则各跑一遍：中文文案里混进英文说法、英文
 * 文案里混进中文说法，都算红（原来各扫各自语言，抓不到这种混装）。规则都要求「否定/需要」
 * 与「商店/Google」紧邻，避免误伤既有的「无法打开 Chrome 扩展管理页」「the Web Store, or
 * PDFs」这类正常文案（见下面「规则本身」两条自检用例）。
 */
const FORBIDDEN_STORE_UNAVAILABLE: RegExp[] = [
  // 中文：商店打不开
  /打不开[^。；\n]{0,12}商店/,
  /商店[^。；\n]{0,12}打不开/,
  /(无法|不能|没法|无法正常)[^。；\n]{0,10}(打开|访问|进入|加载)[^。；\n]{0,10}商店/,
  /商店[^。；\n]{0,10}(无法|不能|没法)(打开|访问|进入|加载)/,
  // 中文：需要能访问 Google
  /(需要|需|必须|无法|不能|打不开)[^。；\n]{0,6}(访问|连接|打开|加载)[^。；\n]{0,6}(Google|谷歌)/,
  /(Google|谷歌)[^。；\n]{0,6}(无法访问|访问不了|打不开|连不上|上不去|不可用|不可访问)/,
  // 英文：打不开商店
  /\b(cannot|can'?t|can not|unable to|failed to|not able to)\s+open\b[^.\n]{0,40}\bstore\b/i,
  /\bstore\b[^.\n]{0,24}\b(unavailable|unreachable|inaccessible|blocked)\b/i,
  /\bstore\b[^.\n]{0,24}\b(cannot|can'?t|won'?t)\s+(be\s+)?(opened|reached|loaded)\b/i,
  // 英文：需要能访问 Google
  /\b(requires?|needs?|must have)\b[^.\n]{0,24}\baccess to google\b/i,
  /\b(cannot|can'?t|unable to)\b[^.\n]{0,20}\b(access|reach|connect to)\b[^.\n]{0,8}\bgoogle\b/i,
  /\bgoogle\b[^.\n]{0,24}\b(unavailable|unreachable|not reachable|not accessible)\b/i,
];

/** 一段文本里是否出现任何一种语言的「打不开商店 / 需要能访问 Google」。 */
function hasForbiddenStoreNotice(text: string): boolean {
  return FORBIDDEN_STORE_UNAVAILABLE.some(rule => rule.test(text));
}

// 规则本身的自检：这条禁令靠的只是一组正则，规则写坏或写空会让
// 上面那条否定断言变成永远通过的假护栏，而「文案里没有这类说法」时没人能看出来。这两条用
// 字面量钉住「该命中的命中」「不该误伤的不误伤」，不依赖任何文案键，也不随文案改版而失效。
describe("「打不开商店」规则本身", () => {
  it("命中「打不开商店 / 需要能访问 Google」的说法，中英文规则都算", () => {
    for (const text of [
      "打不开商店，请稍后重试。",
      "商店无法打开。",
      "无法打开 Chrome 应用商店。",
      "打开商店页需要能访问 Google 服务。",
      "需要能访问 Google 才能打开商店。",
      "Google 打不开。",
      "Cannot open the Chrome Web Store.",
      "The Web Store is unavailable.",
      "Opening the store requires access to Google.",
      "Unable to reach Google.",
    ]) {
      expect(hasForbiddenStoreNotice(text), text).toBe(true);
    }
  });

  it("不误伤既有的正常文案", () => {
    for (const text of [
      "无法打开 Chrome 扩展管理页。",
      "不支持 Chrome 内部页、应用商店或 PDF。",
      "当前仅支持 macOS 上的 Google Chrome。",
      "Unable to open Chrome extensions.",
      "Let FtAi open and read web pages in Google Chrome on macOS.",
      "The page cannot be read. Ordinary HTTP(S) HTML pages are supported, not Chrome internal pages, the Web Store, or PDFs.",
      "1. 打开 Google Chrome 应用商店。",
    ]) {
      expect(hasForbiddenStoreNotice(text), text).toBe(false);
    }
  });
});

describe.each(Object.entries(LOCALES))("%s", (locale, messages) => {
  const i18n = createMessages(locale as "zh-CN" | "en-US").scope({ "zh-CN": zhCN, "en-US": enUS });
  const zh = locale === "zh-CN";

  it("商店引导两步 + 按钮文案都在，编号连续，第 2 步写明「添加至 Chrome」与回到 FtAi 显示「已连接」", () => {
    const guide = ext(messages).guide as Messages;
    for (const key of ["storeOpen", "storeOpenHint", "storeInstall", "storeInstallHint"]) {
      expect(typeof guide[key], `settings.browserExtension.guide.${key}`).toBe("string");
      expect(guide[key].length, `settings.browserExtension.guide.${key}`).toBeGreaterThan(0);
      expect(() => i18n.t(`settings.browserExtension.guide.${key}`), "文案必须能被 vue-i18n 编译").not.toThrow();
    }
    expect(guide.storeOpen).toMatch(/^1\. /);
    expect(guide.storeInstall).toMatch(/^2\. /);
    expect(typeof ext(messages).openStore).toBe("string");
    expect(() => i18n.t("settings.browserExtension.openStore")).not.toThrow();
    // 按钮与第 1 步都指向商店页
    expect(ext(messages).openStore).toMatch(/Chrome/);
    expect(ext(messages).openStore).toMatch(zh ? /商店/ : /store/i);
    expect(guide.storeInstallHint).toContain(zh ? "添加至 Chrome" : "Add to Chrome");
    expect(guide.storeInstallHint).toContain(zh ? "已连接" : "Connected");
    // 引导里不加「打不开商店」这类说明——整段文案里都不许出现，
    // 而且中英两套规则都要跑，任何一份文案里混进任何一种语言的这类说法都算红。
    expect(leafTexts(ext(messages)).filter(hasForbiddenStoreNotice)).toEqual([]);
  });

  it("开发档引导开头的说明不再写「暂未上架」，改成从源码构建后手动加载", () => {
    const description = (ext(messages).guide as Messages).description as string;
    expect(description).not.toMatch(zh ? /暂未上架|未上架/ : /not yet|isn't (yet )?available/i);
    if (zh) {
      expect(description).toMatch(/开发版/);
      expect(description).toMatch(/源码/);
      expect(description).toMatch(/构建|编译/);
      expect(description).toMatch(/手动加载|加载/);
    } else {
      expect(description).toMatch(/development/i);
      expect(description).toMatch(/source/i);
      expect(description).toMatch(/build|compile/i);
      expect(description).toMatch(/load/i);
    }
  });

  it("升级提示按档区分——正式档说自动更新，开发档说重新构建 + 重新加载；「请升级 FtAi」不变", () => {
    const store = ext(messages).upgradeExtensionStore as string;
    const dev = ext(messages).upgradeExtensionDev as string;
    expect(typeof store, "settings.browserExtension.upgradeExtensionStore").toBe("string");
    expect(typeof dev, "settings.browserExtension.upgradeExtensionDev").toBe("string");
    expect(() => i18n.t("settings.browserExtension.upgradeExtensionStore")).not.toThrow();
    expect(() => i18n.t("settings.browserExtension.upgradeExtensionDev")).not.toThrow();
    expect(store).toMatch(zh ? /自动更新/ : /automatic|automatically/i);
    expect(store).toMatch(zh ? /手动更新|扩展管理页/ : /manual|extensions page/i);
    expect(dev).toMatch(zh ? /重新构建/ : /rebuild|build the dev/i);
    expect(dev).toMatch(zh ? /重新加载/ : /reload/i);
    expect(dev).not.toBe(store);
    // 「请升级 FtAi」不变
    expect(ext(messages).upgradeApp).toBe(zh
      ? "请升级 FtAi。扩展使用的协议版本比当前应用更新。"
      : "Update FtAi. The extension uses a newer protocol version than this app.");
  });

  // 不支持的平台（Windows 等非 macOS）仍然只显示这一句
  it("不支持的平台文案不变", () => {
    expect(ext(messages).unsupported).toBe(zh ? "当前仅支持 macOS 上的 Google Chrome。" : "Currently available only for Google Chrome on macOS.");
  });
});


// 第三条是「不变」的回归用例：协议比应用旧、要升级的是应用时，仍然是「请升级 FtAi」。
it.each([
  ["dev", "extension", "upgradeExtensionDev"],
  ["production", "extension", "upgradeExtensionStore"],
  ["production", "app", "upgradeApp"],
] as const)("%s 档、扩展比应用%s时用 %s 这一句提示", async (channel, upgrade, key) => {
  const status: ExternalBrowserStatus = {
    state: "version_mismatch", upgrade,
    appProtocolVersion: upgrade === "app" ? 7 : 8,
    extensionProtocolVersion: upgrade === "app" ? 8 : 7,
    channel, nativeHost: { state: "ready" }, extensionInstalled: true,
  } as ExternalBrowserStatus;
  const g = browserSettingsFixture();
  g.chrome.status.mockResolvedValue({ ok: true, data: status });
  const f = await renderFixture(g);
  f.shell.openSettings('browserData');
  await f.render(createElement(BrowserSettings));
  try {
    await act(async () => f.shell.setSettingsDetail('chrome'));
    await vi.waitFor(() => expect(f.el.textContent).toContain(f.app.foundation.messages.t(`settings.browserExtension.${key}`)));
  } finally { await f.dispose(); }
});
