import {
  findBrowserSecretField,
  firstUnknownBrowserField,
  isBrowserIdentityPart,
  isBrowserRecord,
  isBrowserSafeInteger,
} from "./browser-schema.ts";
import {
  parseBrowserStorageDescriptor,
  type BrowserStorageDescriptor,
} from "./browser-storage.ts";

export const BROWSER_FOUNDATION_PROTOCOL_VERSION = 1 as const;

export type BrowserFoundationReasonCode =
  | "browser_feature_build_disabled"
  | "browser_feature_emergency_disabled"
  | "browser_feature_dependency_disabled"
  | "browser_platform_unsupported"
  | "browser_storage_unavailable";

export interface BrowserFeatureDecision {
  enabled: boolean;
  reasonCode: BrowserFoundationReasonCode | null;
}

export interface BrowserFeatureSnapshot {
  browser: BrowserFeatureDecision;
  agent: BrowserFeatureDecision;
  dataImport: BrowserFeatureDecision;
  pageEnhancement: BrowserFeatureDecision;
  advancedAutomation: BrowserFeatureDecision;
}

export type BrowserFoundationStorage = BrowserStorageDescriptor;

export type BrowserAvailability = "ready" | "disabled" | "unavailable";

export interface BrowserFoundationStatus {
  protocolVersion: typeof BROWSER_FOUNDATION_PROTOCOL_VERSION;
  availability: BrowserAvailability;
  reasonCode: BrowserFoundationReasonCode | null;
  detailCode: string | null;
  features: BrowserFeatureSnapshot;
  browserStorage: BrowserFoundationStorage | null;
}

export type BrowserDiagnosticEventKind =
  | "foundation_policy_initialized"
  | "foundation_status_checked"
  | "storage_ready"
  | "storage_failed"
  | "page_creating"
  | "page_attached"
  | "page_shown"
  | "page_hidden"
  | "page_closed"
  | "page_crashed"
  | "page_restored";

export type BrowserDiagnosticResult = "success" | "disabled" | "failed";

export interface BrowserDiagnosticIdentity {
  windowLabel: string;
  tabId: string;
  pageId: string;
  pageGeneration: number;
}

export interface BrowserDiagnosticEvent {
  sequence: number;
  occurredAtMs: number;
  kind: BrowserDiagnosticEventKind;
  result: BrowserDiagnosticResult;
  reasonCode: string | null;
  identity: BrowserDiagnosticIdentity | null;
}

export interface BrowserDiagnosticsSnapshot {
  protocolVersion: typeof BROWSER_FOUNDATION_PROTOCOL_VERSION;
  capacity: 200;
  droppedEventCount: number;
  events: BrowserDiagnosticEvent[];
}

const FOUNDATION_REASONS = new Set<BrowserFoundationReasonCode>([
  "browser_feature_build_disabled",
  "browser_feature_emergency_disabled",
  "browser_feature_dependency_disabled",
  "browser_platform_unsupported",
  "browser_storage_unavailable",
]);
const AVAILABILITIES = new Set<BrowserAvailability>(["ready", "disabled", "unavailable"]);
const DIAGNOSTIC_KINDS = new Set<BrowserDiagnosticEventKind>([
  "foundation_policy_initialized",
  "foundation_status_checked",
  "storage_ready",
  "storage_failed",
  "page_creating",
  "page_attached",
  "page_shown",
  "page_hidden",
  "page_closed",
  "page_crashed",
  "page_restored",
]);
const DIAGNOSTIC_RESULTS = new Set<BrowserDiagnosticResult>([
  "success",
  "disabled",
  "failed",
]);
const PAGE_DIAGNOSTIC_KINDS = new Set<BrowserDiagnosticEventKind>([
  "page_creating",
  "page_attached",
  "page_shown",
  "page_hidden",
  "page_closed",
  "page_crashed",
  "page_restored",
]);
const STABLE_CODE_PATTERN = /^[a-z][a-z0-9_]{0,127}$/;
const DIAGNOSTIC_IDENTITY_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

