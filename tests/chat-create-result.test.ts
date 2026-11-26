import { expect, test } from "vitest";
import enUS from "@/i18n/messages/en-US.ts";
import zhCN from "@/i18n/messages/zh-CN.ts";

test("中英文卡片文案和可访问名称同时存在", () => {
  expect(zhCN.chat.chatCreateResult).toStrictEqual({
    open: "打开聊天",
    openLabel: "打开聊天“{title}”",
    openFailed: "无法打开这条聊天。",
  });
  expect(enUS.chat.chatCreateResult).toStrictEqual({
    open: "Open chat",
    openLabel: "Open chat “{title}”",
    openFailed: "Could not open this chat.",
  });
});
