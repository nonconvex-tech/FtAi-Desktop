import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatAttachment } from "@/types";
import type { ChatMessageRequest, ChatStreamEvent } from "@/services/chat.service";
import { knownError } from "@/lib/chat-error";

/**
 * Rust 宿主版对话服务的附件，语义同 0.12 版：发送前交给 sessions 插件暂存（图片成内容块、文件换收据），按输入框的顺序跟在
 * 文本之后提交；暂存时与宿主接收提示词时的附件错误换成界面文案。宿主连接换成桩，记下每次请求。
 */

const host = vi.hoisted(() => ({
  calls: [] as { method: string; params: Record<string, unknown>; device?: string }[],
  answers: new Map<string, (params: Record<string, unknown>, device?: string) => unknown>(),
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: Record<string, unknown>, _signal?: AbortSignal, device?: string) => {
    host.calls.push({ method, params, ...(device === undefined ? {} : { device }) });
    const answer = host.answers.get(method);
    return answer === undefined ? null : answer(params, device);
  },
  // 提交之后宿主没有推送：跟随在 session.prompt 失败时就结束了，成功时由测试取消
  rustStream: async (_method: string, _params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => {
    onItem({ type: "status", running: false });
    await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => { resolve(); }, { once: true }); });
  },
  rustWatch: () => () => {},
}));

const { RustHostError } = await import("@/services/rust/rust-client");
const { placeSession, forgetDevice } = await import("@/services/rust/placement");
const { sendErrorInfo } = await import("@/services/rust/send-errors");
const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");

const attachments: ChatAttachment[] = [
  { id: "a1", kind: "file", name: "notes.txt", path: "/w/notes.txt" },
  { id: "a2", kind: "image", name: "shot.png", path: "/w/shot.png" },
];

const staged = [
  { type: "file", receiptId: "receipt-1" },
  { type: "image", mediaType: "image/png", data: "iVBORw==", name: "shot.png" },
];

function request(extra: Partial<ChatMessageRequest> = {}): ChatMessageRequest {
  return { sessionId: "s1", clientUserMessageId: "m-1", content: "看看", model: "m", providerName: "p", projectId: null, permissionMode: "default", ...extra } as ChatMessageRequest;
}

/** 跑一次发送，收下产生的事件（停在提交之后，取消跟随）。 */
async function send(extra: Partial<ChatMessageRequest>): Promise<ChatStreamEvent[]> {
  const detach = new AbortController();
  const events: ChatStreamEvent[] = [];
  const stream = chat.streamMessage(request(extra), { detach: detach.signal });
  const done = (async () => { for await (const event of stream) events.push(event); })();
  await vi.waitFor(() => { expect(host.calls.some((call) => call.method === "session.prompt") || events.length > 0).toBe(true); });
  detach.abort();
  await done;
  return events;
}

beforeEach(() => {
  host.calls.length = 0;
  host.answers.clear();
});

test("图片发送错误区分文件签名、解码与标注格式，兼容只返回原因码的宿主", () => {
  const failure = (reason: string, image?: unknown) => sendErrorInfo(
    new RustHostError("session/attachment-invalid", "", { reason, image }),
  );
  const image = { name: "sticker.gif", declared: "image/gif", detected: "image/webp" };
  expect(failure("IMAGE_TYPE_MISMATCH", image)).toMatchObject({
    type: "known", title: "chat.attachments.imageSendFailed", key: "chat.attachments.imageFormatMismatch",
    params: { declared: "GIF", format: "WebP" },
  });
  expect(failure("INVALID_IMAGE", { ...image, detected: "image/gif" })).toMatchObject({
    key: "chat.attachments.imageDecodeFailed", params: { name: image.name, format: "GIF" },
  });
  expect(failure("INVALID_IMAGE", { ...image, detected: null })).toMatchObject({
    key: "chat.attachments.imageUnrecognized", params: { name: image.name },
  });
  expect(failure("IMAGE_TYPE_MISMATCH")).toMatchObject({ key: "chat.attachments.imageTypeMismatch" });
  expect(failure("INVALID_IMAGE")).toMatchObject({ key: "chat.attachments.imageInvalid" });
  expect(failure("UNSUPPORTED_IMAGE_TYPE")).toMatchObject({ key: "chat.attachments.imageUnsupported" });
  expect(failure("INVALID_IMAGE_BASE64")).toMatchObject({ key: "chat.attachments.imageDataInvalid" });
});

describe("发送带附件", () => {
  test("建会话后暂存，按顺序跟在文本之后提交", async () => {
    host.answers.set("ftaiSessions.stageAttachments", () => staged);
    await send({ attachments });
    expect(host.calls.map((call) => call.method).filter((method) => method !== "session.follow")).toEqual(["session.create", "ftaiSessions.stageAttachments", "session.prompt"]);
    expect(host.calls[1]?.params).toEqual({
      sessionId: "s1",
      attachments: [{ kind: "file", path: "/w/notes.txt", name: "notes.txt" }, { kind: "image", path: "/w/shot.png", name: "shot.png" }],
    });
    expect(host.calls[2]?.params).toMatchObject({ sessionId: "s1", texts: ["看看"], attachments: staged });
  });

  test("没有附件时不暂存，提交里也不带", async () => {
    await send({});
    expect(host.calls.map((call) => call.method)).not.toContain("ftaiSessions.stageAttachments");
    expect(host.calls.find((call) => call.method === "session.prompt")?.params).not.toHaveProperty("attachments");
  });

  test("暂存失败不提交，显示界面文案", async () => {
    host.answers.set("ftaiSessions.stageAttachments", () => {
      throw new RustHostError("ftai-sessions/files-too-large", "files exceed 67108864 bytes", { limitBytes: 64 * 1024 * 1024 });
    });
    const events = await send({ attachments });
    expect(host.calls.map((call) => call.method)).not.toContain("session.prompt");
    expect(events).toStrictEqual([{ type: "error", error: knownError("chat.attachments.filesTooLarge", { limit: 64 }) }]);
  });

  test("宿主接收提示词时拒收图片，同样换成界面文案", async () => {
    host.answers.set("ftaiSessions.stageAttachments", () => staged);
    host.answers.set("session.prompt", () => {
      throw new RustHostError("session/attachment-invalid", "too many images", { reason: "TOO_MANY_IMAGES" });
    });
    const events = await send({ attachments });
    expect(events).toStrictEqual([{ type: "error", error: knownError("chat.attachments.tooManyImages") }]);
  });
});

