import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { attachmentsIpc } from "@shared/ipc/attachments";
import { invokeHandler, invokeHandlerData } from "./helpers/ipc-main";
import {
  inspectAttachmentPaths,
  getAvailableDownloadPath,
  downloadAttachmentImage,
  downloadImageDataUrl,
  MAX_IMAGE_DATA_URL_BYTES,
  isPreviewableImage,
  registerAttachmentsIpc,
} from "../apps/electron/main/ipc/attachments.ipc";

// Mock Electron ipcMain and app
const mockIpcHandlers = new Map<string, Function>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: Function) => {
      mockIpcHandlers.set(channel, handler);
    },
  },
  app: {
    getPath: (name: string) => {
      if (name === "downloads") {
        return join(tmpdir(), "ftai-test-global-downloads");
      }
      return tmpdir();
    },
  },
}));

describe("STUB-01 ~ STUB-03 附件处理模块 (Electron 对照 Rust 实现)", () => {
  let testRoot: string;
  let downloadsRoot: string;
  let ftaiHome: string;

  beforeEach(() => {
    mockIpcHandlers.clear();
    registerAttachmentsIpc();

    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    testRoot = join(tmpdir(), `ftai-attachment-test-${unique}`);
    downloadsRoot = join(testRoot, "downloads");
    ftaiHome = join(testRoot, ".ftai");

    mkdirSync(testRoot, { recursive: true });
    mkdirSync(downloadsRoot, { recursive: true });
    mkdirSync(ftaiHome, { recursive: true });
  });

  afterEach(() => {
    try {
      if (existsSync(testRoot)) {
        rmSync(testRoot, { recursive: true, force: true });
      }
    } catch {}
  });

  describe("STUB-01: inspectAttachmentPaths (ftai_attachment_paths_inspect)", () => {
    it("正确检查普通文件、目录以及不存在的路径，保留原始输入路径", async () => {
      const filePath = join(testRoot, "sample.txt");
      writeFileSync(filePath, "Hello Attachment", "utf-8");

      const subDir = join(testRoot, "sub-dir");
      mkdirSync(subDir, { recursive: true });

      const missingPath = join(testRoot, "missing.file");

      const result = inspectAttachmentPaths([filePath, subDir, missingPath]);

      expect(result).toHaveLength(3);

      // 文件检查
      expect(result[0].path).toBe(filePath);
      expect(result[0].name).toBe("sample.txt");
      expect(result[0].kind).toBe("file");
      expect(result[0].size).toBe(Buffer.byteLength("Hello Attachment"));
      expect(result[0].canonicalPath).toBeTruthy();

      // 目录检查
      expect(result[1].path).toBe(subDir);
      expect(result[1].name).toBe("sub-dir");
      expect(result[1].kind).toBe("directory");
      expect(result[1].size).toBeUndefined();
      expect(result[1].canonicalPath).toBeTruthy();

      // 不存在路径检查
      expect(result[2].path).toBe(missingPath);
      expect(result[2].name).toBe("missing.file");
      expect(result[2].kind).toBe("unavailable");
      expect(result[2].size).toBeUndefined();
      expect(result[2].canonicalPath).toBeUndefined();
    });

    it("拒绝相对路径，不按主进程 cwd 解析", () => {
      // 相对路径可能被 realpathSync 按 cwd 误命中同名文件，必须直接标记为 unavailable。
      const result = inspectAttachmentPaths(["ORCHESTRATOR.md"]);

      expect(result).toHaveLength(1);
      expect(result[0].path).toBe("ORCHESTRATOR.md");
      expect(result[0].name).toBe("ORCHESTRATOR.md");
      expect(result[0].kind).toBe("unavailable");
      expect(result[0].size).toBeUndefined();
      expect(result[0].canonicalPath).toBeUndefined();
    });

    it("通过 IPC 路由 ftai_attachment_paths_inspect 正常返回结果", async () => {
      const filePath = join(testRoot, "ipc-sample.png");
      writeFileSync(filePath, Buffer.from("mock-png-data"));

      const result = await invokeHandlerData(mockIpcHandlers, attachmentsIpc.pathsInspect, { paths: [filePath] });
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("ipc-sample.png");
      expect(result[0].kind).toBe("file");
    });
  });

  describe("STUB-03: downloadAttachmentImage (ftai_attachment_image_download)", () => {
    it("成功下载图片，同名时自动递增后缀避免覆盖", () => {
      const imgPath = join(testRoot, "avatar.png");
      writeFileSync(imgPath, Buffer.from("image-png-bytes"));

      // 首次下载
      const res1 = downloadAttachmentImage(downloadsRoot, imgPath);
      expect(res1.fileName).toBe("avatar.png");
      expect(existsSync(join(downloadsRoot, "avatar.png"))).toBe(true);

      // 第二次下载同名文件 -> avatar (1).png
      const res2 = downloadAttachmentImage(downloadsRoot, imgPath);
      expect(res2.fileName).toBe("avatar (1).png");
      expect(existsSync(join(downloadsRoot, "avatar (1).png"))).toBe(true);

      // 第三次下载同名文件 -> avatar (2).png
      const res3 = downloadAttachmentImage(downloadsRoot, imgPath);
      expect(res3.fileName).toBe("avatar (2).png");
      expect(existsSync(join(downloadsRoot, "avatar (2).png"))).toBe(true);
    });

    it("拒绝非图片格式或不存在的文件", () => {
      const textFile = join(testRoot, "doc.txt");
      writeFileSync(textFile, "not image");

      expect(() => downloadAttachmentImage(downloadsRoot, textFile)).toThrow(
        "attachment_download_source_unsupported",
      );

      const missingFile = join(testRoot, "not-found.png");
      expect(() => downloadAttachmentImage(downloadsRoot, missingFile)).toThrow(
        "attachment_download_source_unavailable",
      );
    });
  });

  // Agent 截图只存在于内存里，没有磁盘路径，所以单独走 data URL 落盘这条通道。
  describe("downloadImageDataUrl (ftai_image_data_url_download)", () => {
    // 1x1 PNG，真实字节，便于断言写出的内容不是原样 base64 文本。
    const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const pngDataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;

    it("把 data URL 写进下载目录，同名自动递增", () => {
      const first = downloadImageDataUrl(downloadsRoot, pngDataUrl, "screenshot");
      expect(first.fileName).toBe("screenshot.png");
      expect(readFileSync(join(downloadsRoot, "screenshot.png")).equals(pngBytes)).toBe(true);

      const second = downloadImageDataUrl(downloadsRoot, pngDataUrl, "screenshot");
      expect(second.fileName).toBe("screenshot (1).png");
    });

    it("文件名只保留安全字符，挡住路径穿越", () => {
      const result = downloadImageDataUrl(downloadsRoot, pngDataUrl, "../../etc/pa ss wd");
      expect(result.fileName).toBe("etc-pa-ss-wd.png");
      expect(existsSync(join(downloadsRoot, "etc-pa-ss-wd.png"))).toBe(true);
    });

    it("空名或全是非法字符时回退到默认名", () => {
      const result = downloadImageDataUrl(downloadsRoot, pngDataUrl, "///");
      expect(result.fileName).toBe("image.png");
    });

    it("拒绝非 data URL、非图片类型和非 base64 编码", () => {
      expect(() => downloadImageDataUrl(downloadsRoot, "https://example.com/a.png", "x"))
        .toThrow("image_download_source_unsupported");
      expect(() => downloadImageDataUrl(downloadsRoot, "data:text/html;base64,PGI+", "x"))
        .toThrow("image_download_source_unsupported");
      expect(() => downloadImageDataUrl(downloadsRoot, "data:image/png,not-base64", "x"))
        .toThrow("image_download_source_unsupported");
    });

    it("拒绝超过上限的图片", () => {
      const huge = `data:image/png;base64,${Buffer.alloc(MAX_IMAGE_DATA_URL_BYTES + 1).toString("base64")}`;
      expect(() => downloadImageDataUrl(downloadsRoot, huge, "big")).toThrow("image_download_source_too_large");
    });
  });

  describe("IPC 路由", () => {
    it("预期失败经 IPC 以稳定错误码返回", async () => {
      const txtFile = join(testRoot, "invalid.txt");
      writeFileSync(txtFile, "txt");
      expect(await invokeHandler(mockIpcHandlers, attachmentsIpc.imageDownload, { path: txtFile }))
        .toMatchObject({ ok: false, error: { code: "attachment_download_source_unsupported" } });
    });
  });
});
