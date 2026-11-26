import {
  isBrowserZoomPercent,
  parseBrowserPagePresentationPatch,
  sanitizeBrowserDisplayUrl,
  type BrowserPagePresentationPatch,
} from "./browser-state.ts";
import {
  firstUnknownBrowserField,
  isBrowserIdentityPart,
  isBrowserRecord,
  isBrowserSafeInteger,
  isBrowserStorageId,
} from "@shared/browser/browser-schema";

export const BROWSER_IPC_PROTOCOL_VERSION = 1 as const;
export type BrowserIpcChannel = "page-to-host" | "host-to-page";

export interface BrowserIpcIdentity {
  windowLabel: string;
  scopeKey: string;
  tabId: string;
  browserStorageId: string;
  pageId: string;
  pageGeneration: number;
}

interface BrowserIpcEnvelope<C extends BrowserIpcChannel, K extends string, P> {
  protocolVersion: typeof BROWSER_IPC_PROTOCOL_VERSION;
  channel: C;
  messageId: string;
  sequence: number;
  issuedAtMs: number;
  identity: BrowserIpcIdentity;
  kind: K;
  payload: P;
}

export type BrowserPageLifecycleState =
  | "creating"
  | "loading"
  | "ready"
  | "hidden"
  | "crashed"
  | "closing"
  | "closed";

export type BrowserIpcMessage =
  | BrowserIpcEnvelope<"page-to-host", "browser.page.presentation", BrowserPagePresentationPatch>
  | BrowserIpcEnvelope<"page-to-host", "browser.page.navigation", {
      canGoBack: boolean;
      canGoForward: boolean;
      isLoading: boolean;
    }>
  | BrowserIpcEnvelope<"page-to-host", "browser.page.lifecycle", { state: BrowserPageLifecycleState }>
  | BrowserIpcEnvelope<"host-to-page", "browser.host.navigate", { url: string }>
  | BrowserIpcEnvelope<"host-to-page", "browser.host.reload", { ignoreCache: boolean }>
  | BrowserIpcEnvelope<"host-to-page", "browser.host.stop", Record<string, never>>
  | BrowserIpcEnvelope<"host-to-page", "browser.host.setVisibility", { visible: boolean }>
  | BrowserIpcEnvelope<"host-to-page", "browser.host.setZoom", { zoomPercent: number }>;

export type BrowserIpcErrorCode =
  | "BROWSER_IPC_MESSAGE_MALFORMED"
  | "BROWSER_IPC_PROTOCOL_UNSUPPORTED"
  | "BROWSER_IPC_CHANNEL_MISMATCH"
  | "BROWSER_IPC_IDENTITY_MISMATCH"
  | "BROWSER_IPC_PAGE_GENERATION_MISMATCH"
  | "BROWSER_IPC_MESSAGE_EXPIRED"
  | "BROWSER_IPC_MESSAGE_FROM_FUTURE"
  | "BROWSER_IPC_MESSAGE_REPLAYED"
  | "BROWSER_IPC_MESSAGE_ID_REUSED"
  | "BROWSER_IPC_MESSAGE_KIND_UNSUPPORTED"
  | "BROWSER_IPC_PAYLOAD_INVALID";

export interface BrowserIpcError {
  code: BrowserIpcErrorCode;
  field?: string;
}

export type BrowserIpcAcceptResult =
  | { ok: true; message: BrowserIpcMessage }
  | { ok: false; error: BrowserIpcError };

export interface BrowserIpcGuardOptions {
  channel: BrowserIpcChannel;
  maxMessageAgeMs?: number;
  maxFutureSkewMs?: number;
}

const ENVELOPE_FIELDS = [
  "protocolVersion",
  "channel",
  "messageId",
  "sequence",
  "issuedAtMs",
  "identity",
  "kind",
  "payload",
] as const;
const IDENTITY_FIELDS = [
  "windowLabel",
  "scopeKey",
  "tabId",
  "browserStorageId",
  "pageId",
  "pageGeneration",
] as const;
const IDENTITY_STRING_FIELDS = [
  "windowLabel",
  "scopeKey",
  "tabId",
  "pageId",
] as const;
const COMPARABLE_IDENTITY_STRING_FIELDS = [
  ...IDENTITY_STRING_FIELDS,
  "browserStorageId",
] as const;
const LIFECYCLE_STATES = new Set<BrowserPageLifecycleState>([
  "creating",
  "loading",
  "ready",
  "hidden",
  "crashed",
  "closing",
  "closed",
]);
const PAGE_TO_HOST_KINDS = new Set([
  "browser.page.presentation",
  "browser.page.navigation",
  "browser.page.lifecycle",
]);
const HOST_TO_PAGE_KINDS = new Set([
  "browser.host.navigate",
  "browser.host.reload",
  "browser.host.stop",
  "browser.host.setVisibility",
  "browser.host.setZoom",
]);
const MAX_TRACKED_MESSAGE_IDS = 2_048;

