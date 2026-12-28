import { vi } from "vitest";
import Decimal from "decimal.js";
import { createApplication } from "@/stores/react/application";
import { applicationFixture, hostSession } from "./react-application";
import type { PersonalSettingsServices } from "@/stores/react/personal-settings";
import type { ModelsSettingsServices } from "@/stores/react/models-settings";
import type { DataSourcesSettingsServices } from "@/stores/react/data-sources-settings";
import type { worktreeService } from "@/services/worktree.service";
import type { PersonalizationServices } from "@/stores/react/personalization";
import { DEFAULT_PERSONALIZATION } from "@/stores/react/personalization";
export async function settingsFixture() {
  const f = applicationFixture();
  const personal: PersonalSettingsServices = {
    auth: {
      ...f.services.auth,
      startSignIn: vi.fn(async () => ({
        id: "sign-in",
        loginUrl: "https://example.test",
      })),
      cancelSignIn: vi.fn(async () => {}),
      switchCompany: vi.fn(async () => ({
        id: "user",
        name: "User",
        email: "user@test",
      })),
      updateSignature: vi.fn(async () => {}),
      logout: vi.fn(async () => {}),
    },
    memory: {
      isEnabled: vi.fn(async () => true),
      setEnabled: vi.fn(async () => {}),
      isAutoConsolidateEnabled: vi.fn(async () => true),
      setAutoConsolidateEnabled: vi.fn(async () => {}),
    },
    quota: vi.fn(async () => ({
      accountKind: "individual",
      periodStart: new Date("2026-10-01"),
      periodEnd: new Date("2026-11-01"),
      grantedCredits: new Decimal(100),
      availableCredits: new Decimal(75),
      requestCount: 3,
      exhausted: false,
    })),
    creditRecords: vi.fn(async () => ({ records: [], total: 0 })),
    plans: vi.fn(async () => ({ companies: {} })),
    sso: {
      status: vi.fn(async () => ({ connected: false })),
      origins: vi.fn(async () => []),
      setOrigins: vi.fn(async (value) => value),
      connect: vi.fn(async () => ({ connected: true })),
      cancel: vi.fn(async () => {}),
      disconnect: vi.fn(async () => ({ connected: false })),
    },
    probe: vi.fn(async () => ({ verdict: "reachable" }) as never),
    openExternal: vi.fn(async () => {}),
    version: vi.fn(async () => "1.2.3"),
  };
  const models: ModelsSettingsServices = {
    provider: {
      ...f.services.provider,
      refreshManagedModels: vi.fn(async () => {}),
      detectMagpie: vi.fn(async () => ({ port: 3425, version: "test" })),
      saveCustomProvider: vi.fn(async () => "custom"),
      deleteCustomProvider: vi.fn(async () => {}),
      discoverModels: vi.fn(async () => [{ id: "proof-model" }]),
    },
    openExternal: vi.fn(async () => {}),
  };
  const data: DataSourcesSettingsServices = {
    data: {
      getDataSourceMarket: vi.fn(async () => ({ sources: [] })),
      installDataSource: vi.fn(),
      uninstallDataSource: vi.fn(async () => {}),
      setDataSourceEnabled: vi.fn(async () => ({})),
      setDataSourceCategoryEnabled: vi.fn(async () => ({})),
      onDataSourcesChanged: vi.fn(() => () => {}),
    },
    credentials: {
      status: vi.fn(async () => ({ sourceId: "proof", configuredFields: [] })),
      set: vi.fn(async () => ({
        sourceId: "proof",
        configuredFields: ["token"],
      })),
      clear: vi.fn(async () => ({ sourceId: "proof", configuredFields: [] })),
    },
  };
  const network = {
    network: {
      config: vi.fn(async () => ({
        mode: "system" as const,
        url: null,
        username: null,
        noProxy: "",
        hasPassword: false,
        resolved: [],
        systemUsesPac: false,
        socksUnsupported: false,
      })),
      setConfig: vi.fn(async () => ({
        mode: "off" as const,
        url: null,
        username: null,
        noProxy: "",
        hasPassword: false,
        resolved: [],
        systemUsesPac: false,
        socksUnsupported: false,
      })),
      probe: vi.fn(async () => ({ verdict: "reachable" }) as never),
    },
    preferences: {
      networkTestUrl: vi.fn((fallback: string) => fallback),
      setNetworkTestUrl: vi.fn(),
    },
  };
  const personalization = {
    personalization: {
      get: vi.fn(async () => ({ ...DEFAULT_PERSONALIZATION })),
      set: vi.fn(async (settings) => settings),
      instructions: vi.fn(async () => ({ path: "/host/AGENTS.md", content: "", maxChars: 8000 })),
      setInstructions: vi.fn(async (content: string) => ({ path: "/host/AGENTS.md", content: content.trim() ? content : "", maxChars: 8000 })),
    },
    memory: {
      accountInfo: vi.fn(async () => ({ slot: "local", signedIn: false })),
      list: vi.fn(async () => []),
      read: vi.fn(async () => ({ content: "", truncated: false })),
      remove: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      previewConsolidation: vi.fn(async () => ({
        previewId: "preview-1",
        scope: "account" as const,
        summary: "",
        upserts: [],
        deletes: [],
        unchangedCount: 0,
        hasChanges: false,
      })),
      applyConsolidation: vi.fn(async () => ({
        created: 0,
        updated: 0,
        deleted: 0,
        summary: "",
      })),
      cancelConsolidation: vi.fn(async () => {}),
    },
  } satisfies PersonalizationServices;
  const worktree = {
    root: vi.fn(async () => "/managed"),
    listManaged: vi.fn(async () => []),
  } as unknown as typeof worktreeService;
  const app = createApplication({
    ...f.services,
    personalSettings: personal,
    personalization,
    modelsSettings: models,
    dataSourcesSettings: data,
    networkSettings: network,
    worktreeSettings: {
      worktree,
      persistence: f.services.foundation.persistence,
    },
    importSettings: {
      importer: {
        onStatus: () => () => {},
        localStates: vi.fn(async () => ({ sessions: {}, pinnedProjectIds: [] })),
        report: vi.fn(async () => null),
        rerun: vi.fn(async () => {}),
        importerActive: vi.fn(async () => true),
      } as never,
      persistence: f.services.foundation.persistence,
      refresh: async () => {},
    },
  });
  await app.ready;
  f.events.account.emit({
    user: {
      id: "user",
      name: "User",
      email: "user@test",
      availableCompanies: [{ id: "company", name: "Company" }],
    },
    internal: false,
    stale: false,
    signIn: null,
    modelsFailure: null,
  });
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession("a", { archived: true }), hostSession("b")],
    sideChats: [],
  });
  await app.foundation.preferences.setLocale("zh-CN");
  return { ...f, app, personal, personalization, models, data, network };
}
