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
});

describe("模型输出里的网络图片：默认拦截", () => {
  it("data: 图片照常内联", async () => {
    const { root, app, html } = await render("![内联图](data:image/png;base64,AAAA)");
    try {
      expect(html()).toContain('<img src="data:image/png;base64,AAAA"');
      expect(root).toBeDefined();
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
        // 带来源会话的网页链接直接在右栏内置浏览器打开，不弹确认
        expect(fixture.app.content.store.getState().target).toBeNull();
        expect([...fixture.app.browserRuntime.store.getState().tabs.values()].map(tab => tab.url)).toEqual([href]);
      } finally { await app.unmount(); }
    }
  });
});
