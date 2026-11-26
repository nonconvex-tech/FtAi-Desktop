import { test, expect } from "vitest";
import {
  parseBrowserDiagnosticsSnapshot,
  parseBrowserFoundationStatus,
} from "@shared/browser/browser-foundation";

const STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

function decision(enabled: boolean, reasonCode: string | null = null) {
  return { enabled, reasonCode };
}

function features(browserEnabled = true) {
  return {
    browser: decision(
      browserEnabled,
      browserEnabled ? null : "browser_feature_build_disabled",
    ),
    agent: decision(false, "browser_feature_build_disabled"),
    dataImport: decision(false, "browser_feature_build_disabled"),
    pageEnhancement: decision(false, "browser_feature_build_disabled"),
    advancedAutomation: decision(false, "browser_feature_build_disabled"),
  };
}

test("Browser ready 状态必须同时具备总开关与规范 Electron Session 身份", () => {
  const parsed = parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "ready",
    reasonCode: null,
    detailCode: null,
    features: features(),
    browserStorage: {
      browserStorageId: STORAGE_ID,
      storageEngine: "electron_session",
      persistence: "persistent",
      sessionPartition: `persist:ftai-browser-${STORAGE_ID}`,
    },
  });
  expect(parsed?.availability).toBe("ready");
  expect(parsed?.browserStorage?.browserStorageId).toBe(STORAGE_ID);
});

test("总开关关闭时所有子能力失败关闭且不能夹带 Storage", () => {
  const disabled = parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "disabled",
    reasonCode: "browser_feature_build_disabled",
    detailCode: null,
    features: features(false),
    browserStorage: null,
  });
  expect(disabled?.availability).toBe("disabled");

  expect(parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "disabled",
    reasonCode: "browser_feature_emergency_disabled",
    detailCode: null,
    features: features(false),
    browserStorage: null,
  })).toBe(null);

  const contradictory = features(false);
  contradictory.agent = decision(true);
  expect(parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "disabled",
    reasonCode: "browser_feature_build_disabled",
    detailCode: null,
    features: contradictory,
    browserStorage: null,
  })).toBe(null);

  const impossibleChildReason = features();
  impossibleChildReason.agent = decision(false, "browser_storage_unavailable");
  expect(parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "ready",
    reasonCode: null,
    detailCode: null,
    features: impossibleChildReason,
    browserStorage: {
      browserStorageId: STORAGE_ID,
      storageEngine: "electron_session",
      persistence: "persistent",
      sessionPartition: `persist:ftai-browser-${STORAGE_ID}`,
    },
  })).toBe(null);
});

test("Storage 失败是可解释 unavailable，不接受错误原文或伪造 ready", () => {
  const unavailable = parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "unavailable",
    reasonCode: "browser_storage_unavailable",
    detailCode: "browser_storage_root_unavailable",
    features: features(),
    browserStorage: null,
  });
  expect(unavailable?.detailCode).toBe("browser_storage_root_unavailable");

  expect(parseBrowserFoundationStatus({
    protocolVersion: 1,
    availability: "unavailable",
    reasonCode: "browser_storage_unavailable",
    detailCode: "failed to open /Users/me/private",
    features: features(),
    browserStorage: null,
  })).toBe(null);
});

test("基础诊断只接受有界、单调且不含页面内容的结构", () => {
  const parsed = parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [
      {
        sequence: 1,
        occurredAtMs: 1_000,
        kind: "foundation_policy_initialized",
        result: "success",
        reasonCode: null,
        identity: null,
      },
      {
        sequence: 2,
        occurredAtMs: 1_001,
        kind: "page_shown",
        result: "success",
        reasonCode: null,
        identity: {
          windowLabel: "main",
          tabId: "browser-1",
          pageId: "page-1",
          pageGeneration: 1,
        },
      },
    ],
  });
  expect(parsed?.events.length).toBe(2);

  expect(parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [{
      sequence: 1,
      occurredAtMs: 1_000,
      kind: "page_shown",
      result: "success",
      reasonCode: null,
      identity: null,
      url: "https://private.example/account",
    }],
  })).toBe(null);
});

test("诊断拒绝乱序、超容量、未知事件和秘密字段", () => {
  const event = (sequence: number) => ({
    sequence,
    occurredAtMs: 1_000 + sequence,
    kind: "storage_ready",
    result: "success",
    reasonCode: null,
    identity: null,
  });
  expect(parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [event(2), event(1)],
  })).toBe(null);
  expect(parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [{ ...event(1), kind: "page_dom_snapshot", password: "secret" }],
  })).toBe(null);
  expect(parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [{
      ...event(1),
      kind: "page_shown",
      identity: {
        windowLabel: "main",
        tabId: "https://private.example/account",
        pageId: "page-1",
        pageGeneration: 1,
      },
    }],
  })).toBe(null);
  expect(parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [{ ...event(1), result: "failed", reasonCode: null }],
  })).toBe(null);
  expect(parseBrowserDiagnosticsSnapshot({
    protocolVersion: 1,
    capacity: 200,
    droppedEventCount: 0,
    events: [{
      ...event(1),
      identity: {
        windowLabel: "main",
        tabId: "tab-1",
        pageId: "page-1",
        pageGeneration: 1,
      },
    }],
  })).toBe(null);
});