test("撤回只把队列项已不存在视作过期，连接错误仍交给调用方", async () => {
  const withdraw = () => chat.updateQueuedPrompt("s1", "prompt", "remove");
  await expect(withdraw()).resolves.toBe(true);
  host.answers.set("session.updateQueue", () => { throw new RustHostError("session/queue-item-not-found", ""); });
  await expect(withdraw()).resolves.toBe(false);
  host.answers.set("session.updateQueue", () => { throw new RustHostError("disconnected", ""); });
  await expect(withdraw()).rejects.toMatchObject({ code: "disconnected" });
});

describe("排队与插话带附件", () => {
  test("暂存后连同方式一起提交；暂存失败抛出带文案键的错误", async () => {
    host.answers.set("ftaiSessions.stageAttachments", () => staged);
    await chat.submitFollowUp({ sessionId: "s1", clientUserMessageId: "m-2", content: "再看", attachments, references: [], reviewComments: [], skills: [] } as never, "steer");
    expect(host.calls.map((call) => call.method)).toEqual(["ftaiSessions.stageAttachments", "session.prompt"]);
    expect(host.calls[1]?.params).toMatchObject({ requestId: "m-2", attachments: staged, mode: "steer" });

    host.answers.set("ftaiSessions.stageAttachments", () => {
      throw new RustHostError("ftai-sessions/attachment-unreadable", "cannot read attachment", { name: "notes.txt" });
    });
    await expect(chat.submitFollowUp({ sessionId: "s1", clientUserMessageId: "m-3", content: "", attachments, references: [], reviewComments: [], skills: [] } as never, "queue"))
      .rejects.toMatchObject({ info: knownError("chat.attachments.unreadable", { name: "notes.txt" }) });
  });
});

describe("远程会话带附件（OSS 预签名压缩加密直传）", () => {
  test("本机预处理上传后通知被控端导入并提交 receiptId；导入失败时清理剩余临时对象", async () => {
    placeSession("remote-s1", "drs-1");
    try {
      host.answers.set("ftaiRemoteControl.prepareRemoteAttachments", () => [
        {
          type: "remoteFile",
          name: "notes.txt",
          transferId: "drt-1",
          key: "a2V5",
          encoding: "zstd",
          originalBytes: 1200,
          encryptedBytes: 300,
          sha256: "abc",
        },
        { type: "image", mediaType: "image/png", data: "iVBORw==", name: "shot.png" },
      ]);
      host.answers.set("session.importRemoteAttachment", () => ({ receiptId: "remote-receipt-1" }));

      await send({ sessionId: "remote-s1", attachments });
      expect(host.calls.map((c) => [c.method, c.device]).filter(([m]) => m !== "session.follow")).toEqual([
        ["session.create", undefined],
        ["ftaiRemoteControl.prepareRemoteAttachments", undefined],
        ["session.importRemoteAttachment", "drs-1"],
        ["session.prompt", undefined],
      ]);
      expect(host.calls.find((c) => c.method === "session.prompt")?.params).toMatchObject({
        sessionId: "remote-s1",
        attachments: [
          { type: "file", receiptId: "remote-receipt-1" },
          { type: "image", mediaType: "image/png", data: "iVBORw==", name: "shot.png" },
        ],
      });

      // 导入失败时清理未消费的 transferId，且错误翻译成远程传输失败文案
      host.calls.length = 0;
      host.answers.set("session.importRemoteAttachment", () => {
        throw new RustHostError("ftai-remote-control/attachment-transfer-failed", "download failed");
      });
      const events = await send({ sessionId: "remote-s1", attachments });
      expect(events).toStrictEqual([{ type: "error", error: knownError("chat.attachments.remoteTransferFailed") }]);
      await vi.waitFor(() => {
        expect(host.calls.some((c) => c.method === "ftaiRemoteControl.cleanupRemoteAttachments")).toBe(true);
      });
      expect(host.calls.find((c) => c.method === "ftaiRemoteControl.cleanupRemoteAttachments")?.params).toEqual({
        serverId: "drs-1",
        transferIds: ["drt-1"],
      });

      // 远控单文件超限给出明确文案
      expect(
        sendErrorInfo(new RustHostError("ftai-remote-control/file-too-large", "", { name: "big.bin", limitBytes: 128 * 1024 * 1024 }), "drs-1"),
      ).toStrictEqual(knownError("chat.attachments.remoteFileTooLarge", { name: "big.bin", limit: 128 }));
    } finally {
      forgetDevice("drs-1");
    }
  });
});
