import { describe, expect, it } from "vitest";
import { createElement as h, type ComponentType as Component } from "react";
import { renderToStaticMarkup as renderToString } from "react-dom/server";
import { markdownLinkIconHtml, parseMarkdownEditorTokens } from "@/lib/markdown-links";
import { fileBadgeForName, fileIconMetadata } from "@/lib/file-icon-metadata";
import * as icons from "@tabler/icons-react";
const fileIconForName = (name: string) => ({ icon: icons[fileIconMetadata(name).iconName] });
import { IconFile, IconFileZip, IconFolder, IconLink, IconMail, IconPhoto, IconWorldMap } from "@tabler/icons-react";

/** 只比对 path 几何：富文本手写的 SVG 与组件渲染的属性顺序、自闭合写法不同，但字形必须一致。 */
function pathData(svg: string): string[] {
  return [...svg.matchAll(/<path d="([^"]+)"/g)].map((match) => match[1]);
}

async function componentPathData(icon: Component): Promise<string[]> {
  return pathData(await renderToString(h(icon)));
}

describe("本地文件链接图标", () => {
  it.each([
    ["/repo/README", "file"], ["file:///repo/unknown.bin", "file"],
    ["/repo/src/main.rs", "RS"], ["file:///repo/main.ts#L12", "TS"],
    ["src/main.JS:20:3", "JS"], ["C:\\repo\\main.py:12", "PY"],
    ["src/main.go", "GO"], ["/repo/App.vue", "vue"],
    ["file:///repo/readme.md", "book-2"], ["/repo/data.json", "braces"],
    ["/repo/style.css", "palette"], ["/repo/config.yaml", "adjustments"],
    ["file:///repo/my%20photo%2Epng#L2", "photo"],
    ["/repo/report.PDF", "PDF"], ["/repo/plan.docx", "W"],
    ["/repo/data.xlsx", "X"], ["/repo/slides.pptx", "P"],
    ["/repo/data.csv", "database"], ["/repo/archive.tar.gz", "file-zip"],
    ["/repo/audio.flac", "music"], ["/repo/video.mp4", "video"],
    ["/repo/font.woff2", "typography"],
  ])("%s 使用 %s 图标", (href, kind) => {
    expect(markdownLinkIconHtml(href)).toContain(`data-file-icon="${kind}"`);
  });

  // 每个扩展名分组各取一个代表，覆盖 file-icons 返回的全部组件；漏登记字形时会退回 file 而失配。
  it.each([
    "README", "a.md", "a.txt", "a.json", "a.html", "a.css", "a.sh", "a.png",
    "a.yaml", "a.lock", "a.c", "a.csv", "a.zip", "a.mp3", "a.mp4", "a.ttf",
  ])("%s 的富文本字形与文件树组件一致", async (name) => {
    expect(pathData(markdownLinkIconHtml(`/repo/${name}`))).toEqual(await componentPathData(fileIconForName(name).icon));
  });

  it("目录、网址、邮件与其他链接沿用各自的组件字形", async () => {
    const folder = markdownLinkIconHtml("file:///repo/data.json/");
    expect(folder).not.toContain("data-file-icon");
    expect(pathData(folder)).toEqual(await componentPathData(IconFolder));
    expect(markdownLinkIconHtml("https://example.com/main.rs")).not.toContain('data-file-icon="RS"');
    expect(pathData(markdownLinkIconHtml("https://example.com/main.rs"))).toEqual(await componentPathData(IconWorldMap));
    expect(pathData(markdownLinkIconHtml("mailto:hello@example.com"))).toEqual(await componentPathData(IconMail));
    expect(pathData(markdownLinkIconHtml("vscode://file/repo"))).toEqual(await componentPathData(IconLink));
  });

  it("特殊字符只影响类型查找，不进入 SVG；旧标签的文字及地址保持原样", () => {
    const source = '[@main.rs](file:///repo/main.rs)';
    const [token] = parseMarkdownEditorTokens(source);
    expect(token).toMatchObject({ type: "link", label: "@main.rs", serialized: source });
    expect(markdownLinkIconHtml('/repo/<script>alert(1)</script>.rs')).not.toContain("<script>");
  });

  it("菜单和文件树共享品牌、默认与扩展名别名规则", () => {
    expect(fileBadgeForName("/a.b/MAIN.CTS")?.text).toBe("TS");
    expect(fileBadgeForName("plan.docx")?.text).toBe("W");
    expect(fileIconForName("/a.b/README").icon).toBe(IconFile);
    expect(fileIconForName("photo.avif").icon).toBe(IconPhoto);
    expect(fileIconForName("archive.7z").icon).toBe(IconFileZip);
  });
});
