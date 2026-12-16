import type { PersistenceService } from "../../types/persistence.ts";
import {
  BROWSER_TAB_SNAPSHOT_VERSION,
  createBrowserTabShell,
  parseBrowserTabShell,
  type BrowserTabShell,
} from "./browser-state.ts";
import {
  findBrowserSecretField,
  firstUnknownBrowserField,
  isBrowserIdentityPart,
  isBrowserRecord,
  isBrowserSafeInteger,
} from "@shared/browser/browser-schema";

export const BROWSER_SNAPSHOT_VERSION = 1 as const;
const BROWSER_SNAPSHOT_STORAGE_PREFIX = "browser.scope-snapshot:";

export interface BrowserSnapshotV1 {
  version: typeof BROWSER_SNAPSHOT_VERSION;
  scopeKey: string;
  savedAtMs: number;
  tabs: BrowserTabShell[];
}

export type BrowserSnapshotErrorCode =
  | "BROWSER_SNAPSHOT_INVALID_DATA"
  | "BROWSER_SNAPSHOT_SECRET_FIELD"
  | "BROWSER_SNAPSHOT_SCOPE_MISMATCH"
  | "BROWSER_SNAPSHOT_VERSION_UNSUPPORTED";

export interface BrowserSnapshotError {
  code: BrowserSnapshotErrorCode;
  field?: string;
}

export type BrowserSnapshotParseResult =
  | { ok: true; snapshot: BrowserSnapshotV1; migrated: boolean }
  | { ok: false; error: BrowserSnapshotError };

export type BrowserSnapshotSaveResult =
  | { ok: true }
  | { ok: false; error: BrowserSnapshotError };

export type BrowserSnapshotLoadResult =
  | { status: "missing" }
  | { status: "loaded"; snapshot: BrowserSnapshotV1; migrated: boolean }
  | { status: "removed"; error: BrowserSnapshotError };

type BrowserSnapshotPersistence = Pick<PersistenceService, "get" | "set" | "remove" | "keys">;

const CURRENT_SNAPSHOT_FIELDS = ["version", "scopeKey", "savedAtMs", "tabs"] as const;
const LEGACY_SNAPSHOT_FIELDS = ["scopeKey", "savedAtMs", "tabs"] as const;
const LEGACY_TAB_FIELDS = [
  "id",
  "browserStorageId",
  "url",
  "title",
  "faviconUrl",
  "active",
  "suspended",
  "zoomPercent",
  "interactionMode",
  "securityState",
  "mediaState",
] as const;

function invalidSnapshot(field?: string): BrowserSnapshotParseResult {
  return { ok: false, error: { code: "BROWSER_SNAPSHOT_INVALID_DATA", field } };
}

/** 单个快照最多保留的标签数。 */
const MAX_SNAPSHOT_TABS = 128;

/** 新旧快照共用的头部校验：未知字段、scopeKey 格式与归属；通过时返回 null。 */
function validateSnapshotHeader(
  value: Record<string, unknown>,
  expectedScopeKey: string,
  knownFields: readonly string[],
): BrowserSnapshotParseResult | null {
  const unknownField = firstUnknownBrowserField(value, knownFields);
  if (unknownField) return invalidSnapshot(unknownField);
  if (!isBrowserIdentityPart(value.scopeKey)) return invalidSnapshot("scopeKey");
  if (value.scopeKey !== expectedScopeKey) {
    return {
      ok: false,
      error: { code: "BROWSER_SNAPSHOT_SCOPE_MISMATCH", field: "scopeKey" },
    };
  }
  return null;
}

function validateSnapshotTabs(value: unknown, scopeKey: string): BrowserTabShell[] | null {
  if (!Array.isArray(value) || value.length > MAX_SNAPSHOT_TABS) return null;
  const tabs: BrowserTabShell[] = [];
  const tabIds = new Set<string>();
  let activeCount = 0;
  for (const item of value) {
    const parsed = parseBrowserTabShell(item);
    if (!parsed.ok || parsed.value.scopeKey !== scopeKey || tabIds.has(parsed.value.id)) return null;
    tabIds.add(parsed.value.id);
    if (parsed.value.active) activeCount += 1;
    if (activeCount > 1) return null;
    tabs.push(parsed.value);
  }
  return tabs;
}

function parseCurrentSnapshot(
  value: Record<string, unknown>,
  expectedScopeKey: string,
): BrowserSnapshotParseResult {
  const headerError = validateSnapshotHeader(value, expectedScopeKey, CURRENT_SNAPSHOT_FIELDS);
  if (headerError) return headerError;
  if (!isBrowserSafeInteger(value.savedAtMs)) return invalidSnapshot("savedAtMs");
  const tabs = validateSnapshotTabs(value.tabs, expectedScopeKey);
  if (!tabs) return invalidSnapshot("tabs");
  return {
    ok: true,
    migrated: false,
    snapshot: {
      version: BROWSER_SNAPSHOT_VERSION,
      scopeKey: expectedScopeKey,
      savedAtMs: value.savedAtMs,
      tabs,
    },
  };
}

