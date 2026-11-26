import { test, expect } from "vitest";
import {
  BROWSER_TAB_SNAPSHOT_VERSION,
  applyBrowserPagePresentation,
  createBrowserTabShell,
  parseBrowserPagePresentationPatch,
} from "@/lib/browser/browser-state.ts";

const BROWSER_STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

test("Browser 标签壳只保存展示状态与稳定归属身份", () => {
  const tab = createBrowserTabShell({
    id: "browser-1",
    scopeKey: "chat:task-1",
    browserStorageId: BROWSER_STORAGE_ID,
  });

  expect(tab).toStrictEqual({
    id: "browser-1",
    scopeKey: "chat:task-1",
    browserStorageId: BROWSER_STORAGE_ID,
    url: "about:blank",
    title: "",
    faviconUrl: null,
    active: false,
    suspended: false,
    zoomPercent: 100,
    interactionMode: "browse",
    securityState: "unknown",
    mediaState: { audible: false, camera: false, microphone: false },
    snapshotVersion: BROWSER_TAB_SNAPSHOT_VERSION,
  });
  expect("cookie" in tab).toBe(false);
  expect("password" in tab).toBe(false);
  expect("pageText" in tab).toBe(false);
});

test("页面展示补丁采用严格白名单并拒绝秘密或未知字段", () => {
  const safe = parseBrowserPagePresentationPatch({
    title: "Example",
    securityState: "secure",
    mediaState: { audible: true, camera: false, microphone: false },
  });
  expect(safe.ok).toBe(true);

  const secret = parseBrowserPagePresentationPatch({
    title: "Example",
    cookie: "session=secret",
  });
  expect(secret).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_PRESENTATION_UNKNOWN_FIELD", field: "cookie" },
  });

  const nestedSecret = parseBrowserPagePresentationPatch({
    mediaState: {
      audible: false,
      camera: false,
      microphone: false,
      password: "secret",
    },
  });
  expect(nestedSecret.ok).toBe(false);
});

test("展示 URL 会移除认证信息，避免密码进入 App Shell 状态", () => {
  const result = parseBrowserPagePresentationPatch({
    url: "https://alice:password@example.com/path?q=1",
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.url).toBe("https://example.com/path?q=1");
});

test("页面展示更新不能改写标签、任务或 Browser Storage 身份", () => {
  const tab = createBrowserTabShell({
    id: "browser-1",
    scopeKey: "chat:task-1",
    browserStorageId: BROWSER_STORAGE_ID,
  });
  const parsed = parseBrowserPagePresentationPatch({
    url: "https://example.com",
    title: "Example Domain",
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;

  const updated = applyBrowserPagePresentation(tab, parsed.value);
  expect(updated.id).toBe(tab.id);
  expect(updated.scopeKey).toBe(tab.scopeKey);
  expect(updated.browserStorageId).toBe(tab.browserStorageId);
  expect(updated.url).toBe("https://example.com/");
  expect(updated.title).toBe("Example Domain");
});

test("Browser Storage 身份必须是规范 UUID v4", () => {
  expect(() => createBrowserTabShell({
    id: "browser-1",
    scopeKey: "chat:task-1",
    browserStorageId: "default-profile",
  })).toThrow(/browserStorageId/);
});
