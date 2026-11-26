import { test, expect } from "vitest";
import {
  MAX_PROPERTIES_BYTES,
  MAX_PROPERTY_STRING_LENGTH,
  sanitizeProperties,
} from "@/services/tracking-properties.ts";

test("合法标量属性原样保留", () => {
  expect(sanitizeProperties({ feature_key: "ai_chat", count: 3, enabled: true, note: null })).toStrictEqual({ feature_key: "ai_chat", count: 3, enabled: true, note: null });
});

test("undefined 值的键被剔除且不影响其余属性", () => {
  expect(sanitizeProperties({ skill_id: "s-1", category: undefined })).toStrictEqual({
    skill_id: "s-1",
  });
});

test("嵌套对象导致整条事件被丢弃", () => {
  // 这是隐私约束的关键防线：对话内容只可能以嵌套结构混入。
  expect(sanitizeProperties({ message: { role: "user" } as never })).toBe(null);
});

test("数组导致整条事件被丢弃", () => {
  expect(sanitizeProperties({ items: ["a", "b"] as never })).toBe(null);
});

test("非有限数字导致整条事件被丢弃", () => {
  expect(sanitizeProperties({ ratio: Number.NaN })).toBe(null);
  expect(sanitizeProperties({ ratio: Number.POSITIVE_INFINITY })).toBe(null);
});

test("超长字符串被截断到上限而非丢弃整条", () => {
  const result = sanitizeProperties({ source: "x".repeat(MAX_PROPERTY_STRING_LENGTH + 100) });
  expect(typeof result?.source).toBe("string");
  expect((result?.source as string).length).toBe(MAX_PROPERTY_STRING_LENGTH);
});

test("恰好等于字符串上限的值不被截断", () => {
  const value = "y".repeat(MAX_PROPERTY_STRING_LENGTH);
  expect(sanitizeProperties({ source: value })?.source).toBe(value);
});

test("净化后体积超出上限时整条事件被丢弃", () => {
  const properties: Record<string, string> = {};
  // 每个键约 512 字节，累积到超过 8 KiB。
  for (let index = 0; index < 40; index += 1) {
    properties[`key_${index}`] = "z".repeat(MAX_PROPERTY_STRING_LENGTH);
  }
  expect(new TextEncoder().encode(JSON.stringify(properties)).length > MAX_PROPERTIES_BYTES).toBeTruthy();
  expect(sanitizeProperties(properties)).toBe(null);
});

test("空属性对象是合法输入", () => {
  expect(sanitizeProperties({})).toStrictEqual({});
});

test("chat.success 扩展属性正常保留并剔除 undefined", () => {
  expect(
    sanitizeProperties({
      feature_key: "ai_chat",
      model: "claude-3-7-sonnet",
      total_tokens: 3520,
      input_tokens: 2800,
      cached_input_tokens: 2100,
      cache_rate: 0.75,
      success_request_count: 2,
      failed_request_count: 0,
      extra_undefined: undefined,
    }),
  ).toStrictEqual({
    feature_key: "ai_chat",
    model: "claude-3-7-sonnet",
    total_tokens: 3520,
    input_tokens: 2800,
    cached_input_tokens: 2100,
    cache_rate: 0.75,
    success_request_count: 2,
    failed_request_count: 0,
  });
});