function migrateLegacySnapshot(
  value: Record<string, unknown>,
  expectedScopeKey: string,
): BrowserSnapshotParseResult {
  const headerError = validateSnapshotHeader(value, expectedScopeKey, LEGACY_SNAPSHOT_FIELDS);
  if (headerError) return headerError;
  if (!isBrowserSafeInteger(value.savedAtMs) || !Array.isArray(value.tabs) || value.tabs.length > MAX_SNAPSHOT_TABS) {
    return invalidSnapshot("legacySnapshot");
  }

  const tabs: BrowserTabShell[] = [];
  const tabIds = new Set<string>();
  let activeCount = 0;
  for (const item of value.tabs) {
    if (!isBrowserRecord(item)) return invalidSnapshot("tabs");
    const unknownTabField = firstUnknownBrowserField(item, LEGACY_TAB_FIELDS);
    if (unknownTabField) return invalidSnapshot(unknownTabField);
    try {
      const tab = createBrowserTabShell({
        id: item.id as string,
        scopeKey: expectedScopeKey,
        browserStorageId: item.browserStorageId as string,
        url: item.url as string | undefined,
        title: item.title as string | undefined,
        faviconUrl: item.faviconUrl as string | null | undefined,
        active: item.active as boolean | undefined,
        suspended: item.suspended as boolean | undefined,
        zoomPercent: item.zoomPercent as number | undefined,
        interactionMode: item.interactionMode as "browse" | "comment" | undefined,
        securityState: item.securityState as BrowserTabShell["securityState"] | undefined,
        mediaState: item.mediaState as BrowserTabShell["mediaState"] | undefined,
      });
      if (tabIds.has(tab.id)) return invalidSnapshot("id");
      tabIds.add(tab.id);
      if (tab.active) activeCount += 1;
      if (activeCount > 1) return invalidSnapshot("active");
      tabs.push(tab);
    } catch {
      return invalidSnapshot("tabs");
    }
  }

  return {
    ok: true,
    migrated: true,
    snapshot: {
      version: BROWSER_SNAPSHOT_VERSION,
      scopeKey: expectedScopeKey,
      savedAtMs: value.savedAtMs,
      tabs,
    },
  };
}

/**
 * 恢复输入可能来自旧客户端、手工修改或损坏 localStorage。
 * 先阻断秘密字段和未知未来版本，再迁移已知旧格式，所有失败都由仓储层删除。
 */
export function parseBrowserSnapshot(
  value: unknown,
  expectedScopeKey: string,
): BrowserSnapshotParseResult {
  const secretField = findBrowserSecretField(value);
  if (secretField) {
    return {
      ok: false,
      error: { code: "BROWSER_SNAPSHOT_SECRET_FIELD", field: secretField },
    };
  }
  if (!isBrowserRecord(value)) return invalidSnapshot();
  if ("version" in value) {
    if (value.version !== BROWSER_SNAPSHOT_VERSION) {
      return {
        ok: false,
        error: { code: "BROWSER_SNAPSHOT_VERSION_UNSUPPORTED", field: "version" },
      };
    }
    return parseCurrentSnapshot(value, expectedScopeKey);
  }
  return migrateLegacySnapshot(value, expectedScopeKey);
}

export function createBrowserSnapshot(
  scopeKey: string,
  tabs: readonly BrowserTabShell[],
  savedAtMs = Date.now(),
): BrowserSnapshotV1 {
  const candidate = {
    version: BROWSER_SNAPSHOT_VERSION,
    scopeKey,
    savedAtMs,
    tabs: tabs.map((tab) => ({
      ...tab,
      mediaState: { ...tab.mediaState },
      snapshotVersion: BROWSER_TAB_SNAPSHOT_VERSION,
    })),
  };
  const parsed = parseBrowserSnapshot(candidate, scopeKey);
  if (!parsed.ok) {
    throw new TypeError(`Invalid Browser snapshot field: ${parsed.error.field ?? "value"}`);
  }
  return parsed.snapshot;
}

export function browserSnapshotStorageKey(scopeKey: string): string {
  return `${BROWSER_SNAPSHOT_STORAGE_PREFIX}${encodeURIComponent(scopeKey)}`;
}

const INVALID_PERSISTED_VALUE = { invalidBrowserSnapshot: true } as const;

export async function loadBrowserSnapshot(
  persistence: BrowserSnapshotPersistence,
  scopeKey: string,
): Promise<BrowserSnapshotLoadResult> {
  const key = browserSnapshotStorageKey(scopeKey);
  const keys = await persistence.keys();
  if (!keys.includes(key)) return { status: "missing" };

  const value = await persistence.get<unknown>(key, INVALID_PERSISTED_VALUE);
  const parsed = parseBrowserSnapshot(value, scopeKey);
  if (!parsed.ok) {
    // 无效数据必须立即删除，避免每次启动都重复进入失败恢复路径。
    await persistence.remove(key);
    return { status: "removed", error: parsed.error };
  }
  if (parsed.migrated) await persistence.set(key, parsed.snapshot);
  return {
    status: "loaded",
    snapshot: parsed.snapshot,
    migrated: parsed.migrated,
  };
}

export async function saveBrowserSnapshot(
  persistence: BrowserSnapshotPersistence,
  scopeKey: string,
  value: unknown,
): Promise<BrowserSnapshotSaveResult> {
  const parsed = parseBrowserSnapshot(value, scopeKey);
  if (!parsed.ok) return parsed;
  await persistence.set(browserSnapshotStorageKey(scopeKey), parsed.snapshot);
  return { ok: true };
}
