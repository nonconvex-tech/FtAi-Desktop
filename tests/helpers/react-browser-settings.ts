import { vi } from "vitest";
import type { BrowserSettingsServices } from "@/stores/react/browser-settings";
import type { FeatureAvailability, FeatureAvailabilityService } from "@/services/feature-availability.service";
import { applicationFixture, channel } from "./react-application";

type Snapshot = Readonly<Record<string, FeatureAvailability>>;

/** 远程可用性的替身：订阅时先给当前快照（同 `tsPlugins.availability`），`emit` 推一份新的。 */
export function featureAvailabilityChannel(initial?: Snapshot) {
  const handlers = new Set<(features: Snapshot) => void>();
  let current = initial;
  const service: FeatureAvailabilityService = {
    watch: vi.fn((handler: (features: Snapshot) => void) => {
      handlers.add(handler);
      if (current) handler(current);
      return () => { handlers.delete(handler); };
    }),
  };
  return {
    service, handlers,
    emit(features: Snapshot) { current = features; for (const handler of handlers) handler(features); },
  };
}
export function browserSettingsFixture() {
  const f = applicationFixture(),
    downloads = channel<[unknown]>("downloads", []),
    status = channel<[unknown]>("chrome", []),
    focus = channel<[boolean]>("focus", []);
  const guest = {
    ...f.services.browserRuntime.guest,
    querySuggestions: vi.fn(async () => ({ status: "ok", queries: [] })),
    cancelSuggestions: vi.fn(async () => {}),
    clearSuggestions: vi.fn(async () => {}),
    recordVisit: vi.fn(async () => true),
    annotateVisit: vi.fn(async () => true),
    listVisits: vi.fn(async () => []),
    searchVisits: vi.fn(async () => ({ queries: [], urls: [] })),
    removeVisits: vi.fn(async () => 1),
    clearVisits: vi.fn(async () => {}),
    getDownloadHistory: vi.fn(async () => []),
    performDownloadAction: vi.fn(async () => true),
    hasNavigationHistory: vi.fn(async () => false),
    saveNavigationHistory: vi.fn(async () => true),
    onDownloadEvent: downloads.subscribe,
  };
  const chrome = {
    ...f.services.browserRuntime.chrome,
    ensureHost: vi.fn(async () => ({ ok: true, data: null })),
    openExtensionsPage: vi.fn(async () => ({ ok: true, data: null })),
    openExtensionSettings: vi.fn(async () => ({ ok: true, data: null })),
    openWebStore: vi.fn(async () => ({ ok: true, data: null })),
    openDownload: vi.fn(async () => ({ ok: true, data: { ok: true } })),
    setEnabled: vi.fn(async () => ({ ok: true, data: null })),
    subscribe: vi.fn(async (handler) => status.subscribe(handler)),
  };
  // Chrome 部分跟随能力键 `@ftai/browser-extension` 的远程可用性。默认可用，要看「关着」的用例经 `availability.emit` 改成不可用。
  const availability = featureAvailabilityChannel({ "@ftai/browser-extension": { available: true, internalOnly: false } });
  const services = {
    persistence: f.services.foundation.persistence,
    guest,
    chrome,
    window: { onFocusChanged: focus.subscribe },
    storage: {
      getOrCreateDefault: vi.fn(async () => ({
        browserStorageId: "test",
        storageEngine: "electron_session",
        persistence: "persistent",
        sessionPartition: "persist:ftai-browser-test",
      })),
      clearDefault: vi.fn(async () => ({})),
    },
    permissions: {
      listSitePermissions: vi.fn(async () => []),
      revokeSitePermission: vi.fn(async () => {}),
    },
    local: {
      subscribe: vi.fn(async () => ({
        status: "ok",
        scannedAtMs: 1,
        services: [],
      })),
      unsubscribe: vi.fn(async () => {}),
      onChanged: vi.fn(() => vi.fn()),
    },
    openExternal: vi.fn(async () => {}),
  } as unknown as BrowserSettingsServices;
  return {
    ...f,
    services: { ...f.services, browserSettings: services, featureAvailability: availability.service },
    availability,
    settings: services,
    guest,
    chrome,
    downloads,
    status,
    focus,
  };
}
