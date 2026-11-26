import { test, expect } from "vitest";
import enUS from "@/i18n/messages/en-US.ts";
import zhCN from "@/i18n/messages/zh-CN.ts";

test("思考条目使用稳定文案，两种语言的 reasoning 词条齐全", () => {
  expect(zhCN.chat.reasoning.item).toBe("思考");
  expect(enUS.chat.reasoning.item).toBe("Reasoning");
  expect(Object.keys(zhCN.chat.reasoning)).toStrictEqual(Object.keys(enUS.chat.reasoning));
});

test("终端输出卡片的命令、输出与复制词条中英文一致", () => {
  expect(zhCN.chat.tool.command).toBe("命令");
  expect(enUS.chat.tool.command).toBe("Command");
  expect(zhCN.chat.tool.output).toBe("输出");
  expect(enUS.chat.tool.output).toBe("Output");
  expect(zhCN.chat.tool.copyCommand).toBe("复制命令");
  expect(enUS.chat.tool.copyCommand).toBe("Copy command");
  expect(zhCN.chat.tool.copyOutput).toBe("复制输出");
  expect(enUS.chat.tool.copyOutput).toBe("Copy output");
});
