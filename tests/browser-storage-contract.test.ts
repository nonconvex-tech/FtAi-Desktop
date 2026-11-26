import { describe, expect, it } from "vitest";
import {
  browserStoragePartition,
  parseBrowserStorageClearRequest,
  parseBrowserStorageClearResult,
  parseBrowserStorageDescriptor,
} from "@shared/browser/browser-storage";

const STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

describe("Browser Storage 公共契约", () => {
  it("只接受与 UUID 严格绑定的持久 Electron Session", () => {
    const descriptor = {
      browserStorageId: STORAGE_ID,
      storageEngine: "electron_session",
      persistence: "persistent",
      sessionPartition: browserStoragePartition(STORAGE_ID),
    };
    expect(parseBrowserStorageDescriptor(descriptor)).toEqual(descriptor);
    expect(parseBrowserStorageDescriptor({
      ...descriptor,
      sessionPartition: "persist:ftai-browser-other",
    })).toBeNull();
    expect(parseBrowserStorageDescriptor({
      browserStorageId: STORAGE_ID,
      dataStoreKind: "wk_website_data_store",
      minimumMacOSMajor: 14,
    })).toBeNull();
  });

  it("清理请求只接受非空、不重复的已知分类和全部时间", () => {
    expect(parseBrowserStorageClearRequest({
      browserStorageId: STORAGE_ID,
      dataCategories: ["cookies", "cache", "site_data"],
      timeRange: "all_time",
    })).toEqual({
      browserStorageId: STORAGE_ID,
      dataCategories: ["cookies", "cache", "site_data"],
      timeRange: "all_time",
    });
    expect(parseBrowserStorageClearRequest({
      browserStorageId: STORAGE_ID,
      dataCategories: [],
      timeRange: "all_time",
    })).toBeNull();
    expect(parseBrowserStorageClearRequest({
      browserStorageId: STORAGE_ID,
      dataCategories: ["cache", "cache"],
      timeRange: "all_time",
    })).toBeNull();
    expect(parseBrowserStorageClearRequest({
      browserStorageId: STORAGE_ID,
      dataCategories: ["cache"],
      timeRange: "last_hour",
    })).toBeNull();
  });

  it("清理结果必须包含合法完成时间且不能夹带额外字段", () => {
    const result = {
      browserStorageId: STORAGE_ID,
      dataCategories: ["cache"],
      timeRange: "all_time",
      completedAtMs: 1_700_000_000_000,
    };
    expect(parseBrowserStorageClearResult(result)).toEqual(result);
    expect(parseBrowserStorageClearResult({ ...result, completedAtMs: 0 })).toBeNull();
    expect(parseBrowserStorageClearResult({ ...result, path: "/private/data" })).toBeNull();
  });
});
