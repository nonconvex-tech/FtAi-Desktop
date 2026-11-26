import { expect, test } from "vitest";

import {
  chatErrorCopy,
  chatErrorMessage,
  chatErrorTitleKey,
  ChatError,
  chatErrorOf,
  failureError,
  knownError,
} from "../packages/client/app/src/client/lib/chat-error";

test("会话日志里的失败只按错误码决定显示哪一类，不看状态码与原文", () => {
  const copy = (code: string, message = "x", status?: number) => chatErrorCopy(failureError({ code, message, status }));
  expect(copy("AUTH")).toBe("authentication");
  expect(copy("MISSING_CREDENTIAL")).toBe("authentication");
  expect(copy("QUOTA", "Insufficient Balance", 402)).toBe("quotaExhausted");
  expect(copy("RATE_LIMIT", "slow down", 429)).toBe("overloaded");
  expect(copy("SERVER", "Service Unavailable", 503)).toBe("server");
  expect(copy("TIMEOUT")).toBe("timeout");
  expect(copy("TRANSPORT")).toBe("connection");
  expect(copy("INVALID_REQUEST", "Quota exceeded for aiplatform.googleapis.com", 400)).toBe("request");
  expect(copy("CONTEXT_WINDOW_EXCEEDED")).toBe("contextWindow");
  expect(copy("REFUSED")).toBe("safety");
  expect(copy("EMPTY_RESPONSE")).toBe("provider");
  expect(copy("MODEL_UNAVAILABLE", "No available channel for model x", 503)).toBe("modelUnavailable");
  expect(copy("UNKNOWN_MODEL")).toBe("modelUnavailable");
  expect(copy("DISK_FULL", "No space left on device (os error 28)")).toBe("diskFull");
  expect(copy("PATH_NOT_FOUND", "系统找不到指定的路径。 (os error 3)")).toBe("pathNotFound");
  expect(copy("PERMISSION_DENIED", "Permission denied")).toBe("permissionDenied");
  // 原文与状态码不参与：402 却不是 QUOTA 的按错误码显示
  expect(copy("PI_AI_ERROR", "402 Payment Required", 402)).toBe("unknown");
  // 不认识的错误码（附件、插件自定义、钩子失败）
  expect(copy("MY_PLUGIN_CODE")).toBe("unknown");
  expect(copy("UNKNOWN")).toBe("unknown");
});

test("失败只带数据：标题与说明是文案键，渲染时按当前语言取", () => {
  const failure = failureError({ code: "QUOTA", message: "Insufficient Balance", status: 402 });
  expect(failure).toStrictEqual({ type: "failure", code: "QUOTA", message: "Insufficient Balance", status: 402 });
  expect(chatErrorTitleKey(failure)).toBe("chat.error.title.quotaExhausted");
  expect(chatErrorMessage(failure)).toStrictEqual({ key: "chat.error.message.quotaExhausted" });
  // 没有状态码时不带这个字段
  expect(failureError({ code: "TIMEOUT", message: "stream idle timeout" })).toStrictEqual({
    type: "failure",
    code: "TIMEOUT",
    message: "stream idle timeout",
  });

  const known = knownError("chat.attachments.imageTooLarge", { name: "a.png", limit: 5 });
  expect(chatErrorTitleKey(known)).toBe("chat.error.title.unknown");
  expect(chatErrorMessage(known)).toStrictEqual(known);
});

test("其他失败留下原文与宿主协议的错误码，按「回复未能完成」显示", () => {
  class HostError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  expect(chatErrorOf(new HostError("session/busy", "session is busy"))).toStrictEqual({
    type: "unexpected",
    message: "session is busy",
    code: "session/busy",
  });
  expect(chatErrorOf(new Error("Local RPC failed"))).toStrictEqual({ type: "unexpected", message: "Local RPC failed" });
  expect(chatErrorOf("plain text")).toStrictEqual({ type: "unexpected", message: "plain text" });
  expect(chatErrorMessage(chatErrorOf("x"))).toStrictEqual({ key: "chat.error.message.unknown" });
  // 服务层抛出的 ChatError 带着数据，上层原样取回
  const known = knownError("chat.attachments.tooManyImages");
  expect(chatErrorOf(new ChatError(known))).toBe(known);
});
