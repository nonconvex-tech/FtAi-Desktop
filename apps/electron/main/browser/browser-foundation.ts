import {
  BrowserStorageManager,
  type BrowserStorageErrorCode,
} from "./browser-storage.js";
import {
  BROWSER_FOUNDATION_PROTOCOL_VERSION,
  type BrowserDiagnosticEvent,
  type BrowserDiagnosticEventKind,
  type BrowserDiagnosticIdentity,
  type BrowserDiagnosticResult,
  type BrowserDiagnosticsSnapshot,
  type BrowserFeatureDecision,
  type BrowserFeatureSnapshot,
  type BrowserFoundationStatus,
} from "@shared/browser/browser-foundation";

/** 与共享类型里的 `capacity: 200` 对应：诊断只保留最近这么多条生命周期元数据。 */
const MAX_BROWSER_DIAGNOSTIC_EVENTS = 200;

function parseFlagValue(value: string | undefined): boolean | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
}

function parseBuildFlag(value: string | undefined, defaultValue: boolean): boolean {
  const parsed = parseFlagValue(value);
  if (parsed !== null) return parsed;
  return value !== undefined ? false : defaultValue;
}

function isEmergencyDisabled(envName: string): boolean {
  const envVal = process.env[envName];
  if (envVal !== undefined) {
    const parsed = parseFlagValue(envVal);
    return parsed !== null ? parsed : true;
  }
  return false;
}

interface BrowserBuildFlags {
  browser: boolean;
  agent: boolean;
  dataImport: boolean;
  pageEnhancement: boolean;
  advancedAutomation: boolean;
}

interface BrowserEmergencyFlags {
  browser: boolean;
  agent: boolean;
  dataImport: boolean;
  pageEnhancement: boolean;
  advancedAutomation: boolean;
}

class BrowserDiagnosticsRingBuffer {
  private events: BrowserDiagnosticEvent[] = [];
  private droppedCount = 0;
  private sequenceCounter = 0;

  push(
    kind: BrowserDiagnosticEventKind,
    result: BrowserDiagnosticResult,
    reasonCode: string | null = null,
    identity: BrowserDiagnosticIdentity | null = null
  ): void {
    this.sequenceCounter += 1;
    const event: BrowserDiagnosticEvent = {
      sequence: this.sequenceCounter,
      occurredAtMs: Date.now(),
      kind,
      result,
      reasonCode,
      identity,
    };

    if (this.events.length >= MAX_BROWSER_DIAGNOSTIC_EVENTS) {
      this.events.shift();
      this.droppedCount += 1;
    }
    this.events.push(event);
  }

  snapshot(): BrowserDiagnosticsSnapshot {
    return {
      protocolVersion: BROWSER_FOUNDATION_PROTOCOL_VERSION,
      capacity: MAX_BROWSER_DIAGNOSTIC_EVENTS,
      droppedEventCount: this.droppedCount,
      events: [...this.events],
    };
  }
}

export class BrowserFoundationManager {
  private storageManager: BrowserStorageManager;
  private diagnostics = new BrowserDiagnosticsRingBuffer();

  constructor(storageManager?: BrowserStorageManager) {
    this.storageManager = storageManager || new BrowserStorageManager();
    const policy = this.resolvePolicy();
    this.diagnostics.push(
      "foundation_policy_initialized",
      policy.browser.enabled ? "success" : "disabled",
      policy.browser.reasonCode
    );
  }

