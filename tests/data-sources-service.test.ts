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

  it("宿主的失败一律带着错误码抛出，认识的码换成界面文案", async () => {
    remote.list.mockRejectedValueOnce(fail("ftai-data-sources/unsupported-protocol", { sourceId: "demo", protocolVersion: 9 }));
    const error = await listDataSources().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataSourceRequestError);
    expect((error as DataSourceRequestError).code).toBe("ftai-data-sources/unsupported-protocol");
    expect((error as DataSourceRequestError).message).toBe("t:dataSources.errors.unsupportedProtocol");

    remote.list.mockRejectedValueOnce(fail("disconnected"));
    const other = await listDataSources().catch((e: unknown) => e);
    expect((other as DataSourceRequestError).code).toBe("disconnected");
  });
});
