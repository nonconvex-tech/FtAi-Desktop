import { test, expect } from "vitest";
import { localizeVerdict } from "@/services/network-proxy.service";
import zhCN from "@/i18n/messages/zh-CN.ts";
import enUS from "@/i18n/messages/en-US.ts";

/** 按 `a.b.c` 形式的点分路径取值，用于验证 `localizeVerdict` 吐出的 key
 * 真的能在消息对象里查到值，而不是查出 `undefined`（对应界面上会渲染出
 * 原始 key 字符串本身，而不是翻译后的文案）。 */
function resolveMessageKey(messages: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((node, segment) => {
    if (typeof node !== "object" || node === null) return undefined;
    return (node as Record<string, unknown>)[segment];
  }, messages);
}

/** 六种结论各有独立文案：把它们合并成一句「连接失败」就等于没做归因。 */
test("each verdict maps to its own message key", () => {
  const keys = [
    "reachable",
    "proxy_unreachable",
    "proxy_auth_failed",
    "target_unreachable",
    "timeout",
    "undetermined",
  ].map(localizeVerdict);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.every((key) => key.startsWith("settings.network.verdict."))).toBeTruthy();

  // 上面两条断言用一张字面量表就必然成立，测不出「key 拼对了、但
  // messages 目录里根本没有这个字段」这种会在界面上原样渲染出 key 字符串
  // 的静默失败——真正要验证的是这些 key 能在两份 i18n 文件里查到实际的
  // 文案，而不是只检查 key 字符串本身的形状。
  const unknownKey = localizeVerdict("brand_new_verdict_not_yet_known");
  for (const key of [...keys, unknownKey]) {
    for (const [locale, messages] of [
      ["zh-CN", zhCN],
      ["en-US", enUS],
    ] as const) {
      const value = resolveMessageKey(messages, key);
      expect(
        typeof value,
        `${locale} 缺少 "${key}" 对应的文案（resolveMessageKey 返回 ${JSON.stringify(value)}）`,
      ).toBe("string");
      expect((value as string).length, `${locale} 的 "${key}" 不能是空字符串`).toBeGreaterThan(0);
    }
  }
});

/** 未知结论要有兜底，后端新增结论时界面不能空白。 */
test("unknown verdict falls back", () => {
  expect(localizeVerdict("brand_new")).toBe("settings.network.verdict.unknown");
});
