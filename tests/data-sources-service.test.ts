import { beforeEach, describe, expect, it, vi } from "vitest";

/** 数据源在 Rust 宿主的核心插件上（ftaiDataSources.*），这里桩掉宿主的方法与翻译。 */
const remote = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/services/rust/data-sources.rust", () => ({ ftaiDataSources: remote }));
vi.mock("@/i18n", () => ({ translate: (key: string) => `t:${key}` }));

import {
  DataSourceRequestError,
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
});
