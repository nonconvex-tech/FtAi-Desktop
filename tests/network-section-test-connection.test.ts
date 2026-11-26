import { describe, it, expect } from "vitest";
import zhCN from "@/i18n/messages/zh-CN.ts";
import enUS from "@/i18n/messages/en-US.ts";

function resolveMessageKey(messages: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((node, segment) => {
    if (typeof node !== "object" || node === null) return undefined;
    return (node as Record<string, unknown>)[segment];
  }, messages);
}

describe("Network section test connection feature i18n & presets", () => {
  it("includes all required i18n keys for test connection in both zh-CN and en-US", () => {
    const requiredKeys = [
      "settings.network.test.label",
      "settings.network.test.running",
      "settings.network.test.direct",
      "settings.network.test.viaProxy",
      "settings.network.test.urlLabel",
      "settings.network.test.urlPlaceholder",
      "settings.network.test.urlHint",
      "settings.network.test.quickFill",
    ];

    for (const key of requiredKeys) {
      for (const [locale, messages] of [
        ["zh-CN", zhCN],
        ["en-US", enUS],
      ] as const) {
        const value = resolveMessageKey(messages, key);
        expect(
          typeof value,
          `${locale} 缺少 "${key}" 对应的文案`,
        ).toBe("string");
        expect((value as string).length, `${locale} 的 "${key}" 不能为空`).toBeGreaterThan(0);
      }
    }

    expect(resolveMessageKey(zhCN, "settings.network.test.quickFill")).toBe("快速填写");
    expect(resolveMessageKey(enUS, "settings.network.test.quickFill")).toBe("Quick fill");

    const zhPlaceholder = resolveMessageKey(zhCN, "settings.network.test.urlPlaceholder") as string;
    const enPlaceholder = resolveMessageKey(enUS, "settings.network.test.urlPlaceholder") as string;
    expect(zhPlaceholder).toContain("https://");
    expect(enPlaceholder).toContain("https://");
  });

  it("normalizes test URL target with scheme if missing", () => {
    const normalizeTarget = (input: string): string => {
      let target = input.trim();
      if (!target) return "";
      if (!/^https?:\/\//i.test(target)) {
        target = `http://${target}`;
      }
      return target;
    };

    expect(normalizeTarget("http://intranet.example:7777")).toBe("http://intranet.example:7777");
    expect(normalizeTarget("https://api.github.com")).toBe("https://api.github.com");
    expect(normalizeTarget("https://huggingface.co")).toBe("https://huggingface.co");
    expect(normalizeTarget("https://query1.finance.yahoo.com")).toBe("https://query1.finance.yahoo.com");
    expect(normalizeTarget("intranet.example:7777")).toBe("http://intranet.example:7777");
    expect(normalizeTarget("   api.github.com  ")).toBe("http://api.github.com");
    expect(normalizeTarget("")).toBe("");
  });

  it("formats duration correctly for latency display", () => {
    const formatDuration = (ms: number | null): string => {
      if (ms === null) return "";
      return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
    };

    expect(formatDuration(null)).toBe("");
    expect(formatDuration(42)).toBe("42ms");
    expect(formatDuration(850)).toBe("850ms");
    expect(formatDuration(1000)).toBe("1.00s");
    expect(formatDuration(1250)).toBe("1.25s");
    expect(formatDuration(3456)).toBe("3.46s");
  });
});
