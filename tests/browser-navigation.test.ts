import { describe, expect, it } from "vitest";
import {
  BROWSER_BLANK_URL,
  DEFAULT_BROWSER_SEARCH_ENGINE,
  browserAddressDisplayValue,
  compactBrowserAddress,
  isAllowedBrowserTabUrl,
  isAllowedBrowserUrl,
  resolveBrowserAddress,
  sanitizeBrowserFaviconUrl,
  selectBrowserFaviconUrl,
} from "@shared/browser/browser-navigation";

describe("browser address navigation", () => {
  it("接受 HTTP(S) 与 about:blank，并拒绝高权限协议", () => {
    expect(isAllowedBrowserUrl("https://example.com/path")).toBe(true);
    expect(isAllowedBrowserUrl("http://localhost:1420/test")).toBe(true);
    expect(isAllowedBrowserUrl(BROWSER_BLANK_URL)).toBe(true);
    expect(isAllowedBrowserUrl("file:///tmp/private.txt")).toBe(false);
    expect(isAllowedBrowserUrl("javascript:alert(1)")).toBe(false);
  });

  it("favicon 只接受网页资源和 data image", () => {
    expect(sanitizeBrowserFaviconUrl("https://example.com/favicon.ico")).toBe(
      "https://example.com/favicon.ico",
    );
    expect(sanitizeBrowserFaviconUrl("data:image/png;base64,AA==")).toBe(
      "data:image/png;base64,AA==",
    );
    expect(sanitizeBrowserFaviconUrl("file:///tmp/icon.png")).toBeNull();
    expect(sanitizeBrowserFaviconUrl("data:text/html,test")).toBeNull();
    expect(selectBrowserFaviconUrl([
      "file:///tmp/invalid.png",
      "https://example.com/favicon-32.png",
    ])).toBe("https://example.com/favicon-32.png");
    expect(selectBrowserFaviconUrl(["", "data:text/html,test"])).toBeNull();
  });

  it("补全主机地址，并将普通文本转成搜索 URL", () => {
    expect(DEFAULT_BROWSER_SEARCH_ENGINE).toBe("bing");
    expect(resolveBrowserAddress("example.com/docs")).toBe("https://example.com/docs");
    expect(resolveBrowserAddress("localhost:5173/test")).toBe("http://localhost:5173/test");
    expect(resolveBrowserAddress("侧边栏浏览器")).toBe(
      "https://www.bing.com/search?q=%E4%BE%A7%E8%BE%B9%E6%A0%8F%E6%B5%8F%E8%A7%88%E5%99%A8",
    );
  });

  it("按全局偏好使用百度、Google 或必应搜索", () => {
    expect(resolveBrowserAddress("侧边栏浏览器", "baidu")).toBe(
      "https://www.baidu.com/s?wd=%E4%BE%A7%E8%BE%B9%E6%A0%8F%E6%B5%8F%E8%A7%88%E5%99%A8",
    );
    expect(resolveBrowserAddress("side panel browser", "google")).toBe(
      "https://www.google.com/search?q=side%20panel%20browser",
    );
    expect(resolveBrowserAddress("side panel browser", "bing")).toBe(
      "https://www.bing.com/search?q=side%20panel%20browser",
    );
  });

  it("无协议且带显式端口的主机直接使用 HTTP", () => {
    expect(resolveBrowserAddress("intranet.example:7777")).toBe("http://intranet.example:7777/");
    expect(resolveBrowserAddress("intranet.example:7777/path")).toBe("http://intranet.example:7777/path");
    expect(resolveBrowserAddress("https://intranet.example:7777")).toBe("https://intranet.example:7777/");
  });

  it("未知显式协议失败关闭，空输入回到空白页", () => {
    expect(resolveBrowserAddress("ftp://example.com/private.txt")).toBeNull();
    expect(resolveBrowserAddress("javascript:alert(1)")).toBeNull();
    expect(resolveBrowserAddress("   ")).toBe(BROWSER_BLANK_URL);
    expect(browserAddressDisplayValue(BROWSER_BLANK_URL)).toBe("");
  });

  it("默认态只展示主机与端口，去掉 www. 前缀", () => {
    expect(compactBrowserAddress("https://www.example.com/docs/a?b=1#c")).toBe("example.com");
    expect(compactBrowserAddress("https://example.com/")).toBe("example.com");
    // 端口是识别本地服务的关键信息，不能一起省掉
    expect(compactBrowserAddress("http://localhost:5173/test")).toBe("localhost:5173");
    // 只去掉开头的 www.，域名内部出现的同名片段要保留
    expect(compactBrowserAddress("https://www.www.example.com/")).toBe("www.example.com");
    expect(compactBrowserAddress("https://wwwx.example.com/")).toBe("wwwx.example.com");
  });

  it("file:// 在标签模型与地址栏都被接受，其余协议一律挡住", () => {
    expect(isAllowedBrowserTabUrl("file:///Users/me/site/index.html")).toBe(true);
    expect(isAllowedBrowserTabUrl("https://example.com/")).toBe(true);
    expect(isAllowedBrowserTabUrl(BROWSER_BLANK_URL)).toBe(true);
    expect(isAllowedBrowserTabUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedBrowserTabUrl("ftp://example.com/a")).toBe(false);
    // 地址栏与产物预览共用同一套判定：手输本地路径也能打开，和常规浏览器一致
    expect(resolveBrowserAddress("file:///Users/me/site/index.html"))
      .toBe("file:///Users/me/site/index.html");
    // 放开的只有 file://，其他显式协议仍然失败关闭，不交给网页或系统处理
    expect(resolveBrowserAddress("javascript:alert(1)")).toBeNull();
  });

  it("本地产物地址展示为文件路径而不是 file:// URL", () => {
    expect(compactBrowserAddress("file:///Users/me/site/index.html"))
      .toBe("/Users/me/site/index.html");
    // 路径里的空格与中文在 URL 里是编码过的，展示时要还原成用户认得的写法
    expect(compactBrowserAddress("file:///Users/me/my%20site/%E9%A6%96%E9%A1%B5.html"))
      .toBe("/Users/me/my site/首页.html");
    // Windows 的 file:///C:/x 解出来带前导斜杠，去掉才是盘符路径
    expect(compactBrowserAddress("file:///C:/sites/index.html")).toBe("C:/sites/index.html");
  });

  it("空白页不展示地址，无法解析的地址原样保留", () => {
    expect(compactBrowserAddress(BROWSER_BLANK_URL)).toBe("");
    expect(compactBrowserAddress("")).toBe("");
    // 截出半截主机名会误导，解析不了就把原文交给用户判断
    expect(compactBrowserAddress("not a url")).toBe("not a url");
    expect(compactBrowserAddress("data:text/html,hi")).toBe("data:text/html,hi");
  });
});
