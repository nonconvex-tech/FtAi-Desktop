import { describe, expect, it, vi } from "vitest";
import { isImageFilePath, resolveFileReference } from "@/lib/local-file-reference";

const CWD = "/Users/demo/work";

describe("resolveFileReference：Markdown 与 send_file 共用的路径写法", () => {
  it.each([
    ["绝对路径", "/Users/demo/shots/a.png", "/Users/demo/shots/a.png"],
    ["当前目录", "./shots/a.png", "/Users/demo/work/shots/a.png"],
    ["子目录", "shots/a.png", "/Users/demo/work/shots/a.png"],
    ["父目录", "../a.png", "/Users/demo/a.png"],
    ["file:// 编码中文与空格", "file:///Users/demo/%E5%91%A8%E4%BC%9A%20%E6%88%AA%E5%9B%BE.png", "/Users/demo/周会 截图.png"],
  ])("%s 解析成绝对路径", (_label, source, expected) => {
    expect(resolveFileReference(source, CWD, "posix")).toEqual({ kind: "local", path: expected });
  });

  it("绝对路径与 file:// 不依赖工作目录", () => {
    expect(resolveFileReference("/Users/demo/shots/a.png", null, "posix"))
      .toEqual({ kind: "local", path: "/Users/demo/shots/a.png" });
    expect(resolveFileReference("file:///Users/demo/shots/a.png", null, "posix"))
      .toEqual({ kind: "local", path: "/Users/demo/shots/a.png" });
  });

  it.each([
    ["http", "http://example.com/a.png", "http://example.com/a.png"],
    ["https", "https://example.com/a.png", "https://example.com/a.png"],
    ["大写协议", "HTTPS://example.com/a.png", "https://example.com/a.png"],
    ["协议相对", "//example.com/a.png", "https://example.com/a.png"],
  ])("%s 识别为网络地址", (_label, source, expected) => {
    expect(resolveFileReference(source, CWD, "posix")).toEqual({ kind: "remote", url: expected });
  });

  it.each([
    ["空字符串", ""],
    ["只有空白", "   "],
    ["data URL", "data:image/png;base64,AAAA"],
    ["不支持的协议", "ftp://example.com/a.png"],
    ["空路径的 file URL", "file://"],
  ])("%s 不是本机文件路径", (_label, source) => {
    expect(resolveFileReference(source, CWD, "posix")).toEqual({ kind: "unsupported" });
  });

  it("没有工作目录时不把相对路径拼成伪绝对路径", () => {
    expect(resolveFileReference("shots/a.png", null, "posix")).toEqual({ kind: "unsupported" });
  });
});

describe("Windows 路径只在 Windows 规则下生效", () => {
  it.each([
    ["反斜杠绝对路径", "C:\\a\\b.png", "C:\\a\\b.png"],
    ["正斜杠绝对路径", "C:/a/b.png", "C:/a/b.png"],
    ["file URL", "file:///C:/a/b.png", "C:/a/b.png"],
    ["file URL 百分号解码", "file:///C:/%E5%9B%BE.png", "C:/图.png"],
  ])("Windows：%s 解析成本机绝对路径", (_label, source, expected) => {
    expect(resolveFileReference(source, CWD, "windows")).toEqual({ kind: "local", path: expected });
  });

  it.each([
    ["网络共享", "\\\\server\\share\\a.png"],
    ["带主机名的 file URL", "file://server/share/a.png"],
  ])("Windows：%s 不认", (_label, source) => {
    expect(resolveFileReference(source, CWD, "windows")).toEqual({ kind: "unsupported" });
  });

  it.each([
    ["反斜杠绝对路径", "C:\\a\\b.png"],
    ["正斜杠绝对路径", "C:/a/b.png"],
    ["Windows file URL", "file:///C:/a/b.png"],
    ["网络共享", "\\\\server\\share\\a.png"],
    ["带主机名的 file URL", "file://server/share/a.png"],
  ])("macOS/POSIX：%s 不认", (_label, source) => {
    expect(resolveFileReference(source, CWD, "posix")).toEqual({ kind: "unsupported" });
  });

  it("不传平台时按 @/lib/platform 判断当前平台", async () => {
    vi.resetModules();
    vi.doMock("@/lib/platform", () => ({ isMac: false, isWindows: true }));
    try {
      const { resolveFileReference: resolveWithPlatform } = await import("@/lib/local-file-reference");
      expect(resolveWithPlatform("C:\\a\\b.png", CWD)).toEqual({ kind: "local", path: "C:\\a\\b.png" });
    } finally {
      vi.doUnmock("@/lib/platform");
      vi.resetModules();
    }
  });
});

describe("isImageFilePath", () => {
  it.each(["a.png", "A.JPG", "b.jpeg", "c.gif", "d.webp", "e.svg", "f.bmp", "g.ico"])(
    "%s 是图片",
    (path) => expect(isImageFilePath(`/tmp/${path}`)).toBe(true),
  );

  it.each(["a.pdf", "b.xlsx", "c.txt", "d", "/tmp/.env"])("%s 不是图片", (path) => {
    expect(isImageFilePath(path)).toBe(false);
  });

  it("图片扩展名口径与文件预览一致", () => {
    expect(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].every((ext) => (
      isImageFilePath(`/tmp/a.${ext}`)
    ))).toBe(true);
  });
});
