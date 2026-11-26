import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import {
  MAX_IMAGE_DATA_URL_BYTES,
  registerAttachmentsIpc,
  saveImageDataUrlToTempFile,
} from "../apps/electron/main/ipc/attachments.ipc";

/**
 * 修 bug B2：对话里的浏览器截图只有 data: 地址，拖进输入框要先落成临时文件才能当附件。
 * 落盘方式同粘贴截图（系统临时目录），按图片内容命名，让现有「附件重复」逻辑识别同一张图。
 */
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
  app: { getPath: () => tmpdir() },
}));

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
/** 另一张图：只改一个字节，内容不同就必须是不同文件。 */
const OTHER_PNG_BYTES = Buffer.from(PNG_BYTES.map((byte, index) => (index === PNG_BYTES.length - 1 ? byte ^ 0xff : byte)));
const OTHER_PNG_DATA_URL = `data:image/png;base64,${OTHER_PNG_BYTES.toString("base64")}`;
const JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")}`;

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ftai-b2-temp-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  handlers.clear();
});

describe("saveImageDataUrlToTempFile：data: 图片存成临时文件", () => {
  it("写进给定的临时目录，内容是解码后的图片字节，扩展名跟随图片类型", () => {
    const path = saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL);

    expect(dirname(path)).toBe(tempDir);
    expect(extname(path)).toBe(".png");
    expect(readFileSync(path).equals(PNG_BYTES)).toBe(true);
  });

  it("文件名以 ftai- 开头，与粘贴截图的临时文件同一前缀，便于辨认来源", () => {
    expect(basename(saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL))).toMatch(/^ftai-/);
  });

  it("按内容命名：同一张图存两次得到同一路径，目录里只有一个文件", () => {
    const first = saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL);
    const second = saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL);

    expect(second).toBe(first);
    expect(readdirSync(tempDir)).toHaveLength(1);
    expect(readFileSync(second).equals(PNG_BYTES)).toBe(true);
  });

  it("内容不同的图得到不同路径", () => {
    const first = saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL);
    const second = saveImageDataUrlToTempFile(tempDir, OTHER_PNG_DATA_URL);

    expect(second).not.toBe(first);
    expect(readFileSync(second).equals(OTHER_PNG_BYTES)).toBe(true);
  });

  it("临时文件被改坏后再存一次，同一路径重新写回正确内容，不沿用坏文件", () => {
    const path = saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL);
    writeFileSync(path, "truncated");

    expect(saveImageDataUrlToTempFile(tempDir, PNG_DATA_URL)).toBe(path);
    expect(readFileSync(path).equals(PNG_BYTES)).toBe(true);
  });

  it("写盘失败报 image_temp_write_failed", () => {
    // 让「目录」其实是个普通文件：无论实现是否先建目录，写入都必然失败。
    const notADirectory = join(tempDir, "not-a-directory");
    writeFileSync(notADirectory, "");

    expect(() => saveImageDataUrlToTempFile(notADirectory, PNG_DATA_URL)).toThrow("image_temp_write_failed");
  });

  it("JPEG 存成 .jpg", () => {
    expect(extname(saveImageDataUrlToTempFile(tempDir, JPEG_DATA_URL))).toBe(".jpg");
  });

  it.each([
    ["不是 data: 地址", "https://example.com/a.png"],
    ["本地文件地址", "file:///Users/demo/a.png"],
    ["不是图片类型", "data:text/html;base64,PGI+aGk8L2I+"],
    ["SVG（可带脚本，不在可预览图片之列）", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="],
    ["不是 base64 编码", "data:image/png,not-base64"],
    ["空内容", "data:image/png;base64,"],
    ["解码失败：含非法字符", "data:image/png;base64,@@@@"],
    ["解码失败：合法前缀后夹杂非法字符", `${PNG_DATA_URL}!!`],
    ["空字符串", ""],
  ])("坏数据（%s）报 image_temp_source_unsupported，不落盘", (_label, dataUrl) => {
    expect(() => saveImageDataUrlToTempFile(tempDir, dataUrl)).toThrow("image_temp_source_unsupported");
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it("超过上限（与「下载截图」同一上限）报 image_temp_source_too_large，不落盘", () => {
    const huge = `data:image/png;base64,${Buffer.alloc(MAX_IMAGE_DATA_URL_BYTES + 1).toString("base64")}`;

    expect(() => saveImageDataUrlToTempFile(tempDir, huge)).toThrow("image_temp_source_too_large");
    expect(readdirSync(tempDir)).toEqual([]);
  });
});

describe("IPC 通道 ftai_image_data_url_save_temp", () => {
  it("落进系统临时目录并返回 { path }", async () => {
    registerAttachmentsIpc();
    const handler = handlers.get("ftai_image_data_url_save_temp");
    expect(handler).toBeDefined();

    const result = (await handler!({}, { dataUrl: PNG_DATA_URL })) as { ok: boolean; data: { path: string } };
    try {
      expect(result.ok).toBe(true);
      expect(dirname(result.data.path)).toBe(tmpdir());
      expect(readFileSync(result.data.path).equals(PNG_BYTES)).toBe(true);
    } finally {
      if (result?.data?.path && existsSync(result.data.path)) rmSync(result.data.path);
    }
  });

  it("坏数据与缺参数返回错误码，不抛到渲染进程", async () => {
    registerAttachmentsIpc();
    const handler = handlers.get("ftai_image_data_url_save_temp")!;

    expect(await handler({}, { dataUrl: "data:text/plain;base64,aGk=" })).toMatchObject({
      ok: false,
      error: { code: "image_temp_source_unsupported" },
    });
    expect(await handler({}, undefined)).toMatchObject({
      ok: false,
      error: { code: "image_temp_source_unsupported" },
    });
  });
});
