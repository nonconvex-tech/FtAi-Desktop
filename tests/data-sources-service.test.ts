import { beforeEach, describe, expect, it, vi } from "vitest";

/** 数据源在 Rust 宿主的核心插件上（ftaiDataSources.*），这里桩掉宿主的方法与翻译。 */
const remote = vi.hoisted(() => ({ list: vi.fn(), installPackage: vi.fn(), market: vi.fn() }));
vi.mock("@/services/rust/data-sources.rust", () => ({ ftaiDataSources: remote }));
vi.mock("@/i18n", () => ({ translate: (key: string) => `t:${key}` }));

import {
  DataSourceRequestError,
  getDataSourceMarket,
  installDataSource,
  listDataSources,
} from "@/services/data-sources.service";
import { RustHostError } from "@/services/rust/rust-client";

const fail = (code: string, details: Record<string, unknown> = {}) => new RustHostError(code, code, details);

describe("数据源包服务经宿主调用", () => {
  beforeEach(() => vi.clearAllMocks());

  it("宿主的稳定错误码翻译成界面文案，原始码留在 cause 上；其余错误带着码抛出", async () => {
    remote.list.mockRejectedValueOnce(fail("ftai-data-sources/unsupported-protocol", { sourceId: "demo", protocolVersion: 9 }));
    const error = await listDataSources().catch((e: Error & { cause?: unknown }) => e);
    expect(error.message).toBe("t:dataSources.errors.unsupportedProtocol");
    expect(error.cause).toBe("ftai-data-sources/unsupported-protocol");

    remote.list.mockRejectedValueOnce(fail("disconnected"));
    await expect(listDataSources()).rejects.toBeInstanceOf(DataSourceRequestError);
  });

  it("安装只交源 id，版本与包由宿主按市场目录定；市场上没有时翻成文案", async () => {
    remote.installPackage.mockResolvedValueOnce({ id: "demo" });
    await expect(installDataSource("demo")).resolves.toEqual({ id: "demo" });
    expect(remote.installPackage).toHaveBeenCalledWith("demo");
    remote.installPackage.mockRejectedValueOnce(fail("ftai-data-sources/not-in-market", { sourceId: "demo" }));
    await expect(installDataSource("demo")).rejects.toThrow("t:dataSources.errors.notInMarket");
  });

  it("市场目录按要求刷新，取不到时翻成文案", async () => {
    remote.market.mockResolvedValueOnce({ sources: [] });
    await expect(getDataSourceMarket(true)).resolves.toEqual({ sources: [] });
    expect(remote.market).toHaveBeenCalledWith(true);
    remote.market.mockRejectedValueOnce(fail("ftai-data-sources/market-unavailable"));
    await expect(getDataSourceMarket(false)).rejects.toThrow("t:dataSources.errors.marketUnavailable");
  });
});
