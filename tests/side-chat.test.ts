import { test, expect } from "vitest";
import { sideChatTitle } from "@/lib/side-chat-title.ts";
import type { Message } from "@/types";

function message(role: Message["role"], content: string): Message {
  return { id: `${role}-${content}`, role, content, createdAt: 0 } as Message;
}

test("侧聊标签的标题取第一条用户消息的前 16 个字，空白折成一个空格", () => {
  expect(sideChatTitle([])).toBe("");
  expect(sideChatTitle([message("user", "  这个函数\n\n为什么会  返回空值？请帮我看一下调用链 ")])).toBe("这个函数 为什么会 返回空值？请");
  expect(sideChatTitle([message("assistant", "前面的回答"), message("user", "第二条"), message("user", "第三条")])).toBe("第二条");
  // 按字符截取，不把 emoji 拆成半个
  expect(sideChatTitle([message("user", "😀".repeat(20))])).toBe("😀".repeat(16));
});
