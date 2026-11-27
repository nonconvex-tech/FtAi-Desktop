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
 * Chrome 扩展的说明与升级提示文案：开发档引导的说明、开发档与「请升级 FtAi」的升级提示、不支持平台的说明，中英文同步；
 * 正式档扩展过旧时用「需要更新」（updateRequired）。
 */
type Messages = Record<string, any>;
const LOCALES = { "zh-CN": zhCN as Messages, "en-US": enUS as Messages };
const ext = (messages: Messages) => messages.settings.browserExtension as Messages;

describe.each(Object.entries(LOCALES))("%s", (locale, messages) => {
  const i18n = createMessages(locale as "zh-CN" | "en-US").scope({ "zh-CN": zhCN, "en-US": enUS });
  const zh = locale === "zh-CN";

  it("开发档引导开头的说明写从源码构建后手动加载，不写「暂未上架」", () => {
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

  // 正式档的升级提示（「需要更新 + 下载新版扩展」）由 browser-extension-download-guide 测试锁定
  it("开发档说重新构建 + 重新加载；「请升级 FtAi」不变", () => {
    const dev = ext(messages).upgradeExtensionDev as string;
    expect(typeof dev, "settings.browserExtension.upgradeExtensionDev").toBe("string");
    expect(() => i18n.t("settings.browserExtension.upgradeExtensionDev")).not.toThrow();
    expect(dev).toMatch(zh ? /重新构建/ : /rebuild|build the dev/i);
    expect(dev).toMatch(zh ? /重新加载/ : /reload/i);
    expect(ext(messages).upgradeApp).toBe(zh
      ? "请升级 FtAi。扩展使用的协议版本比当前应用更新。"
      : "Update FtAi. The extension uses a newer protocol version than this app.");
  });

  // Windows（非 macOS）只显示这一句
  it("不支持的平台只说明当前仅支持 macOS 上的 Google Chrome", () => {
    expect(ext(messages).unsupported).toBe(zh ? "当前仅支持 macOS 上的 Google Chrome。" : "Currently available only for Google Chrome on macOS.");
  });
});


// 协议比应用新、要升级的是应用时，是「请升级 FtAi」。
it.each([
  ["dev", "extension", "upgradeExtensionDev"],
  ["production", "extension", "updateRequired"],
  ["production", "app", "upgradeApp"],
] as const)("%s 档、要升级的是 %s 时用 %s 这一句提示", async (channel, upgrade, key) => {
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
