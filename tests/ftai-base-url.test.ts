import { test, expect } from "vitest";
import { FTAI_BASE_URL, normalizeBaseUrl } from "@/services/ftai-base-url.ts";

test("FTAI 网站默认是生产地址", () => {
  expect(FTAI_BASE_URL).toBe("https://ftai.chat");
});

test("基址保留部署路径并去除尾斜杠", () => {
  expect(normalizeBaseUrl(" https://example.com/gateway/// ", "TEST_BASE_URL")).toBe("https://example.com/gateway");
});

test("基址拒绝凭据、查询参数和非 HTTP 协议", () => {
  expect(() => normalizeBaseUrl("https://user@example.com", "TEST_BASE_URL")).toThrow();
  expect(() => normalizeBaseUrl("https://example.com?env=test", "TEST_BASE_URL")).toThrow();
  expect(() => normalizeBaseUrl("file:///tmp/ftai", "TEST_BASE_URL")).toThrow();
});
