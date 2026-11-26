import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "@/lib/base64";

describe("base64", () => {
  it("与 Node 的 base64 编解码一致，并能处理超过单片长度的数据", () => {
    const bytes = Uint8Array.from({ length: 0x8000 * 2 + 17 }, (_, index) => (index * 31) % 256);
    const encoded = bytesToBase64(bytes);
    expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
    expect(Array.from(base64ToBytes(encoded))).toEqual(Array.from(bytes));
  });

  it("UTF-8 文本经编码后可原样还原", () => {
    const text = "# 诊断报告\n<p>ok</p>";
    const encoded = bytesToBase64(new TextEncoder().encode(text));
    expect(Buffer.from(encoded, "base64").toString("utf-8")).toBe(text);
    expect(new TextDecoder().decode(base64ToBytes(encoded))).toBe(text);
  });
});
