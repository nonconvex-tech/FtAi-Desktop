import {
  firstUnknownBrowserField,
  isBrowserIdentityPart,
  isBrowserRecord,
  isBrowserStorageId,
} from "@shared/browser/browser-schema";

export const BROWSER_TAB_SNAPSHOT_VERSION = 1 as const;

export type BrowserInteractionMode = "browse" | "comment";
export type BrowserSecurityState = "unknown" | "secure" | "insecure" | "certificate-error";

export interface BrowserMediaState {
  audible: boolean;
  camera: boolean;
  microphone: boolean;
}

/** Child Webview 可以上报给 App Shell 的全部页面展示字段。 */
export interface BrowserPagePresentationState {
  url: string;
  title: string;
  faviconUrl: string | null;
  securityState: BrowserSecurityState;
  mediaState: BrowserMediaState;
}

export type BrowserPagePresentationPatch = Partial<BrowserPagePresentationState>;

export interface BrowserTabShell extends BrowserPagePresentationState {
  id: string;
  scopeKey: string;
  browserStorageId: string;
  active: boolean;
  suspended: boolean;
  zoomPercent: number;
  interactionMode: BrowserInteractionMode;
  snapshotVersion: typeof BROWSER_TAB_SNAPSHOT_VERSION;
}

export type BrowserPresentationErrorCode =
  | "BROWSER_PRESENTATION_INVALID_SHAPE"
  | "BROWSER_PRESENTATION_EMPTY"
  | "BROWSER_PRESENTATION_UNKNOWN_FIELD"
  | "BROWSER_PRESENTATION_INVALID_FIELD";

export interface BrowserPresentationError {
  code: BrowserPresentationErrorCode;
  field?: string;
}

export type BrowserPresentationParseResult =
  | { ok: true; value: BrowserPagePresentationPatch }
  | { ok: false; error: BrowserPresentationError };

export type BrowserTabShellParseResult =
  | { ok: true; value: BrowserTabShell }
  | { ok: false; error: BrowserPresentationError };

export interface CreateBrowserTabShellInput {
  id: string;
  scopeKey: string;
  browserStorageId: string;
  url?: string;
  title?: string;
  faviconUrl?: string | null;
  active?: boolean;
  suspended?: boolean;
  zoomPercent?: number;
  interactionMode?: BrowserInteractionMode;
  securityState?: BrowserSecurityState;
  mediaState?: BrowserMediaState;
}

const PRESENTATION_FIELDS = [
  "url",
  "title",
  "faviconUrl",
  "securityState",
  "mediaState",
] as const;

const TAB_SHELL_FIELDS = [
  "id",
  "scopeKey",
  "browserStorageId",
  ...PRESENTATION_FIELDS,
  "active",
  "suspended",
  "zoomPercent",
  "interactionMode",
  "snapshotVersion",
] as const;

const SECURITY_STATES = new Set<BrowserSecurityState>([
  "unknown",
  "secure",
  "insecure",
  "certificate-error",
]);
const INTERACTION_MODES = new Set<BrowserInteractionMode>(["browse", "comment"]);

function invalidPresentation(field?: string): { ok: false; error: BrowserPresentationError } {
  return { ok: false, error: { code: "BROWSER_PRESENTATION_INVALID_FIELD", field } };
}

function isBoundedString(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.length <= maximumLength;
}

/**
 * URL 是允许进入标签壳的展示状态，但 HTTP(S) userinfo 可能直接包含密码。
 * 统一在信任边界移除认证信息，后续状态、日志和快照都只处理脱敏结果。
 */
export function sanitizeBrowserDisplayUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 32_768) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseFaviconUrl(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 65_536) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parseMediaState(value: unknown): BrowserMediaState | null {
  if (!isBrowserRecord(value)) return null;
  const unknownField = firstUnknownBrowserField(value, ["audible", "camera", "microphone"]);
  if (unknownField) return null;
  if (
    typeof value.audible !== "boolean"
    || typeof value.camera !== "boolean"
    || typeof value.microphone !== "boolean"
  ) return null;
  return {
    audible: value.audible,
    camera: value.camera,
    microphone: value.microphone,
  };
}

export function isBrowserZoomPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 25 && value <= 500;
}

