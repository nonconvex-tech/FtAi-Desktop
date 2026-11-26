import { describe, expect, it } from "vitest";
import {
  resolveBrowserFailure,
  type BrowserFailureCategory,
} from "@/lib/browser/browser-error.ts";

describe("浏览器加载失败分类", () => {
  it("按用户可采取的行动聚合常见网络错误", () => {
    expect(resolveBrowserFailure(-102, "ERR_CONNECTION_REFUSED")).toMatchObject({
      category: "connectionRefused",
      title: "siteUnreachable",
      errorCode: "ERR_CONNECTION_REFUSED",
    });
    // 连接被关闭、重置、中断对用户是同一件事：链路断了，重试或查网络
    expect(resolveBrowserFailure(-100, "").category).toBe("connectionClosed");
    expect(resolveBrowserFailure(-101, "").category).toBe("connectionClosed");
    expect(resolveBrowserFailure(-103, "").category).toBe("connectionClosed");
    // 超时来自两个不同层，但建议一致
    expect(resolveBrowserFailure(-7, "").category).toBe("timedOut");
    expect(resolveBrowserFailure(-118, "").category).toBe("timedOut");
    // DNS 解析失败的两个错误码
    expect(resolveBrowserFailure(-105, "").category).toBe("hostNotFound");
    expect(resolveBrowserFailure(-137, "").category).toBe("hostNotFound");
  });

  it("断网单独成一类，标题不说成站点问题", () => {
    const offline = resolveBrowserFailure(-106, "ERR_INTERNET_DISCONNECTED");
    expect(offline.category).toBe("offline");
    expect(offline.title).toBe("offline");
    // 本机没网时查代理和 DNS 没有意义
    expect(offline.suggestions).toEqual(["checkConnection"]);
    expect(offline.expandable).toBe(false);
  });

  it("证书失败按用户能修的三种情况细分", () => {
    expect(resolveBrowserFailure(-201, "").category).toBe("certificateDateInvalid");
    expect(resolveBrowserFailure(-200, "").category).toBe("certificateNameInvalid");
    expect(resolveBrowserFailure(-202, "").category).toBe("certificateAuthorityInvalid");
    // 吊销、自签、签名算法过弱都归到「不受信任」，用户能做的只有别继续
    expect(resolveBrowserFailure(-206, "").category).toBe("certificateAuthorityInvalid");
    expect(resolveBrowserFailure(-207, "").category).toBe("certificateAuthorityInvalid");
    expect(resolveBrowserFailure(-217, "").category).toBe("certificateAuthorityInvalid");
    expect(resolveBrowserFailure(-202, "").suggestions).toEqual([]);
    // 证书日期问题指向本机时钟，不该把用户引去查网络
    expect(resolveBrowserFailure(-201, "").suggestions).toEqual(["checkClock"]);
  });

  it("未收录的错误码照搬 Chromium 的 ERR_ 名称，非法描述才回落", () => {
    const known = resolveBrowserFailure(-353, "ERR_CACHE_MISS");
    expect(known.category).toBe("unknown");
    expect(known.errorCode).toBe("ERR_CACHE_MISS");
    // 描述不是标准 ERR_ 名称时不能原样展示，否则错误码位置会出现整句话
    expect(resolveBrowserFailure(-999, "something went wrong").errorCode).toBe("ERR_FAILED");
    expect(resolveBrowserFailure(-999, "").errorCode).toBe("ERR_FAILED");
  });

  it("应用侧失败展示内部原始标识，不编造 ERR_ 码，也不显示成站点问题", () => {
    const renderer = resolveBrowserFailure("renderer", "renderer_process_gone");
    expect(renderer.category).toBe("rendererUnavailable");
    expect(renderer.title).toBe("pageUnavailable");
    expect(renderer.errorCode).toBe("renderer_process_gone");

    // 无响应被结束与进程崩溃共用同一类错误页，错误码位置显示各自的原因
    const unresponsive = resolveBrowserFailure("renderer", "renderer_unresponsive");
    expect(unresponsive.category).toBe("rendererUnavailable");
    expect(unresponsive.title).toBe("pageUnavailable");
    expect(unresponsive.suggestions).toEqual(["reloadPage"]);
    expect(unresponsive.errorCode).toBe("renderer_unresponsive");

    const setup = resolveBrowserFailure("setup", "ipc_unavailable");
    expect(setup.category).toBe("browserUnavailable");
    expect(setup.errorCode).toBe("ipc_unavailable");

    expect(resolveBrowserFailure("setup", "unsupported_protocol")).toMatchObject({
      category: "unsupportedProtocol",
      errorCode: "unsupported_protocol",
    });
  });

  it("未知的应用侧失败原因回落到浏览器不可用，不回落到网络失败", () => {
    const unlisted = resolveBrowserFailure("setup", "browser_context_menu_labels_invalid_v2");
    expect(unlisted.category).toBe("browserUnavailable");
    // 落到 unknown 会把标题显示成「无法访问此站点」，把用户引去排查网络
    expect(unlisted.title).toBe("pageUnavailable");
    // 分类可以兜底，错误码不行：原样透出才能让日志和界面对得上
    expect(unlisted.errorCode).toBe("browser_context_menu_labels_invalid_v2");
    // createWebview 抛出的原生异常没有稳定标识，至少要留下失败所处的阶段
    expect(resolveBrowserFailure("setup", "").errorCode).toBe("setup");
    expect(resolveBrowserFailure("renderer", "").errorCode).toBe("renderer");
  });

  it("可展开详情与「检查代理」建议严格同步", () => {
    const categories: readonly number[] = [-102, -105, -100, -104, -7, -106, -324, -310, -201, -200, -202, -107, -999];
    for (const code of categories) {
      const info = resolveBrowserFailure(code, "");
      expect(info.expandable).toBe(info.suggestions.includes("checkProxy"));
    }
  });

  it("每个分类都有标题与建议列表，不会渲染出空文案", () => {
    const samples: Record<BrowserFailureCategory, () => ReturnType<typeof resolveBrowserFailure>> = {
      connectionRefused: () => resolveBrowserFailure(-102, ""),
      hostNotFound: () => resolveBrowserFailure(-105, ""),
      connectionClosed: () => resolveBrowserFailure(-100, ""),
      connectionFailed: () => resolveBrowserFailure(-104, ""),
      timedOut: () => resolveBrowserFailure(-7, ""),
      offline: () => resolveBrowserFailure(-106, ""),
      emptyResponse: () => resolveBrowserFailure(-324, ""),
      tooManyRedirects: () => resolveBrowserFailure(-310, ""),
      certificateDateInvalid: () => resolveBrowserFailure(-201, ""),
      certificateNameInvalid: () => resolveBrowserFailure(-200, ""),
      certificateAuthorityInvalid: () => resolveBrowserFailure(-202, ""),
      tls: () => resolveBrowserFailure(-107, ""),
      unsupportedProtocol: () => resolveBrowserFailure("setup", "unsupported_protocol"),
      browserUnavailable: () => resolveBrowserFailure("setup", "ipc_unavailable"),
      rendererUnavailable: () => resolveBrowserFailure("renderer", "guest_destroyed"),
      unknown: () => resolveBrowserFailure(-2, ""),
    };
    for (const [category, resolve] of Object.entries(samples)) {
      const info = resolve();
      expect(info.category).toBe(category);
      expect(info.title).toBeTruthy();
      expect(info.errorCode).toBeTruthy();
      expect(Array.isArray(info.suggestions)).toBe(true);
    }
  });
});
