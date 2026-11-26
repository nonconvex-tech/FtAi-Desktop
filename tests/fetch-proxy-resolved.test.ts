import { test, expect } from "vitest";
import { formatResolvedProxies } from "@/services/network-proxy.service";
import zhCN from "@/i18n/messages/zh-CN.ts";
import enUS from "@/i18n/messages/en-US.ts";

/**
 * 用**真实的** i18n 文案而不是回显键名的桩来测。
 *
 * 这一行说明的价值全在读起来是不是一句人话——「HTTP → a · HTTPS 直连 ·
 * 来自代理环境变量」。回显键名的桩能证明拼接顺序，却测不出文案里的占位符
 * 拼错（`{address}` 写成 `{addr}`，界面上原样渲染出花括号）、也测不出
 * 键在 messages 里根本不存在。
 */
function translator(messages: unknown) {
  return (key: string, params?: Record<string, unknown>): string => {
    const value = key.split(".").reduce<unknown>((node, segment) => {
      if (typeof node !== "object" || node === null) return undefined;
      return (node as Record<string, unknown>)[segment];
    }, messages);
    expect(typeof value, `i18n 缺少键：${key}`).toBe("string");
    return (value as string).replace(/\{(\w+)\}/g, (_, name: string) => {
      expect(Boolean(params && name in params), `${key} 的占位符 {${name}} 没有对应参数`).toBe(true);
      return String((params as Record<string, unknown>)[name]);
    });
  };
}

const zh = translator(zhCN);

const entry = (scope: string, address: string | null, source = "env") => ({
  scope,
  address,
  source,
});

/** 没推导出任何代理时必须明说「直连」：留空白的话，用户分不清是读不到还是没配。 */
test("没有生效代理时说明直连", () => {
  expect(formatResolvedProxies([], zh)).toBe("未检测到可用的系统代理，全部直连。");
});

/** SOCKS 与 ALL_PROXY 覆盖两个协议，这时说「全部流量」，不必按协议分开列。 */
test("覆盖两个协议的单条代理说明为全部流量", () => {
  expect(
    formatResolvedProxies([entry("both", "127.0.0.1:1080", "system")], zh),
  ).toBe("全部流量经 127.0.0.1:1080 · 来自系统设置");
});

/**
 * 两条分协议的代理要各自列出。顺序固定为 HTTP、HTTPS，与后端返回的顺序
 * 无关——后端是先 https 后 http（见 `effective.rs` 的 `resolve_with_env`），
 * 直接照抄会让界面上的协议顺序看起来是反的。
 */
test("分协议的两条代理按 HTTP、HTTPS 固定顺序列出", () => {
  expect(
    formatResolvedProxies(
      [entry("https", "proxy.corp:3128"), entry("http", "127.0.0.1:7890")],
      zh,
    ),
  ).toBe("HTTP → 127.0.0.1:7890 · HTTPS → proxy.corp:3128 · 来自代理环境变量");
});

/**
 * 只配了一个协议时，另一个协议是直连——这件事必须写出来。只显示命中的那条，
 * 用户会以为所有流量都走了那个代理，而企业代理经常只配 HTTPS。
 */
test("只配了一个协议时另一个协议明说直连", () => {
  expect(
    formatResolvedProxies([entry("https", "proxy.corp:3128")], zh),
  ).toBe("HTTP 直连 · HTTPS → proxy.corp:3128 · 来自代理环境变量");
});

/**
 * 地址剥不出主机时说「无法识别」，而不是让这一条消失。整条消失会显示成
 * 「HTTPS 直连」，与实际配置矛盾，把排查引向错误的方向。
 */
test("地址无法展示时这一条仍在，只是地址显示为无法识别", () => {
  expect(
    formatResolvedProxies([entry("https", null)], zh),
  ).toBe("HTTP 直连 · HTTPS → 地址无法识别 · 来自代理环境变量");
});

/** 英文文案同样要能查到、占位符同样要能填上——translator 里的断言负责这件事。 */
test("en-US 的同一批键与占位符都齐备", () => {
  const en = translator(enUS);
  expect(formatResolvedProxies([], en)).toBe("No usable system proxy detected; connecting directly.");
  expect(
    formatResolvedProxies([entry("both", "127.0.0.1:1080", "manual")], en),
  ).toBe("All traffic via 127.0.0.1:1080 · From manual configuration");
  expect(
    formatResolvedProxies([entry("http", null)], en),
  ).toBe("HTTP → address not recognized · HTTPS direct · From proxy environment variables");
});