function reject(code: BrowserIpcErrorCode, field?: string): BrowserIpcAcceptResult {
  return { ok: false, error: { code, field } };
}

function parseIdentity(value: unknown): BrowserIpcIdentity | null {
  if (!isBrowserRecord(value) || firstUnknownBrowserField(value, IDENTITY_FIELDS)) return null;
  for (const field of IDENTITY_STRING_FIELDS) {
    if (!isBrowserIdentityPart(value[field])) return null;
  }
  if (!isBrowserStorageId(value.browserStorageId)) return null;
  if (!isBrowserSafeInteger(value.pageGeneration, 1)) return null;
  return {
    windowLabel: value.windowLabel as string,
    scopeKey: value.scopeKey as string,
    tabId: value.tabId as string,
    browserStorageId: value.browserStorageId as string,
    pageId: value.pageId as string,
    pageGeneration: value.pageGeneration,
  };
}

function strictPayload(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> | null {
  if (!isBrowserRecord(value) || firstUnknownBrowserField(value, fields)) return null;
  return value;
}

function payloadUnknownField(value: unknown, fields: readonly string[]): string | undefined {
  if (!isBrowserRecord(value)) return undefined;
  return firstUnknownBrowserField(value, fields) ?? undefined;
}

function parsePayload(
  kind: string,
  value: unknown,
): { ok: true; payload: BrowserIpcMessage["payload"] } | { ok: false; field?: string } | null {
  switch (kind) {
    case "browser.page.presentation": {
      const result = parseBrowserPagePresentationPatch(value);
      return result.ok
        ? { ok: true, payload: result.value }
        : { ok: false, field: result.error.field };
    }
    case "browser.page.navigation": {
      const fields = ["canGoBack", "canGoForward", "isLoading"] as const;
      const payload = strictPayload(value, fields);
      if (
        !payload
        || typeof payload.canGoBack !== "boolean"
        || typeof payload.canGoForward !== "boolean"
        || typeof payload.isLoading !== "boolean"
      ) return { ok: false, field: payloadUnknownField(value, fields) };
      return {
        ok: true,
        payload: {
          canGoBack: payload.canGoBack,
          canGoForward: payload.canGoForward,
          isLoading: payload.isLoading,
        },
      };
    }
    case "browser.page.lifecycle": {
      const fields = ["state"] as const;
      const payload = strictPayload(value, fields);
      if (
        !payload
        || typeof payload.state !== "string"
        || !LIFECYCLE_STATES.has(payload.state as BrowserPageLifecycleState)
      ) return { ok: false, field: payloadUnknownField(value, fields) ?? "state" };
      return { ok: true, payload: { state: payload.state as BrowserPageLifecycleState } };
    }
    case "browser.host.navigate": {
      const fields = ["url"] as const;
      const payload = strictPayload(value, fields);
      const url = payload ? sanitizeBrowserDisplayUrl(payload.url) : null;
      if (!payload || !url) return { ok: false, field: payloadUnknownField(value, fields) ?? "url" };
      return { ok: true, payload: { url } };
    }
    case "browser.host.reload": {
      const fields = ["ignoreCache"] as const;
      const payload = strictPayload(value, fields);
      if (!payload || typeof payload.ignoreCache !== "boolean") {
        return { ok: false, field: payloadUnknownField(value, fields) ?? "ignoreCache" };
      }
      return { ok: true, payload: { ignoreCache: payload.ignoreCache } };
    }
    case "browser.host.stop": {
      const payload = strictPayload(value, []);
      return payload ? { ok: true, payload: {} } : { ok: false, field: payloadUnknownField(value, []) };
    }
    case "browser.host.setVisibility": {
      const fields = ["visible"] as const;
      const payload = strictPayload(value, fields);
      if (!payload || typeof payload.visible !== "boolean") {
        return { ok: false, field: payloadUnknownField(value, fields) ?? "visible" };
      }
      return { ok: true, payload: { visible: payload.visible } };
    }
    case "browser.host.setZoom": {
      const fields = ["zoomPercent"] as const;
      const payload = strictPayload(value, fields);
      if (!payload || !isBrowserZoomPercent(payload.zoomPercent)) {
        return { ok: false, field: payloadUnknownField(value, fields) ?? "zoomPercent" };
      }
      return { ok: true, payload: { zoomPercent: payload.zoomPercent } };
    }
    default:
      return null;
  }
}

/**
 * 一个 Guard 只绑定一个页面 generation。页面导航重建后必须创建新 Guard，旧页面消息
 * 因 generation 不匹配直接失败；校验失败不会推进 sequence，避免恶意坏包阻断后续合法消息。
 */
export class BrowserIpcGuard {
  private readonly expectedIdentity: BrowserIpcIdentity;
  private readonly channel: BrowserIpcChannel;
  private readonly maxMessageAgeMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly acceptedMessageIds = new Set<string>();
  private readonly acceptedMessageIdQueue: string[] = [];
  private lastAcceptedSequence = -1;

  constructor(expectedIdentity: BrowserIpcIdentity, options: BrowserIpcGuardOptions) {
    this.expectedIdentity = { ...expectedIdentity };
    this.channel = options.channel;
    this.maxMessageAgeMs = options.maxMessageAgeMs ?? 30_000;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? 5_000;
  }

  accept(value: unknown, nowMs = Date.now()): BrowserIpcAcceptResult {
    if (!isBrowserRecord(value)) return reject("BROWSER_IPC_MESSAGE_MALFORMED");
    const unknownEnvelopeField = firstUnknownBrowserField(value, ENVELOPE_FIELDS);
    if (unknownEnvelopeField) {
      return reject("BROWSER_IPC_MESSAGE_MALFORMED", unknownEnvelopeField);
    }
    if (value.protocolVersion !== BROWSER_IPC_PROTOCOL_VERSION) {
      return reject("BROWSER_IPC_PROTOCOL_UNSUPPORTED", "protocolVersion");
    }
    if (value.channel !== this.channel) {
      return reject("BROWSER_IPC_CHANNEL_MISMATCH", "channel");
    }
    if (
      !isBrowserIdentityPart(value.messageId)
      || !isBrowserSafeInteger(value.sequence)
      || !isBrowserSafeInteger(value.issuedAtMs)
      || typeof value.kind !== "string"
    ) return reject("BROWSER_IPC_MESSAGE_MALFORMED");

    const identity = parseIdentity(value.identity);
    if (!identity) return reject("BROWSER_IPC_MESSAGE_MALFORMED", "identity");
    for (const field of COMPARABLE_IDENTITY_STRING_FIELDS) {
      if (identity[field] !== this.expectedIdentity[field]) {
        return reject("BROWSER_IPC_IDENTITY_MISMATCH", field);
      }
    }
    if (identity.pageGeneration !== this.expectedIdentity.pageGeneration) {
      return reject("BROWSER_IPC_PAGE_GENERATION_MISMATCH", "pageGeneration");
    }
    if (nowMs - value.issuedAtMs > this.maxMessageAgeMs) {
      return reject("BROWSER_IPC_MESSAGE_EXPIRED", "issuedAtMs");
    }
    if (value.issuedAtMs - nowMs > this.maxFutureSkewMs) {
      return reject("BROWSER_IPC_MESSAGE_FROM_FUTURE", "issuedAtMs");
    }

    const allowedKinds = this.channel === "page-to-host" ? PAGE_TO_HOST_KINDS : HOST_TO_PAGE_KINDS;
    if (!allowedKinds.has(value.kind)) {
      return reject("BROWSER_IPC_MESSAGE_KIND_UNSUPPORTED", "kind");
    }
    const parsedPayload = parsePayload(value.kind, value.payload);
    if (parsedPayload === null) {
      return reject("BROWSER_IPC_MESSAGE_KIND_UNSUPPORTED", "kind");
    }
    if (!parsedPayload.ok) return reject("BROWSER_IPC_PAYLOAD_INVALID", parsedPayload.field);
    if (value.sequence <= this.lastAcceptedSequence) {
      return reject("BROWSER_IPC_MESSAGE_REPLAYED", "sequence");
    }
    if (this.acceptedMessageIds.has(value.messageId)) {
      return reject("BROWSER_IPC_MESSAGE_ID_REUSED", "messageId");
    }

    this.lastAcceptedSequence = value.sequence;
    this.acceptedMessageIds.add(value.messageId);
    this.acceptedMessageIdQueue.push(value.messageId);
    // sequence 永久阻止旧包重放；ID 集合只保留近期相关窗口，避免长期开页导致无界增长。
    if (this.acceptedMessageIdQueue.length > MAX_TRACKED_MESSAGE_IDS) {
      const expiredMessageId = this.acceptedMessageIdQueue.shift();
      if (expiredMessageId) this.acceptedMessageIds.delete(expiredMessageId);
    }
    return {
      ok: true,
      message: {
        protocolVersion: BROWSER_IPC_PROTOCOL_VERSION,
        channel: this.channel,
        messageId: value.messageId,
        sequence: value.sequence,
        issuedAtMs: value.issuedAtMs,
        identity,
        kind: value.kind,
        payload: parsedPayload.payload,
      } as BrowserIpcMessage,
    };
  }
}
