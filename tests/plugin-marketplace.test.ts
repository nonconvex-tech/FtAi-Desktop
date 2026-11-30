import { describe, expect, test, vi } from "vitest";

/** 能力包市场目录经 Rust 宿主核心插件 packs 的 `ftaiPacks.market` 获取，这里桩掉它的方法。 */
const packs = vi.hoisted(() => ({ market: vi.fn() }));
vi.mock("@/services/rust/packs.rust", () => ({ ftaiPacks: packs }));

import {
  compareVersions,
  fetchMarketplaceCatalog,
  MarketplaceError,
  marketplaceErrorCode,
} from "@/services/plugin-marketplace.service";
import { RustHostError } from "@/services/rust/rust-client";

describe("compareVersions 版本号比较", () => {
  test("版本号正常比较大小", () => {
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.1", "1.0.0")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
    expect(compareVersions("1.2.0", "1.1.9")).toBe(1);
    expect(compareVersions("2.0.0", "1.99.99")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
  });

  test("能够正确处理带 v 前缀和预发布后缀的版本", () => {
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("V2.1.0", "v2.0.9")).toBe(1);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-rc.1", "0.9.0")).toBe(1);
  });

  test("缺失或空版本号时安全回退", () => {
    expect(compareVersions("", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "")).toBe(1);
    expect(compareVersions("", "")).toBe(0);
  });
});

describe("fetchMarketplaceCatalog 经宿主取能力包市场", () => {
  test("透传 refresh 参数并直接返回宿主算好的 PackMarket 目录", async () => {
    const mockMarket = {
      categories: [
        { id: "productivity", name: { "zh-CN": "协同效率", "en-US": "Productivity" } },
      ],
      packs: [
        {
          name: "notion",
          locales: {
            "zh-CN": { displayName: "Notion", description: "Notion 集成" },
          },
          category: "productivity",
          preinstalled: true,
          versions: [
            {
              version: "1.1.0",
              source: {
                type: "npm" as const,
                package: "@ftai-packs/notion",
                integrity: "sha512-abc",
              },
              capabilities: { skills: 1, mcpServers: 1, apps: 0, hooks: 0, hasStdioMcp: false },
              withdrawn: false,
              compatible: true,
            },
          ],
          status: "notInstalled" as const,
          managedByMarket: false,
          installedId: null,
          installedScope: null,
          installedVersion: null,
          targetVersion: "1.1.0",
          installedWithdrawn: false,
        },
      ],
    };
    packs.market.mockResolvedValueOnce(mockMarket);

    const catalog = await fetchMarketplaceCatalog({ refresh: true });
    expect(packs.market).toHaveBeenCalledWith(true, undefined);
    expect(catalog).toEqual(mockMarket);
  });

  test("宿主的 market-unavailable 错误码映射为 MarketplaceError(unavailable)，其余归为 fetch_failed", async () => {
    packs.market.mockRejectedValueOnce(
      new RustHostError("ftai-packs/market-unavailable", "unavailable", { message: "HTTP 502" }),
    );
    const error = await fetchMarketplaceCatalog().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(MarketplaceError);
    expect(error).toMatchObject({ code: "unavailable", message: "HTTP 502" });
    expect(marketplaceErrorCode(error)).toBe("unavailable");

    packs.market.mockRejectedValueOnce(new RustHostError("disconnected", "gone", {}));
    const fallback = await fetchMarketplaceCatalog().catch((err: unknown) => err);
    expect(fallback).toMatchObject({ code: "fetch_failed" });
    expect(marketplaceErrorCode(fallback)).toBe("fetch_failed");
  });
});