  private resolvePolicy(): BrowserFeatureSnapshot {
    // 跨平台策略：Electron 架构在各平台上均支持 Chromium 原生沙箱
    const platformSupported = true;

    const buildFlags: BrowserBuildFlags = {
      browser: parseBuildFlag(process.env.FTAI_BROWSER_ENABLED, true),
      agent: parseBuildFlag(process.env.FTAI_BROWSER_AGENT_ENABLED, false),
      dataImport: parseBuildFlag(process.env.FTAI_BROWSER_DATA_IMPORT_ENABLED, false),
      pageEnhancement: parseBuildFlag(process.env.FTAI_BROWSER_PAGE_ENHANCEMENT_ENABLED, false),
      advancedAutomation: parseBuildFlag(process.env.FTAI_BROWSER_ADVANCED_AUTOMATION_ENABLED, false),
    };

    const emergencyFlags: BrowserEmergencyFlags = {
      browser: isEmergencyDisabled("FTAI_BROWSER_EMERGENCY_DISABLED"),
      agent: isEmergencyDisabled("FTAI_BROWSER_AGENT_EMERGENCY_DISABLED"),
      dataImport: isEmergencyDisabled("FTAI_BROWSER_DATA_IMPORT_EMERGENCY_DISABLED"),
      pageEnhancement: isEmergencyDisabled("FTAI_BROWSER_PAGE_ENHANCEMENT_EMERGENCY_DISABLED"),
      advancedAutomation: isEmergencyDisabled("FTAI_BROWSER_ADVANCED_AUTOMATION_EMERGENCY_DISABLED"),
    };

    const resolveFeature = (
      buildEnabled: boolean,
      emergencyDisabled: boolean,
      parentEnabled = true
    ): BrowserFeatureDecision => {
      if (!platformSupported) {
        return { enabled: false, reasonCode: "browser_platform_unsupported" };
      }
      if (emergencyDisabled) {
        return { enabled: false, reasonCode: "browser_feature_emergency_disabled" };
      }
      if (!buildEnabled) {
        return { enabled: false, reasonCode: "browser_feature_build_disabled" };
      }
      if (!parentEnabled) {
        return { enabled: false, reasonCode: "browser_feature_dependency_disabled" };
      }
      return { enabled: true, reasonCode: null };
    };

    const browser = resolveFeature(buildFlags.browser, emergencyFlags.browser, true);
    const agent = resolveFeature(buildFlags.agent, emergencyFlags.agent, browser.enabled);
    const dataImport = resolveFeature(buildFlags.dataImport, emergencyFlags.dataImport, browser.enabled);
    const pageEnhancement = resolveFeature(buildFlags.pageEnhancement, emergencyFlags.pageEnhancement, browser.enabled);
    const advancedAutomation = resolveFeature(buildFlags.advancedAutomation, emergencyFlags.advancedAutomation, browser.enabled);

    return {
      browser,
      agent,
      dataImport,
      pageEnhancement,
      advancedAutomation,
    };
  }

  isBrowserEnabled(): boolean {
    return this.resolvePolicy().browser.enabled;
  }

  getStatus(): BrowserFoundationStatus {
    const features = this.resolvePolicy();

    if (!features.browser.enabled) {
      const reasonCode = features.browser.reasonCode;
      this.diagnostics.push("foundation_status_checked", "disabled", reasonCode);
      return {
        protocolVersion: BROWSER_FOUNDATION_PROTOCOL_VERSION,
        availability: "disabled",
        reasonCode,
        detailCode: null,
        features,
        browserStorage: null,
      };
    }

    this.diagnostics.push("foundation_status_checked", "success", null);

    try {
      const prepared = this.storageManager.prepareDefault();
      this.diagnostics.push("storage_ready", "success", null);
      return {
        protocolVersion: BROWSER_FOUNDATION_PROTOCOL_VERSION,
        availability: "ready",
        reasonCode: null,
        detailCode: null,
        features,
        browserStorage: prepared.descriptor,
      };
    } catch (error: unknown) {
      const detailCode = (error as { code?: BrowserStorageErrorCode }).code || "browser_storage_unavailable";
      this.diagnostics.push("storage_failed", "failed", detailCode);
      return {
        protocolVersion: BROWSER_FOUNDATION_PROTOCOL_VERSION,
        availability: "unavailable",
        reasonCode: "browser_storage_unavailable",
        detailCode,
        features,
        browserStorage: null,
      };
    }
  }

  exportDiagnostics(): BrowserDiagnosticsSnapshot {
    return this.diagnostics.snapshot();
  }

  getStorageManager(): BrowserStorageManager {
    return this.storageManager;
  }
}
