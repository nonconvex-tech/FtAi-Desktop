// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchMarkdownImageError,
  fileViewerStub,
  flush,
  htmlOf,
  markdownView,
  mount,
} from "./helpers/markdown-render";

const targetPlatform = vi.hoisted(() => ({ windows: false }));
vi.mock("@/lib/platform", async original => ({ ...await original<typeof import("@/lib/platform")>(), get isWindows() { return targetPlatform.windows; } }));
beforeEach(() => { targetPlatform.windows = false; });

const CWD = "/Users/demo/work";

function imageSnapshot(base64 = "AAAA", mimeType = "image/png") {
  return {
    exists: true,
    isDirectory: false,
    isFile: true,
    text: null,
    base64,
    mimeType,
    tooLarge: false,
    sizeBytes: 4,
  };
}

function missingSnapshot(mimeType: string | null = "image/png") {
  return {
    exists: false,
    isDirectory: false,
    isFile: true,
    text: null,
    base64: null,
    mimeType,
    tooLarge: false,
    sizeBytes: 0,
  };
}

async function render(source: string, options: {
  allowRemoteImages?: boolean;
  cwd?: string | null;
  platform?: "windows" | "posix";
  snapshot?: ReturnType<typeof imageSnapshot>;
} = {}) {
  targetPlatform.windows = options.platform === "windows";
  const fileViewer = fileViewerStub();
  if (options.snapshot) fileViewer.read.mockResolvedValue(options.snapshot);
  const { root, app } = await mount(markdownView(fileViewer), {
    source,
    allowRemoteImages: options.allowRemoteImages ?? false,
    imageBaseDirectory: options.cwd === undefined ? CWD : options.cwd,
  });
  await flush();
  return { root, app, fileViewer, html: () => htmlOf(root) };
}

describe("聊天本机图片：三种写法", () => {
  it("绝对路径经文件读取能力取图后内联", async () => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValueOnce(imageSnapshot());
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![周会截图](/Users/demo/shots/weekly.png)",
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/demo/shots/weekly.png");
      expect(htmlOf(root)).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("file:// 地址会解码中文与空格后再读文件", async () => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValueOnce(imageSnapshot("QkJC", "image/jpeg"));
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![截图](file:///Users/demo/%E5%91%A8%E4%BC%9A%20%E6%88%AA%E5%9B%BE.jpg)",
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/demo/周会 截图.jpg");
      expect(htmlOf(root)).toContain('src="data:image/jpeg;base64,QkJC"');
    } finally { await app.unmount(); }
  });

  it.each([
    ["./shots/a.png", "/Users/demo/work/shots/a.png"],
    ["shots/a.png", "/Users/demo/work/shots/a.png"],
    ["../a.png", "/Users/demo/a.png"],
  ])("相对路径 %s 按对话工作目录解析", async (source, expected) => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValueOnce(imageSnapshot());
    const { root, app } = await mount(markdownView(fileViewer), {
      source: `![相对图](${source})`,
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      expect(fileViewer.read).toHaveBeenCalledWith(expected);
      expect(htmlOf(root)).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("消息带不出对话的 cwd 时相对路径无法解析", async () => {
    const fileViewer = fileViewerStub();
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![找不到的图](shots/a.png)",
      imageBaseDirectory: null,
    });
    await flush();
    try {
      expect(fileViewer.read).not.toHaveBeenCalled();
      expect(htmlOf(root)).toContain("图片无法显示：找不到的图");
      expect(htmlOf(root)).not.toContain("<img");
    } finally { await app.unmount(); }
  });

  it("没有 cwd 时绝对路径与 file:// 照常读取", async () => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValue(imageSnapshot());
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![绝对](/Users/demo/a.png)\n\n![文件地址](file:///Users/demo/b.png)",
      imageBaseDirectory: null,
    });
    await flush();
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/demo/a.png");
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/demo/b.png");
      expect(htmlOf(root).match(/src="data:image\/png;base64,AAAA"/g)).toHaveLength(2);
    } finally { await app.unmount(); }
  });
});

