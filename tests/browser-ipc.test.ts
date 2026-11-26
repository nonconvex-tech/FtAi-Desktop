import { test, expect } from "vitest";
import {
  BROWSER_IPC_PROTOCOL_VERSION,
  BrowserIpcGuard,
  type BrowserIpcIdentity,
} from "@/lib/browser/browser-ipc.ts";

const identity: BrowserIpcIdentity = {
  windowLabel: "main",
  scopeKey: "chat:task-1",
  tabId: "browser-1",
  browserStorageId: "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60",
  pageId: "page-1",
  pageGeneration: 3,
};

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: BROWSER_IPC_PROTOCOL_VERSION,
    channel: "page-to-host",
    messageId: "message-1",
    sequence: 1,
    issuedAtMs: 10_000,
    identity: { ...identity },
    kind: "browser.page.presentation",
    payload: { title: "Example", url: "https://example.com" },
    ...overrides,
  };
}

test("版本化判别联合接受身份完整且 payload 安全的消息", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
  const result = guard.accept(message(), 10_100);

  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.message.kind).toBe("browser.page.presentation");
  expect(result.message.identity.pageGeneration).toBe(3);
});

test("窗口、任务、标签、Storage 与页面身份任一不匹配都失败关闭", () => {
  const fields = ["windowLabel", "scopeKey", "tabId", "browserStorageId", "pageId"] as const;
  for (const field of fields) {
    const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
    const mismatchedValue = field === "browserStorageId"
      ? "cb82fa46-866c-4e7e-a7be-e78323457e17"
      : `other-${field}`;
    const result = guard.accept(message({
      identity: { ...identity, [field]: mismatchedValue },
    }), 10_100);
    expect(result).toStrictEqual({
      ok: false,
      error: { code: "BROWSER_IPC_IDENTITY_MISMATCH", field },
    });
  }
});

test("旧页面 generation 的迟到消息不能更新当前页面", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
  const result = guard.accept(message({
    identity: { ...identity, pageGeneration: 2 },
  }), 10_100);

  expect(result).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_PAGE_GENERATION_MISMATCH", field: "pageGeneration" },
  });
});

test("超时消息和超前时钟消息均被拒绝", () => {
  const expired = new BrowserIpcGuard(identity, {
    channel: "page-to-host",
    maxMessageAgeMs: 1_000,
  });
  expect(expired.accept(message(), 11_001)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_EXPIRED", field: "issuedAtMs" },
  });

  const future = new BrowserIpcGuard(identity, {
    channel: "page-to-host",
    maxFutureSkewMs: 100,
  });
  expect(future.accept(message({ issuedAtMs: 10_201 }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_FROM_FUTURE", field: "issuedAtMs" },
  });
});

test("单调序号阻止重放，消息 ID 也不能换序号重复使用", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
  expect(guard.accept(message(), 10_100).ok).toBe(true);

  expect(guard.accept(message(), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_REPLAYED", field: "sequence" },
  });
  expect(guard.accept(message({ sequence: 2 }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_ID_REUSED", field: "messageId" },
  });
});

test("失败消息不推进重放窗口，修正后仍可使用同一序号", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
  const invalid = guard.accept(message({
    payload: { title: "Example", cookie: "secret" },
  }), 10_100);
  expect(invalid).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_PAYLOAD_INVALID", field: "cookie" },
  });

  expect(guard.accept(message(), 10_100).ok).toBe(true);
});

test("未知协议版本与未知消息类型返回稳定错误码", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
  expect(guard.accept(message({ protocolVersion: 99 }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_PROTOCOL_UNSUPPORTED", field: "protocolVersion" },
  });
  expect(guard.accept(message({ kind: "browser.page.secretDump" }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_KIND_UNSUPPORTED", field: "kind" },
  });
});

test("页面到宿主的入口不能伪造宿主命令或反向通道", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "page-to-host" });
  expect(guard.accept(message({
    channel: "host-to-page",
    kind: "browser.host.navigate",
    payload: { url: "https://example.com" },
  }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_CHANNEL_MISMATCH", field: "channel" },
  });

  expect(guard.accept(message({
    kind: "browser.host.navigate",
    payload: { url: "https://example.com" },
  }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_KIND_UNSUPPORTED", field: "kind" },
  });
});

test("宿主到页面的入口只接受宿主命令", () => {
  const guard = new BrowserIpcGuard(identity, { channel: "host-to-page" });
  const result = guard.accept(message({
    channel: "host-to-page",
    kind: "browser.host.setVisibility",
    payload: { visible: false },
  }), 10_100);
  expect(result.ok).toBe(true);

  expect(guard.accept(message({
    channel: "host-to-page",
    messageId: "message-2",
    sequence: 2,
  }), 10_100)).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_IPC_MESSAGE_KIND_UNSUPPORTED", field: "kind" },
  });
});
