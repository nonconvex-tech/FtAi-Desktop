import { beforeEach, describe, expect, it, vi } from "vitest";
import { fileViewerService } from "@/services/file-viewer.service";
import { ok, rustError } from "./helpers/rust-host";

// 只替换宿主协议的文件方法（Rust 宿主的核心插件 files），错误类型用真实实现
const remote = vi.hoisted(() => ({ stat: vi.fn(), read: vi.fn() }));
vi.mock("@/services/rust/files.rust", () => ({ ftaiFiles: remote }));
beforeEach(() => vi.clearAllMocks());

function metadata(overrides: { isDirectory?: boolean; isFile?: boolean; size?: number } = {}) {
  return { isDirectory: false, isFile: true, isSymlink: false, size: 0, createdAtMs: 0, modifiedAtMs: 0, ...overrides };
}

/** 先回元数据、再回文件内容，模拟 stat → read 两步。 */
function mockFile(bytes: Uint8Array) {
  remote.stat.mockReturnValueOnce(ok(metadata({ size: bytes.length })));
  remote.read.mockReturnValueOnce(ok({ data: bytes }));
}

const missing = () => rustError("ftai-files/unreadable", { path: "/repo/gone", message: "ENOENT" });

describe("fileViewerService.read", () => {
  it("文本文件返回契约要求的全部字段", async () => {
    mockFile(new TextEncoder().encode("<h1>hi</h1>"));
    // 快照后续还会补充 isFile 等元信息字段；这里锁住既有字段，新增字段由下方专门用例覆盖。
    expect(await fileViewerService.read(" /repo/page.html ")).toMatchObject({
      exists: true,
      isDirectory: false,
      text: "<h1>hi</h1>",
      base64: null,
      mimeType: null,
      tooLarge: false,
      sizeBytes: 11,
    });
    expect(remote.stat).toHaveBeenCalledWith("/repo/page.html");
    expect(remote.read).toHaveBeenCalledWith("/repo/page.html");
  });

  it("图片走 base64，Markdown 给出 MIME 供预览模式判断", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockFile(png);
    expect(await fileViewerService.read("/repo/shot.PNG")).toMatchObject({
      mimeType: "image/png",
      text: null,
      base64: Buffer.from(png).toString("base64"),
    });

    mockFile(new TextEncoder().encode("# 标题"));
    expect(await fileViewerService.read("/repo/doc.md")).toMatchObject({
      mimeType: "text/markdown",
      text: "# 标题",
      base64: null,
    });
  });

  it("CSV/TSV 回退 GB18030 解码并标记编码，非 UTF-8 交给界面只读展示", async () => {
    mockFile(
      new Uint8Array([
        0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xc4, 0xea, 0xc1, 0xe4, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd,
        0x2c, 0x31, 0x38,
      ]),
    );
    expect(await fileViewerService.read("/repo/名单.csv")).toMatchObject({
      exists: true,
      text: "姓名,年龄\n张三,18",
      mimeType: "text/csv",
      textEncoding: "gb18030",
    });

    mockFile(new TextEncoder().encode("a,b\n1,2"));
    expect(await fileViewerService.read("/repo/data.tsv")).toMatchObject({
      exists: true,
      text: "a,b\n1,2",
      mimeType: "text/tab-separated-values",
      textEncoding: "utf-8",
    });
  });

  it("二进制文件解不出文本，不会被 U+FFFD 或 NUL 字节伪装成正文", async () => {
    mockFile(new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x9f]));
    expect(await fileViewerService.read("/repo/blob.dat")).toMatchObject({ exists: true, text: null, base64: null });

    // 含 NUL 字节的 ASCII 文件头（如容器魔数）也必须识别为二进制
    mockFile(new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70]));
    expect(await fileViewerService.read("/repo/raw.bin")).toMatchObject({ exists: true, text: null, base64: null });

    // 已知不可内联预览的二进制封装（如 .mov/.zip）直接只取 stat，不读取字节
    remote.stat.mockReturnValueOnce(ok(metadata({ size: 20 })));
    expect(await fileViewerService.read("/repo/clip.mov")).toMatchObject({
      exists: true,
      isFile: true,
      text: null,
      base64: null,
      mimeType: null,
      tooLarge: false,
      sizeBytes: 20,
    });
  });

  it("目录与超限文件只回元信息，不读取内容", async () => {
    remote.stat.mockReturnValueOnce(ok(metadata({ isDirectory: true })));
    expect(await fileViewerService.read("/repo/src")).toMatchObject({ exists: true, isDirectory: true, text: null });

    remote.stat.mockReturnValueOnce(ok(metadata({ size: 10 * 1024 * 1024 + 1 })));
    expect(await fileViewerService.read("/repo/huge.log")).toMatchObject({
      exists: true,
      tooLarge: true,
      text: null,
      sizeBytes: 10 * 1024 * 1024 + 1,
    });
    expect(remote.stat).toHaveBeenCalledTimes(2);
    expect(remote.read).not.toHaveBeenCalled();
  });

  it("可播放音视频只取 stat 走流式预览，不整文件读取且不受 10MB 限制", async () => {
    remote.stat.mockReturnValueOnce(ok(metadata({ size: 25 * 1024 * 1024 })));
    expect(await fileViewerService.read("/repo/demo.mp4")).toMatchObject({
      exists: true,
      isFile: true,
      mimeType: "video/mp4",
      text: null,
      base64: null,
      tooLarge: false,
      sizeBytes: 25 * 1024 * 1024,
    });

    remote.stat.mockReturnValueOnce(ok(metadata({ size: 12 * 1024 * 1024 })));
    expect(await fileViewerService.read("/repo/track.mp3")).toMatchObject({
      exists: true,
      isFile: true,
      mimeType: "audio/mpeg",
      text: null,
      base64: null,
      tooLarge: false,
      sizeBytes: 12 * 1024 * 1024,
    });
    expect(remote.read).not.toHaveBeenCalled();
  });

  it("管道等非普通文件只回元信息，不读取文件内容", async () => {
    remote.stat.mockReturnValueOnce(ok(metadata({ isFile: false })));
    expect(await fileViewerService.read("/repo/pipe")).toMatchObject({
      exists: true,
      isDirectory: false,
      isFile: false,
      text: null,
      base64: null,
      tooLarge: false,
      sizeBytes: 0,
    });
    expect(remote.read).not.toHaveBeenCalled();
  });

  it("不存在或读取失败返回 exists=false，空路径不发请求", async () => {
    remote.stat.mockRejectedValueOnce(missing());
    expect(await fileViewerService.read("/repo/gone.html")).toMatchObject({ exists: false, isDirectory: false, sizeBytes: 0 });

    expect(await fileViewerService.read("   ")).toMatchObject({ exists: false });
    expect(remote.stat).toHaveBeenCalledTimes(1);
  });
});

describe("fileViewerService.stat", () => {
  it("只取元数据，失败视为不存在", async () => {
    remote.stat.mockReturnValueOnce(ok(metadata({ size: 2048 })));
    expect(await fileViewerService.stat("/repo/report.pdf")).toEqual({ exists: true, isDirectory: false, isFile: true, sizeBytes: 2048 });

    remote.stat.mockRejectedValueOnce(missing());
    expect(await fileViewerService.stat("/repo/gone.pdf")).toEqual({ exists: false, isDirectory: false, isFile: false, sizeBytes: 0 });
    expect(remote.read).not.toHaveBeenCalled();
  });

  it("回传 isFile，供 send_file 与 Markdown 区分普通文件、目录和管道", async () => {
    remote.stat.mockReturnValueOnce(ok(metadata({ isFile: false })));
    expect(await fileViewerService.stat("/repo/pipe")).toEqual({
      exists: true,
      isDirectory: false,
      isFile: false,
      sizeBytes: 0,
    });
  });
});
