import { describe, expect, it } from "vitest";
import { createMessages } from "@/i18n/core";
import zhCN from "@/i18n/messages/zh-CN";
import enUS from "@/i18n/messages/en-US";

/**
 * 宿主默认安装的文案：中英文同步。
 * - 设置行三态用到的「正在准备本机组件…」「本机组件安装失败」两个新键；「重试」复用 common.retry；
 * - 写入失败：行说明是「本机组件安装失败：」+ errors.host_install_failed；
 *   缺宿主程序：行说明直接就是 errors.host_binary_missing 这一整句（已损坏、重新安装 FtAi Desktop），不提仓库、不给命令；
 * - 安装引导四步、编号连续，「确认连接」是第 4 步；安装按钮、卸载按钮与「安装本机组件」一步的文案删掉。
 */
type Messages = Record<string, any>;
const LOCALES = { "zh-CN": zhCN as Messages, "en-US": enUS as Messages };
const ext = (messages: Messages) => messages.settings.browserExtension as Messages;

describe.each(Object.entries(LOCALES))("%s", (locale, messages) => {
  const i18n = createMessages(locale as "zh-CN" | "en-US").scope({ "zh-CN": zhCN, "en-US": enUS });

  it("设置行三态的新文案都在，「重试」用通用文案", () => {
    expect(typeof ext(messages).hostPreparing).toBe("string");
    expect(ext(messages).hostPreparing.length).toBeGreaterThan(0);
    expect(typeof ext(messages).hostFailed).toBe("string");
    expect(ext(messages).hostFailed.length).toBeGreaterThan(0);
    expect(typeof messages.common.retry).toBe("string");
  });

  // 用户手里没有仓库，缺程序的提示不提仓库、不给命令；程序缺了点「重试」没用，引导重新安装。
  // 缺程序时整行就是这一句（已损坏、重新安装 FtAi Desktop），不套「安装失败」前缀
  it("缺宿主程序的整行文案：已损坏、重新安装 FtAi Desktop；不带参数、命令、仓库，也没有安装失败前缀", () => {
    const missing = ext(messages).errors.host_binary_missing as string;
    expect(missing).toBe(locale === "zh-CN" ? "本机组件已损坏，请重新安装 FtAi Desktop。" : "The local component is damaged. Please reinstall FtAi Desktop.");
    expect(missing).not.toMatch(/\{\w+\}/);
    expect(missing).not.toMatch(/pnpm|build:browser-host/);
    expect(missing).not.toMatch(/仓库|repository|repo\b/i);
    expect(missing).not.toMatch(/安装失败|couldn't install/i);
    expect(i18n.t("settings.browserExtension.errors.host_binary_missing")).toBe(missing);
    expect(ext(messages).errors.host_install_failed).not.toMatch(/\{\w+\}/);
    expect(ext(messages).errors.host_install_failed).not.toBe(missing);
  });

  it("写入失败的那一行保持原样：「本机组件安装失败：」前缀 + 无法写入本机组件的说明", () => {
    const line = i18n.t("settings.browserExtension.hostFailed", { reason: i18n.t("settings.browserExtension.errors.host_install_failed") });
    expect(line.startsWith(locale === "zh-CN" ? "本机组件安装失败：无法写入本机组件" : "Couldn't install the local component: Couldn't write the local component")).toBe(true);
  });

  it("安装引导只有四步、编号连续，第 4 步是「确认连接」", () => {
    const guide = ext(messages).guide as Messages;
    expect(guide.build).toMatch(/^1\. /);
    expect(guide.developerMode).toMatch(/^2\. /);
    expect(guide.loadUnpacked).toMatch(/^3\. /);
    expect(guide.verify).toMatch(/^4\. /);
    expect(guide.verify).toContain(locale === "zh-CN" ? "确认连接" : "connection");
    expect(guide).not.toHaveProperty("install");
    expect(guide).not.toHaveProperty("installHint");
  });

  it("安装按钮、卸载按钮与卸载确认的文案已删除", () => {
    for (const removed of ["install", "uninstallComponent", "uninstallTitle", "uninstallDescription"]) {
      expect(ext(messages), removed).not.toHaveProperty(removed);
    }
  });
});
