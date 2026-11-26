import { afterEach, expect, it, vi } from "vitest";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";
import channels from "../apps/browser-extension/channels.json";

afterEach(() => { vi.doUnmock("@shared/browser/external/protocol"); vi.resetModules(); vi.clearAllTimers(); vi.useRealTimers(); });

it.each([1, 2, 3])("旧协议 %s 得到升级扩展错误，真实扩展状态机停止重试", async version => {
  vi.useFakeTimers();
  // App 已在上方加载；只给随后加载的扩展注入旧协议，模拟旧构建的编译期常量。
  vi.doMock("@shared/browser/external/protocol", async () => ({
    ...await vi.importActual<object>("@shared/browser/external/protocol"), EXTERNAL_BROWSER_PROTOCOL_VERSION: version,
  }));
  const { BrowserExtensionConnection } = await import("../apps/browser-extension/src/connection");
  const mismatch = vi.fn(); const accepted = vi.fn();
  const f = createExtensionBridge({ extensionId: channels.dev.extensionId,
    methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: accepted, onMismatch: mismatch }),
    // 旧扩展的线上消息没有 extensionId；不修改 App 的解析与错误返回。
    rewriteHandshake: message => { if (version === 1) delete message.params.extensionId; },
  });
  const connection = new BrowserExtensionConnection(f.chrome, "host", "Chrome/140");
  await connection.start();
  expect(f.attempts[0].sent[0].params).toMatchObject({ protocolVersion: version });
  if (version === 1) expect(f.attempts[0].sent[0].params).not.toHaveProperty("extensionId");
  else expect(f.attempts[0].sent[0].params.extensionId).toBe(channels.dev.extensionId);
  expect(f.attempts[0].responses[0]).toMatchObject({ error: { data: {
    // 当前协议是 8
    code: "protocol_version_mismatch", appProtocolVersion: 8, extensionProtocolVersion: version,
  } } });
  expect(mismatch).toHaveBeenCalledExactlyOnceWith(version); expect(accepted).not.toHaveBeenCalled();
  expect(f.session.ftaiBrowserConnection.stopped).toBe("extension_update_required");
  await vi.advanceTimersByTimeAsync(60_000);
  connection.handleAlarm({ name: "ftai-browser-reconnect:host" }); await vi.advanceTimersByTimeAsync(0);
  expect(f.attempts).toHaveLength(1); expect(f.alarms.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
});