describe("Markdown 编码后的本机图片路径", () => {
  it("绝对路径带中文时按解码后的路径读取并内联", async () => {
    const { root, app, fileViewer, html } = await render("![a](/Users/x/素材/a.png)", {
      snapshot: imageSnapshot(),
    });
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/x/素材/a.png");
      expect(html()).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("相对路径带中文时按解码后的工作目录路径读取并内联", async () => {
    const { root, app, fileViewer, html } = await render("![a](包2/素材/a.png)", {
      cwd: "/Users/x/proj",
      snapshot: imageSnapshot(),
    });
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/x/proj/包2/素材/a.png");
      expect(html()).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("尖括号包起来且带空格的路径按解码后的路径读取并内联", async () => {
    const { root, app, fileViewer, html } = await render("![a](</Users/x/a b.png>)", {
      snapshot: imageSnapshot(),
    });
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/x/a b.png");
      expect(html()).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("Windows 盘符路径带中文时按解码后的路径读取并内联", async () => {
    const { root, app, fileViewer, html } = await render("![a](C:/图片/a.png)", {
      platform: "windows",
      snapshot: imageSnapshot(),
    });
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("C:/图片/a.png");
      expect(html()).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("file:// 只解码一次，文件名里原有的百分号不会再次解码", async () => {
    const { root, app, fileViewer, html } = await render("![a](file:///Users/x/100%25.png)", {
      snapshot: imageSnapshot(),
    });
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/Users/x/100%.png");
      expect(fileViewer.read).not.toHaveBeenCalledWith("/Users/x/100%25.png");
      expect(html()).toContain('src="data:image/png;base64,AAAA"');
    } finally { await app.unmount(); }
  });

  it("网络地址保持编码形式，默认拦截时仍显示成图片链接", async () => {
    const { root, app, fileViewer, html } = await render("![图](https://example.com/图片.png)");
    try {
      const rendered = html();
      expect(fileViewer.read).not.toHaveBeenCalled();
      expect(rendered).not.toContain("<img");
      expect(rendered).toContain("图片：图");
      expect(rendered).toContain('data-resource-href="https://example.com/%E5%9B%BE%E7%89%87.png"');
    } finally { await app.unmount(); }
  });
});

describe("聊天本机图片：读不到时显示灰色占位", () => {
  it.each([
    ["文件不存在", missingSnapshot()],
    ["不是图片", { ...imageSnapshot(), base64: null, mimeType: "text/plain", text: "hello" }],
    ["超过 10 MB", { ...imageSnapshot(), base64: null, tooLarge: true, sizeBytes: 10 * 1024 * 1024 + 1 }],
  ])("%s 时显示「图片无法显示：<替代文字>」", async (_label, snapshot) => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValueOnce(snapshot);
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![季度简报](/Users/demo/missing.png)",
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      expect(htmlOf(root)).toContain("图片无法显示：季度简报");
      expect(htmlOf(root)).not.toContain("<img");
    } finally { await app.unmount(); }
  });

  it("历史消息里模型编造的截图路径同样显示占位，不再出现裂图", async () => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValueOnce(missingSnapshot());
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![第三季度经营简报](/var/folders/.ftai/browser-screenshots/browser-r66op6aj-viewport.png)",
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      expect(fileViewer.read).toHaveBeenCalledWith("/var/folders/.ftai/browser-screenshots/browser-r66op6aj-viewport.png");
      expect(htmlOf(root)).toContain("图片无法显示：第三季度经营简报");
      expect(htmlOf(root)).not.toContain("<img");
    } finally { await app.unmount(); }
  });

  it("替代文字为空时用文件名", async () => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValue(missingSnapshot());
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![](/Users/demo/missing/季度简报.png)",
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      const html = htmlOf(root);
      expect(html).toContain("图片无法显示：季度简报.png");
      expect(html).not.toContain("<img");
    } finally { await app.unmount(); }
  });

  it("本机路径连文件名都没有时只显示「图片无法显示」，不带冒号", async () => {
    const fileViewer = fileViewerStub();
    fileViewer.read.mockResolvedValue(missingSnapshot());
    const { root, app } = await mount(markdownView(fileViewer), {
      source: "![](/Users/demo/missing/)",
      imageBaseDirectory: CWD,
    });
    await flush();
    try {
      const html = htmlOf(root);
      expect(html).toContain("图片无法显示");
      expect(html).not.toMatch(/图片无法显示[：:]/);
    } finally { await app.unmount(); }
  });
});

describe("模型输出里的网络图片：默认拦截", () => {
  it("data: 图片照常内联", async () => {
    const { root, app, html } = await render("![内联图](data:image/png;base64,AAAA)");
    try {
      expect(html()).toContain('<img src="data:image/png;base64,AAAA"');
      expect(root).toBeDefined();
    } finally { await app.unmount(); }
  });

  it.each([
    ["普通 http", "![x](http://evil.example/a.png)", "http://evil.example/a.png"],
    ["普通 https", "![x](https://evil.example/a.png)", "https://evil.example/a.png"],
    ["大写协议", "![x](HTTPS://evil.example/a.png)", "https://evil.example/a.png"],
    ["协议相对", "![x](//evil.example/a.png)", "https://evil.example/a.png"],
    ["引用式图片", "![x][ref]\n\n[ref]: https://evil.example/a.png", "https://evil.example/a.png"],
  ])("%s 不渲染 img，改成「图片：<替代文字>」链接", async (_label, source, url) => {
    const { root, app } = await render(source);
    try {
      const html = htmlOf(root);
      expect(html).not.toContain("<img");
      expect(html).toContain("图片：x");
      expect(html).toContain('data-resource-href="' + url + '"');
    } finally { await app.unmount(); }
  });

  it("链接悬停所需的完整网址保存在 data-resource-href/title 上", async () => {
    const { root, app } = await render("![图](https://evil.example/a.png?q=secret)");
    try {
      const html = htmlOf(root);
      expect(html).toMatch(/(?:data-resource-href|title)="https:\/\/evil\.example\/a\.png\?q=secret"/);
      expect(html).toContain("图片：图");
    } finally { await app.unmount(); }
  });

  it("替代文字为空时用网址最后一段作为文字", async () => {
    const { root, app } = await render("![](https://cdn.example/shots/weekly.png)");
    try {
      const html = htmlOf(root);
      expect(html).not.toContain("<img");
      expect(html).toContain("图片：weekly.png");
    } finally { await app.unmount(); }
  });

  it("网址连文件名都没有时只显示「图片」，不带冒号", async () => {
    const { root, app } = await render("![](https://cdn.example/)");
    try {
      const html = htmlOf(root);
      expect(html).not.toContain("<img");
      expect(html).toContain("图片");
      expect(html).not.toContain("图片：");
    } finally { await app.unmount(); }
  });
});

describe("外面套了链接的图片", () => {
  it("图片变成纯文字，外层链接照常，悬停里带图片网址", async () => {
    const { root, app } = await render("[![替代文字](https://img.example/a.png)](https://target.example/page)");
    try {
      const html = htmlOf(root);
      expect(html).not.toContain("<img");
      expect(html).toContain("图片：替代文字");
      expect((html.match(/<a\b/gi) ?? []).length).toBe(1);
      expect(html).toContain('data-resource-href="https://target.example/page"');
      expect(html).not.toMatch(/<a[^>]*data-resource-href="https:\/\/img\.example\/a\.png"/);
      expect(html).toMatch(/<(?:span|div)[^>]*(?:title|data-resource-href)="https:\/\/img\.example\/a\.png"/);
    } finally { await app.unmount(); }
  });
});

describe("显式放行网络图片（非模型输出）", () => {
  it("传 allowRemoteImages 后网络图片照常内联", async () => {
    const { root, app, html } = await render("![公告图](https://cdn.example/banner.png)", {
      allowRemoteImages: true,
    });
    try {
      expect(html()).toContain('src="https://cdn.example/banner.png"');
      expect(root).toBeDefined();
    } finally { await app.unmount(); }
  });
});

describe("图片加载失败", () => {
  it("本机图片解码失败后换成文件不存在时的同一个灰色占位", async () => {
    const source = "![not-image.png](/Users/x/not-image.png)";
    const { root, app, html } = await render(source, { snapshot: imageSnapshot() });
    try {
      expect(html()).toContain("<img");
      dispatchMarkdownImageError(root);
      await flush();

      const unavailable = '<span class="markdown-image-unavailable">图片无法显示：not-image.png</span>';
      expect(html()).not.toContain("<img");
      expect(html()).toContain(unavailable);

      const missing = await render(source, { snapshot: missingSnapshot() });
      try {
        expect(missing.html()).toContain(unavailable);
      } finally {
        await missing.app.unmount();
      }
    } finally { await app.unmount(); }
  });

  it("data: 图片解码失败后换成灰色占位", async () => {
    const { root, app, html } = await render("![坏图](data:image/png;base64,AAAA)");
    try {
      expect(html()).toContain('<img src="data:image/png;base64,AAAA"');
      dispatchMarkdownImageError(root);
      await flush();

      expect(html()).not.toContain("<img");
      expect(html()).toContain('<span class="markdown-image-unavailable">图片无法显示：坏图</span>');
    } finally { await app.unmount(); }
  });

  it("传 allowRemoteImages 的入口加载失败后原样保留 img", async () => {
    const { root, app, html } = await render("![公告图](https://cdn.example/banner.png)", {
      allowRemoteImages: true,
    });
    try {
      expect(html()).toContain('src="https://cdn.example/banner.png"');
      dispatchMarkdownImageError(root);
      await flush();

      expect(html()).toContain('<img src="https://cdn.example/banner.png"');
      expect(html()).not.toContain("图片无法显示");
    } finally { await app.unmount(); }
  });
});

describe("图片链接与正文普通链接共用打开方式", () => {
  it("图片和正文经同一个应用端口解析，携带相同会话目录", async () => {
    for (const [source, href] of [["[正文链接](https://target.example/page)", "https://target.example/page"], ["![图片](https://img.example/a.png)", "https://img.example/a.png"]]) {
      const { root, app, fixture } = await mount(fileViewerStub(), { source, imageBaseDirectory: CWD });
      try {
        const link = root.querySelector('a[data-resource-href]')!;
        await import('react').then(({ act }) => act(async () => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }));
        expect(fixture.services.content.links.resolve).toHaveBeenCalledWith(href, CWD);
        expect(fixture.app.content.store.getState().target?.value).toBe(href);
      } finally { await app.unmount(); }
    }
  });
});
