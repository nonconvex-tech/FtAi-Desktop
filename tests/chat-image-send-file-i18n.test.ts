import { describe, expect, it } from "vitest";
import zhCN from "@/i18n/messages/zh-CN";
import enUS from "@/i18n/messages/en-US";

function valueAt(messages: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((value, part) => (
    value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined
  ), messages);
}

const NEW_KEYS = [
  "chat.image.unavailable",
  "chat.image.link",
  "chat.sendFile.missing",
  "chat.sendFile.openImage",
  "chat.sendFile.imageAlt",
] as const;

describe("新增用户可见文案", () => {
  it.each(NEW_KEYS)("%s 在中英两份文案里都存在且非空", (key) => {
    for (const [locale, messages] of [["zh-CN", zhCN], ["en-US", enUS]] as const) {
      const value = valueAt(messages, key);
      expect(typeof value, `${locale} 缺少 ${key}`).toBe("string");
      expect(String(value).trim().length, `${locale} 的 ${key} 不能为空`).toBeGreaterThan(0);
    }
  });

  it("图片占位与网络图片链接带替代文字插值", () => {
    expect(valueAt(zhCN, "chat.image.unavailable")).toContain("{alt}");
    expect(valueAt(enUS, "chat.image.unavailable")).toContain("{alt}");
    expect(valueAt(zhCN, "chat.image.link")).toContain("{alt}");
    expect(valueAt(enUS, "chat.image.link")).toContain("{alt}");
  });

  it.each([
    "sidePanel.tabMenu.file.openInDefault",
    "workspaceOpen.revealInFolder",
  ])("文件卡片复用既有文案键 %s", (key) => {
    for (const [locale, messages] of [["zh-CN", zhCN], ["en-US", enUS]] as const) {
      const value = valueAt(messages, key);
      expect(typeof value, `${locale} 缺少 ${key}`).toBe("string");
      expect(String(value).trim().length, `${locale} 的 ${key} 不能为空`).toBeGreaterThan(0);
    }
  });

  it.each(["chat.sendFile.openWithSystem", "chat.sendFile.revealInFinder"])(
    "不再新增 %s",
    (key) => {
      expect(valueAt(zhCN, key)).toBeUndefined();
      expect(valueAt(enUS, key)).toBeUndefined();
    },
  );
});
