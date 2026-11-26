// @vitest-environment jsdom
import { expect, it } from "vitest";
import { headingSlug, renderReadme } from "@/lib/readme-html";

const labels = { imageUnavailable: (alt: string) => (alt ? `图片无法显示：${alt}` : "图片无法显示") };

async function render(source: string) {
  const holder = document.createElement("div");
  holder.innerHTML = await renderReadme(source, labels);
  return holder;
}

it("照 VS Code 渲染 README 里的 HTML：白名单内的标签与属性留下，脚本、样式与白名单外的标签去掉", async () => {
  const html = await render(
    [
      '<p align="center"><img src="https://example.com/logo.png" width="96" alt="logo"></p>',
      "<details><summary>更多</summary>内容</details>",
      '<div style="position:fixed" class="fixed inset-0" onclick="alert(1)">盖住页面</div>',
      "<script>alert(1)</script><style>body{display:none}</style><iframe src=\"https://example.com\"></iframe>",
      '<svg><circle r="1"/></svg><form action="https://example.com"><button>提交</button></form>',
    ].join("\n\n"),
  );
  const logo = html.querySelector("p[align=center] img")!;
  expect(logo.getAttribute("src")).toBe("https://example.com/logo.png");
  expect(logo.getAttribute("width")).toBe("96");
  expect(html.querySelector("details > summary")?.textContent).toBe("更多");
  const cover = [...html.querySelectorAll("div")].find((div) => div.textContent === "盖住页面")!;
  expect(cover.hasAttribute("style")).toBe(false);
  expect(cover.hasAttribute("class")).toBe(false);
  expect(cover.hasAttribute("onclick")).toBe(false);
  expect(html.querySelector("script, style, iframe, svg, form, button")).toBeNull();
});

it("链接只留 http、https、mailto 与页内锚点，其余去掉地址显示成文字", async () => {
  const html = await render(
    "[网页](https://example.com) [邮件](mailto:a@example.com) [锚点](#用法) [文档](docs/guide.md) [脚本](javascript:alert(1)) [文件](file:///etc/passwd)",
  );
  // markdown-it 把地址里的非 ASCII 字符按百分号编码，点击时再解码（ReadmeView 的 anchorTarget）
  const href = (text: string) => {
    const value = [...html.querySelectorAll("a")].find((a) => a.textContent === text)?.getAttribute("href");
    return value ? decodeURIComponent(value) : null;
  };
  expect(href("网页")).toBe("https://example.com");
  expect(href("邮件")).toBe("mailto:a@example.com");
  expect(href("锚点")).toBe("#用法");
  expect(href("文档")).toBeNull();
  expect(href("脚本")).toBeNull();
  expect(href("文件")).toBeNull();
});

it("图片只加载 https 与非 SVG 的 data:image/，其余换成替代文字；视频同样只放行 https", async () => {
  const html = await render(
    [
      "![徽章](https://img.shields.io/badge/a-b-green.svg)",
      "![截图](http://example.com/shot.png)",
      "![架构](docs/arch.png)",
      "![](./no-alt.png)",
      "![点](data:image/png;base64,iVBORw0KGgo=)",
      // Markdown 写法的 SVG data URL 会被 markdown-it 原样当文字；HTML 写法的由这里换成替代文字
      '<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="矢量">',
      '<video src="http://example.com/a.mp4"></video><video src="https://example.com/b.mp4" poster="http://example.com/p.png"></video>',
    ].join("\n\n"),
  );
  const sources = [...html.querySelectorAll("img")].map((img) => img.getAttribute("src"));
  expect(sources).toEqual(["https://img.shields.io/badge/a-b-green.svg", "data:image/png;base64,iVBORw0KGgo="]);
  const placeholders = [...html.querySelectorAll(".readme-image-unavailable")].map((span) => span.textContent);
  expect(placeholders).toEqual(["图片无法显示：截图", "图片无法显示：架构", "图片无法显示", "图片无法显示：矢量"]);
  const videos = [...html.querySelectorAll("video")];
  expect(videos.map((video) => video.getAttribute("src"))).toEqual(["https://example.com/b.mp4"]);
  expect(videos[0]!.hasAttribute("poster")).toBe(false);
});

it("任务列表的复选框留下并禁用，其他输入框去掉", async () => {
  const html = await render('<input type="checkbox" checked> 完成\n\n<input type="text" value="x">');
  const inputs = [...html.querySelectorAll("input")];
  expect(inputs).toHaveLength(1);
  expect(inputs[0]!.getAttribute("type")).toBe("checkbox");
  expect(inputs[0]!.hasAttribute("disabled")).toBe(true);
});

it("标题照 GitHub 生成锚点，重名的依次编号；代码块按语言上色", async () => {
  const html = await render("# 快速开始\n\n## Install & Use!\n\n## Install & Use!\n\n```js\nconst a = 1\n```");
  expect([...html.querySelectorAll("h1, h2")].map((heading) => heading.id)).toEqual(["快速开始", "install--use", "install--use-1"]);
  const code = html.querySelector("pre > code")!;
  expect(code.classList.contains("hljs")).toBe(true);
  expect(code.querySelector(".hljs-keyword")?.textContent).toBe("const");

  const seen = new Map<string, number>();
  expect(headingSlug("  Hello World  ", seen)).toBe("hello-world");
  expect(headingSlug("Hello World", seen)).toBe("hello-world-1");
});
