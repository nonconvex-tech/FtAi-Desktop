import { vi } from "vitest";
import type { BrowserSettingsServices } from "@/stores/react/browser-settings";
import { applicationFixture, channel } from "./react-application";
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
    subscribe: vi.fn(async (handler) => status.subscribe(handler)),
  };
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
    chromeEnabled: true,
  } as unknown as BrowserSettingsServices;
  return {
    ...f,
    services: { ...f.services, browserSettings: services },
    settings: services,
    guest,
    chrome,
    downloads,
    status,
    focus,
  };
}
