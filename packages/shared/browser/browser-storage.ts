import {
  findBrowserSecretField,
  firstUnknownBrowserField,
  isBrowserRecord,
  isBrowserSafeInteger,
  isBrowserStorageId,
} from "./browser-schema.ts";

export const BROWSER_STORAGE_ENGINE = "electron_session" as const;
export const BROWSER_STORAGE_PERSISTENCE = "persistent" as const;
export const BROWSER_STORAGE_PARTITION_PREFIX = "persist:ftai-browser-" as const;

export const BROWSER_STORAGE_DATA_CATEGORIES = [
  "cookies",
  "cache",
  "site_data",
] as const;

export const BROWSER_STORAGE_CLEAR_TIME_RANGES = ["all_time"] as const;

export type BrowserStorageDataCategory = typeof BROWSER_STORAGE_DATA_CATEGORIES[number];
export type BrowserStorageClearTimeRange = typeof BROWSER_STORAGE_CLEAR_TIME_RANGES[number];

export interface BrowserStorageDescriptor {
  browserStorageId: string;
  storageEngine: typeof BROWSER_STORAGE_ENGINE;
  persistence: typeof BROWSER_STORAGE_PERSISTENCE;
  sessionPartition: string;
}

export interface BrowserStorageClearRequest {
  browserStorageId: string;
  dataCategories: BrowserStorageDataCategory[];
  timeRange: BrowserStorageClearTimeRange;
}

export interface BrowserStorageClearResult extends BrowserStorageClearRequest {
  completedAtMs: number;
}

const CATEGORY_SET = new Set<BrowserStorageDataCategory>(BROWSER_STORAGE_DATA_CATEGORIES);

export function browserStoragePartition(browserStorageId: string): string {
  return `${BROWSER_STORAGE_PARTITION_PREFIX}${browserStorageId}`;
}

export function parseBrowserStorageDescriptor(value: unknown): BrowserStorageDescriptor | null {
  if (!isBrowserRecord(value) || findBrowserSecretField(value)) return null;
  if (firstUnknownBrowserField(value, [
    "browserStorageId",
    "storageEngine",
    "persistence",
    "sessionPartition",
  ])) return null;
  if (!isBrowserStorageId(value.browserStorageId)) return null;
  if (value.storageEngine !== BROWSER_STORAGE_ENGINE) return null;
  if (value.persistence !== BROWSER_STORAGE_PERSISTENCE) return null;
  if (value.sessionPartition !== browserStoragePartition(value.browserStorageId)) return null;
  return {
    browserStorageId: value.browserStorageId,
    storageEngine: BROWSER_STORAGE_ENGINE,
    persistence: BROWSER_STORAGE_PERSISTENCE,
    sessionPartition: value.sessionPartition,
  };
}

export function parseBrowserStorageClearRequest(value: unknown): BrowserStorageClearRequest | null {
  if (!isBrowserRecord(value) || findBrowserSecretField(value)) return null;
  if (firstUnknownBrowserField(value, ["browserStorageId", "dataCategories", "timeRange"])) {
    return null;
  }
  if (!isBrowserStorageId(value.browserStorageId)) return null;
  if (!Array.isArray(value.dataCategories) || value.dataCategories.length === 0) return null;
  const categories = value.dataCategories.filter(
    (item): item is BrowserStorageDataCategory => (
      typeof item === "string" && CATEGORY_SET.has(item as BrowserStorageDataCategory)
    ),
  );
  if (categories.length !== value.dataCategories.length) return null;
  if (new Set(categories).size !== categories.length) return null;
  if (value.timeRange !== "all_time") return null;
  return {
    browserStorageId: value.browserStorageId,
    dataCategories: categories,
    timeRange: "all_time",
  };
}

export function parseBrowserStorageClearResult(value: unknown): BrowserStorageClearResult | null {
  if (!isBrowserRecord(value) || findBrowserSecretField(value)) return null;
  if (firstUnknownBrowserField(value, [
    "browserStorageId",
    "dataCategories",
    "timeRange",
    "completedAtMs",
  ])) return null;
  const request = parseBrowserStorageClearRequest({
    browserStorageId: value.browserStorageId,
    dataCategories: value.dataCategories,
    timeRange: value.timeRange,
  });
  if (!request || !isBrowserSafeInteger(value.completedAtMs) || value.completedAtMs <= 0) {
    return null;
  }
  return { ...request, completedAtMs: value.completedAtMs };
}
