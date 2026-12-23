// @vitest-environment jsdom
/** 标题栏行情同步时间控件：跨日时间格式化。 */
import { describe, expect, it } from "vitest";
import type { MessageScope } from "@ftai/plugin-sdk/features";
import { MARKETS } from "@ftai/market-data";
import {
  formatSyncClock,
  formatSyncDateTime,
  isSameMarketDay,
  resolveMarketSyncStatus,
} from "../src/client/lib/market-sync-status.ts";
import zhCN from "../src/client/i18n/zh-CN.ts";

function lookupMessage(root: Record<string, unknown>, key: string): string {
  let cursor: unknown = root;
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object") return key;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === "string" ? cursor : key;
}

function createZhScope(): MessageScope {
  const d: MessageScope["d"] = (value, options) =>
    new Intl.DateTimeFormat("zh-CN", options).format(
      typeof value === "number" ? new Date(value) : value,
    );
  const t: MessageScope["t"] = (key, named) => {
    let text = lookupMessage(zhCN as unknown as Record<string, unknown>, key);
    if (named) {
      for (const [name, value] of Object.entries(named)) {
        text = text.replaceAll(`{${name}}`, String(value));
      }
    }
    return text;
  };
  return {
    t,
    n: String,
    d,
    locale: () => "zh-CN",
    getSnapshot: () => ({ preference: "zh-CN", locale: "zh-CN" }),
    subscribe: () => () => {},
  };
}

describe("market-sync-status 状态映射与时间格式化", () => {
  it("按北京时间自然日决定展示时分秒还是月日时分", () => {
    const scope = createZhScope();
    // 2026-11-29 14:32:08 UTC+8
    const afternoon = Date.UTC(2026, 10, 29, 6, 32, 8);
    // 同日 14:35:00 UTC+8
    const sameDay = Date.UTC(2026, 10, 29, 6, 35, 0);
    // 次日 09:00:00 UTC+8
    const nextDay = Date.UTC(2026, 10, 30, 1, 0, 0);

    expect(isSameMarketDay(MARKETS.cn, afternoon, sameDay)).toBe(true);
    expect(isSameMarketDay(MARKETS.cn, afternoon, nextDay)).toBe(false);
    expect(formatSyncClock(MARKETS.cn, afternoon, sameDay, scope.d)).toBe("14:32:08");
    expect(formatSyncClock(MARKETS.cn, afternoon, nextDay, scope.d)).toBe("11/29 14:32");
    expect(formatSyncDateTime(MARKETS.cn, afternoon, scope.d)).toBe("2026/11/29 14:32:08");
  });
});

describe("resolveMarketSyncStatus", () => {
  it("只有没有交易状态的市场时显示定时更新，不停在同步中", () => {
    const input = { connected: true, hasError: false, syncFailed: false, signedIn: true, hasRealtimeSymbols: false };
    expect(resolveMarketSyncStatus({ ...input, marketStatus: "untracked" }).kind).toBe("timed");
    expect(resolveMarketSyncStatus({ ...input, marketStatus: null }).kind).toBe("syncing");
  });
});