export function parseBrowserPagePresentationPatch(
  value: unknown,
): BrowserPresentationParseResult {
  if (!isBrowserRecord(value)) {
    return { ok: false, error: { code: "BROWSER_PRESENTATION_INVALID_SHAPE" } };
  }
  const unknownField = firstUnknownBrowserField(value, PRESENTATION_FIELDS);
  if (unknownField) {
    return {
      ok: false,
      error: { code: "BROWSER_PRESENTATION_UNKNOWN_FIELD", field: unknownField },
    };
  }
  if (Object.keys(value).length === 0) {
    return { ok: false, error: { code: "BROWSER_PRESENTATION_EMPTY" } };
  }

  const patch: BrowserPagePresentationPatch = {};
  if ("url" in value) {
    const url = sanitizeBrowserDisplayUrl(value.url);
    if (!url) return invalidPresentation("url");
    patch.url = url;
  }
  if ("title" in value) {
    if (!isBoundedString(value.title, 4_096)) return invalidPresentation("title");
    patch.title = value.title;
  }
  if ("faviconUrl" in value) {
    const faviconUrl = parseFaviconUrl(value.faviconUrl);
    if (faviconUrl === undefined) return invalidPresentation("faviconUrl");
    patch.faviconUrl = faviconUrl;
  }
  if ("securityState" in value) {
    if (typeof value.securityState !== "string" || !SECURITY_STATES.has(value.securityState as BrowserSecurityState)) {
      return invalidPresentation("securityState");
    }
    patch.securityState = value.securityState as BrowserSecurityState;
  }
  if ("mediaState" in value) {
    const mediaState = parseMediaState(value.mediaState);
    if (!mediaState) return invalidPresentation("mediaState");
    patch.mediaState = mediaState;
  }
  return { ok: true, value: patch };
}

export function parseBrowserTabShell(value: unknown): BrowserTabShellParseResult {
  if (!isBrowserRecord(value)) {
    return { ok: false, error: { code: "BROWSER_PRESENTATION_INVALID_SHAPE" } };
  }
  const unknownField = firstUnknownBrowserField(value, TAB_SHELL_FIELDS);
  if (unknownField) {
    return {
      ok: false,
      error: { code: "BROWSER_PRESENTATION_UNKNOWN_FIELD", field: unknownField },
    };
  }
  if (
    !isBrowserIdentityPart(value.id)
    || !isBrowserIdentityPart(value.scopeKey)
  ) return invalidPresentation("identity");
  if (!isBrowserStorageId(value.browserStorageId)) {
    return invalidPresentation("browserStorageId");
  }

  const presentation = parseBrowserPagePresentationPatch({
    url: value.url,
    title: value.title,
    faviconUrl: value.faviconUrl,
    securityState: value.securityState,
    mediaState: value.mediaState,
  });
  if (!presentation.ok) return presentation;
  if (
    typeof value.active !== "boolean"
    || typeof value.suspended !== "boolean"
    || !isBrowserZoomPercent(value.zoomPercent)
    || typeof value.interactionMode !== "string"
    || !INTERACTION_MODES.has(value.interactionMode as BrowserInteractionMode)
    || value.snapshotVersion !== BROWSER_TAB_SNAPSHOT_VERSION
  ) return invalidPresentation("runtimeState");

  return {
    ok: true,
    value: {
      id: value.id,
      scopeKey: value.scopeKey,
      browserStorageId: value.browserStorageId,
      url: presentation.value.url as string,
      title: presentation.value.title as string,
      faviconUrl: presentation.value.faviconUrl as string | null,
      active: value.active,
      suspended: value.suspended,
      zoomPercent: value.zoomPercent,
      interactionMode: value.interactionMode as BrowserInteractionMode,
      securityState: presentation.value.securityState as BrowserSecurityState,
      mediaState: presentation.value.mediaState as BrowserMediaState,
      snapshotVersion: BROWSER_TAB_SNAPSHOT_VERSION,
    },
  };
}

export function createBrowserTabShell(input: CreateBrowserTabShellInput): BrowserTabShell {
  const candidate: BrowserTabShell = {
    id: input.id,
    scopeKey: input.scopeKey,
    browserStorageId: input.browserStorageId,
    url: input.url ?? "about:blank",
    title: input.title ?? "",
    faviconUrl: input.faviconUrl ?? null,
    active: input.active ?? false,
    suspended: input.suspended ?? false,
    zoomPercent: input.zoomPercent ?? 100,
    interactionMode: input.interactionMode ?? "browse",
    securityState: input.securityState ?? "unknown",
    mediaState: input.mediaState ?? { audible: false, camera: false, microphone: false },
    snapshotVersion: BROWSER_TAB_SNAPSHOT_VERSION,
  };
  const parsed = parseBrowserTabShell(candidate);
  if (!parsed.ok) {
    throw new TypeError(`Invalid BrowserTabShell field: ${parsed.error.field ?? "value"}`);
  }
  return parsed.value;
}

export function applyBrowserPagePresentation(
  tab: BrowserTabShell,
  patch: BrowserPagePresentationPatch,
): BrowserTabShell {
  return {
    ...tab,
    ...patch,
    mediaState: patch.mediaState ? { ...patch.mediaState } : tab.mediaState,
  };
}