function parseReasonCode(value: unknown): BrowserFoundationReasonCode | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || !FOUNDATION_REASONS.has(value as BrowserFoundationReasonCode)) {
    return undefined;
  }
  return value as BrowserFoundationReasonCode;
}

function parseFeatureDecision(value: unknown): BrowserFeatureDecision | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, ["enabled", "reasonCode"])) return null;
  if (typeof value.enabled !== "boolean") return null;
  const reasonCode = parseReasonCode(value.reasonCode);
  if (reasonCode === undefined) return null;
  if (reasonCode === "browser_storage_unavailable") return null;
  if (value.enabled !== (reasonCode === null)) return null;
  return { enabled: value.enabled, reasonCode };
}

function parseFeatureSnapshot(value: unknown): BrowserFeatureSnapshot | null {
  if (!isBrowserRecord(value)) return null;
  const fields = [
    "browser",
    "agent",
    "dataImport",
    "pageEnhancement",
    "advancedAutomation",
  ] as const;
  if (firstUnknownBrowserField(value, fields)) return null;
  const browser = parseFeatureDecision(value.browser);
  const agent = parseFeatureDecision(value.agent);
  const dataImport = parseFeatureDecision(value.dataImport);
  const pageEnhancement = parseFeatureDecision(value.pageEnhancement);
  const advancedAutomation = parseFeatureDecision(value.advancedAutomation);
  if (!browser || !agent || !dataImport || !pageEnhancement || !advancedAutomation) return null;
  if (browser.reasonCode === "browser_feature_dependency_disabled") return null;
  const children = [agent, dataImport, pageEnhancement, advancedAutomation];
  if (children.some((item) => item.reasonCode === "browser_platform_unsupported")) return null;
  // 子能力永远依赖总开关；后端或旧版本返回矛盾状态时前端必须失败关闭。
  if (!browser.enabled && children.some((item) => item.enabled)) {
    return null;
  }
  if (browser.enabled && children.some((item) => item.reasonCode === "browser_feature_dependency_disabled")) {
    return null;
  }
  return { browser, agent, dataImport, pageEnhancement, advancedAutomation };
}

function parseStorage(value: unknown): BrowserFoundationStorage | null {
  return parseBrowserStorageDescriptor(value);
}

/** Electron Main 的返回仍跨越 IPC 边界，必须严格验证后才能进入 App Shell 状态。 */
export function parseBrowserFoundationStatus(value: unknown): BrowserFoundationStatus | null {
  if (!isBrowserRecord(value) || findBrowserSecretField(value)) return null;
  const fields = [
    "protocolVersion",
    "availability",
    "reasonCode",
    "detailCode",
    "features",
    "browserStorage",
  ] as const;
  if (firstUnknownBrowserField(value, fields)) return null;
  if (value.protocolVersion !== BROWSER_FOUNDATION_PROTOCOL_VERSION) return null;
  if (typeof value.availability !== "string" || !AVAILABILITIES.has(value.availability as BrowserAvailability)) {
    return null;
  }
  const availability = value.availability as BrowserAvailability;
  const reasonCode = parseReasonCode(value.reasonCode);
  if (reasonCode === undefined) return null;
  const features = parseFeatureSnapshot(value.features);
  if (!features) return null;
  const detailCode = value.detailCode === null
    ? null
    : typeof value.detailCode === "string" && STABLE_CODE_PATTERN.test(value.detailCode)
      ? value.detailCode
      : undefined;
  if (detailCode === undefined) return null;
  const browserStorage = value.browserStorage === null ? null : parseStorage(value.browserStorage);
  if (value.browserStorage !== null && !browserStorage) return null;

  if (availability === "ready") {
    if (!features.browser.enabled || reasonCode !== null || detailCode !== null || !browserStorage) return null;
  } else if (availability === "disabled") {
    if (features.browser.enabled || reasonCode === null || reasonCode === "browser_storage_unavailable") return null;
    if (reasonCode !== features.browser.reasonCode) return null;
    if (detailCode !== null || browserStorage !== null) return null;
  } else {
    if (!features.browser.enabled || reasonCode !== "browser_storage_unavailable") return null;
    if (!detailCode?.startsWith("browser_storage_") || browserStorage !== null) return null;
  }

  return {
    protocolVersion: BROWSER_FOUNDATION_PROTOCOL_VERSION,
    availability,
    reasonCode,
    detailCode,
    features,
    browserStorage,
  };
}

