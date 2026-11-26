import { describe, expect, it } from "vitest";
import MarkdownIt from "markdown-it";
import { workspaceMentionQuery, serializeWorkspaceMention } from "@/lib/workspace-mentions";
import { parseMarkdownEditorTokens } from "@/lib/markdown-links";
import { resolveExternalResourceTarget } from "@/services/external-link.service";

describe("工作区提及的路径身份", () => {
  it.each(["src/中文 空格[草稿](1)#%.ts", "src/name#L12", "src/name:12", "src/资料"])("特殊文件名无损往返：%s", async (path) => {
    const fullPath = `/repo/${path}`;
    const serialized = serializeWorkspaceMention({ path, fullPath, isDir: false });
    const tokens = parseMarkdownEditorTokens(`比较 ${serialized} 和其他文件`);
    const token = tokens[1];
    expect(token.type).toBe("link");
    if (token.type !== "link") throw new Error("missing link");
    expect(token.label).toBe(path);
    expect(token.serialized).toBe(serialized);
    expect(await resolveExternalResourceTarget(token.href)).toEqual({ kind: "path", value: fullPath, line: undefined });
    // 与 MarkdownView 的本地链接白名单一致；默认 markdown-it 会禁用 file 协议。
    const markdown = new MarkdownIt();
    const validate = markdown.validateLink.bind(markdown);
    markdown.validateLink = (url) => /^file:/i.test(url) || validate(url);
    const html = markdown.render(serialized);
    expect(html).toContain("<a href=");
    expect(html).toContain(`>${path}</a>`);
  });

  it.each([
    ["C:\\work\\项目\\README.md", "C:/work/项目/README.md"],
    ["\\\\server\\share\\项目\\README.md", "//server/share/项目/README.md"],
  ])("Windows 与 UNC 地址无损往返：%s", async (fullPath, expected) => {
    const [token] = parseMarkdownEditorTokens(serializeWorkspaceMention({ path: "README.md", fullPath, isDir: false }));
    if (token.type !== "link") throw new Error("missing link");
    expect((await resolveExternalResourceTarget(token.href)).value).toBe(expected);
  });

  it("目录保留斜杠且不改变后续文本或已有插件和技能", () => {
    const link = serializeWorkspaceMention({ path: "src", fullPath: "/repo/src", isDir: true });
    expect(link).toBe("[src/](file:///repo/src/)");
    const value = `[@P](plugin://p) ${link} [/S](skill:///skill.md) 后续`;
    const tokens = parseMarkdownEditorTokens(value);
    expect(tokens.map((token) => token.type)).toEqual(["plugin", "text", "link", "text", "skill", "text"]);
    expect(tokens.map((token) => token.type === "text" ? token.value : token.serialized).join("")).toBe(value);
  });

  it("目录浏览限定当前工作区并保留大小写", () => {
    expect(workspaceMentionQuery("")).toEqual({ kind: "directory", path: "" });
    expect(workspaceMentionQuery("./Src/Components/")).toEqual({ kind: "directory", path: "Src/Components" });
    expect(workspaceMentionQuery("Src/Foo")).toEqual({ kind: "search", query: "Src/Foo" });
    for (const path of ["../", "src/../../", "/etc/", "C:\\Windows\\"]) {
      expect(workspaceMentionQuery(path)).toEqual({ kind: "invalid" });
    }
  });
});
