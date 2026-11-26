import { afterEach, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";

/**
 * 修 bug B2 契约：截图「data: → 临时文件」的通道名、参数 { dataUrl }、返回 { path }，
 * 两侧共用 packages/shared/ipc/attachments.ts 的契约，但两侧各自的单测都绿也可能合起来是断的。
 * 这里同时加载两侧：附件服务经 window.electronAPI.invoke 直达主进程注册的处理函数。
 */
const handlers = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, payload: unknown) => unknown) => handlers.set(channel, handler) },
  app: { getPath: () => tmpdir() },
}));
import { registerAttachmentsIpc } from "../apps/electron/main/ipc/attachments.ipc";
import { attachmentServiceTauri } from "@/services/desktop/attachment.service.desktop";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;

const written: string[] = [];

function connect() {
  registerAttachmentsIpc();
  const invoke = vi.fn(async (channel: string, payload: unknown) => {
    const handler = handlers.get(channel);
    // 真实 Electron 对未注册的通道会抛 No handler registered，这里照样抛，通道名对不上就会失败。
    if (!handler) throw new Error(`No handler registered for '${channel}'`);
    return handler({}, payload);
  });
  vi.stubGlobal("window", { electronAPI: { invoke } });
  return invoke;
}

afterEach(() => {
  for (const path of written.splice(0)) if (existsSync(path)) rmSync(path);
  vi.unstubAllGlobals();
  handlers.clear();
});

it("附件服务把 data: 图片交给主进程，拿回系统临时目录里的文件路径", async () => {
  connect();

  const path = await attachmentServiceTauri.saveImageDataUrlToTemp(PNG_DATA_URL);
  written.push(path);

  expect(dirname(path)).toBe(tmpdir());
  expect(readFileSync(path).equals(PNG_BYTES)).toBe(true);
});

it("拿回的路径能直接走现有附件管道，成为图片附件", async () => {
  connect();

  const path = await attachmentServiceTauri.saveImageDataUrlToTemp(PNG_DATA_URL);
  written.push(path);
  const result = await attachmentServiceTauri.inspectPaths([path]);

  expect(result.attachments).toHaveLength(1);
  expect(result.attachments[0]).toMatchObject({ kind: "image", path, mimeType: "image/png" });
});

it("主进程拒绝坏数据时附件服务抛错，调用方据此提示「添加附件失败」", async () => {
  const invoke = connect();

  await expect(attachmentServiceTauri.saveImageDataUrlToTemp("data:text/plain;base64,aGk=")).rejects.toThrow();
  expect(invoke).toHaveBeenCalledWith("ftai_image_data_url_save_temp", { dataUrl: "data:text/plain;base64,aGk=" });
});