function parseDiagnosticIdentity(value: unknown): BrowserDiagnosticIdentity | null {
  if (!isBrowserRecord(value)) return null;
  if (firstUnknownBrowserField(value, ["windowLabel", "tabId", "pageId", "pageGeneration"])) {
    return null;
  }
  if (
    !isBrowserIdentityPart(value.windowLabel)
    || !DIAGNOSTIC_IDENTITY_PATTERN.test(value.windowLabel)
    || !isBrowserIdentityPart(value.tabId)
    || !DIAGNOSTIC_IDENTITY_PATTERN.test(value.tabId)
    || !isBrowserIdentityPart(value.pageId)
    || !DIAGNOSTIC_IDENTITY_PATTERN.test(value.pageId)
    || !isBrowserSafeInteger(value.pageGeneration, 1)
  ) return null;
  return {
    windowLabel: value.windowLabel,
    tabId: value.tabId,
    pageId: value.pageId,
    pageGeneration: value.pageGeneration,
  };
}

function parseDiagnosticEvent(value: unknown): BrowserDiagnosticEvent | null {
  if (!isBrowserRecord(value)) return null;
  const fields = ["sequence", "occurredAtMs", "kind", "result", "reasonCode", "identity"] as const;
  if (firstUnknownBrowserField(value, fields)) return null;
  if (!isBrowserSafeInteger(value.sequence, 1) || !isBrowserSafeInteger(value.occurredAtMs)) return null;
  if (typeof value.kind !== "string" || !DIAGNOSTIC_KINDS.has(value.kind as BrowserDiagnosticEventKind)) {
    return null;
  }
  if (typeof value.result !== "string" || !DIAGNOSTIC_RESULTS.has(value.result as BrowserDiagnosticResult)) {
    return null;
  }
  const reasonCode = value.reasonCode === null
    ? null
    : typeof value.reasonCode === "string" && STABLE_CODE_PATTERN.test(value.reasonCode)
      ? value.reasonCode
      : undefined;
  if (reasonCode === undefined) return null;
  const identity = value.identity === null ? null : parseDiagnosticIdentity(value.identity);
  if (value.identity !== null && !identity) return null;
  // 页面事件必须带非内容身份；基础事件不得伪装成某个页面的行为。
  if (PAGE_DIAGNOSTIC_KINDS.has(value.kind as BrowserDiagnosticEventKind) !== (identity !== null)) {
    return null;
  }
  if ((value.result === "success") !== (reasonCode === null)) return null;
  return {
    sequence: value.sequence,
    occurredAtMs: value.occurredAtMs,
    kind: value.kind as BrowserDiagnosticEventKind,
    result: value.result as BrowserDiagnosticResult,
    reasonCode,
    identity,
  };
}

export function parseBrowserDiagnosticsSnapshot(value: unknown): BrowserDiagnosticsSnapshot | null {
  if (!isBrowserRecord(value) || findBrowserSecretField(value)) return null;
  if (firstUnknownBrowserField(value, ["protocolVersion", "capacity", "droppedEventCount", "events"])) {
    return null;
  }
  if (
    value.protocolVersion !== BROWSER_FOUNDATION_PROTOCOL_VERSION
    || value.capacity !== 200
    || !isBrowserSafeInteger(value.droppedEventCount)
    || !Array.isArray(value.events)
    || value.events.length > value.capacity
  ) return null;
  const events: BrowserDiagnosticEvent[] = [];
  let previousSequence = 0;
  for (const candidate of value.events) {
    const event = parseDiagnosticEvent(candidate);
    if (!event || event.sequence <= previousSequence) return null;
    events.push(event);
    previousSequence = event.sequence;
  }
  return {
    protocolVersion: BROWSER_FOUNDATION_PROTOCOL_VERSION,
    capacity: 200,
    droppedEventCount: value.droppedEventCount,
    events,
  };
}
