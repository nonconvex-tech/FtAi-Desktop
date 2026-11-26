import { describe, expect, it, vi } from "vitest";
import {
  MCP_APP_AVAILABLE_DISPLAY_MODES,
  MCP_APP_MAX_HEIGHT,
  buildMcpAppHostContext,
  mcpAppContainerDimensions,
  mcpAppSurfaceStyle,
  type McpAppPlacement,
} from "@/lib/mcp-app-host";

const SIDE_PANEL_RECT = { left: 900, top: 64, width: 520, height: 780 };
const INLINE_RECT = { left: 280, top: 220, width: 720, height: 240 };

function placement(overrides: Partial<McpAppPlacement> = {}): McpAppPlacement {
  return {
    displayMode: "inline",
    collapsed: false,
    hostRect: null,
    inlineHeight: 240,
    lastSize: { width: 640, height: 360 },
    ...overrides,
  };
}

describe("MCP App 位置状态", () => {
  it("inline 展开时使用 absolute 填充聊天锚点，由滚动容器原生跟随", () => {
    const style = mcpAppSurfaceStyle(placement({ hostRect: INLINE_RECT }));

    expect(style.position).toBe("absolute");
    expect(style.left).toBe("0px");
    expect(style.top).toBe("0px");
    expect(style.width).toBe("100%");
    expect(style.height).toBe("240px");
  });

  it("fullscreen 且标签可见时固定到侧栏宿主几何", () => {
    const style = mcpAppSurfaceStyle(placement({
      displayMode: "fullscreen",
      hostRect: SIDE_PANEL_RECT,
    }));

    expect(style.position).toBe("fixed");
    expect(style.left).toBe("900px");
    expect(style.top).toBe("64px");
    expect(style.width).toBe("520px");
    expect(style.height).toBe("780px");
  });

  it("inline 折叠时移出可视区保活，而不是销毁", () => {
    const style = mcpAppSurfaceStyle(placement({ collapsed: true, hostRect: INLINE_RECT }));

    expect(style.position).toBe("fixed");
    expect(style.left).toBe("-200vw");
    expect(style.pointerEvents).toBe("none");
    // 尺寸沿用最后有效值：归零会触发 iframe 重排
    expect(style.width).toBe("640px");
    expect(style.height).toBe("360px");
  });

  it("inline 锚点尚未注册时仍保持稳定的 absolute 尺寸", () => {
    const style = mcpAppSurfaceStyle(placement({ hostRect: null, inlineHeight: 320 }));

    expect(style.position).toBe("absolute");
    expect(style.left).toBe("0px");
    expect(style.height).toBe("320px");
  });

  it("fullscreen 但标签被切走或侧栏收起时同样移出可视区", () => {
    const style = mcpAppSurfaceStyle(placement({
      displayMode: "fullscreen",
      hostRect: null,
    }));

    expect(style.position).toBe("fixed");
    expect(style.left).toBe("-200vw");
    expect(style.width).toBe("640px");
  });

  it("fullscreen 时聊天流内的折叠状态不影响 iframe：它已经在侧栏", () => {
    const collapsed = mcpAppSurfaceStyle(placement({
      displayMode: "fullscreen",
      hostRect: SIDE_PANEL_RECT,
      collapsed: true,
    }));
    const expanded = mcpAppSurfaceStyle(placement({
      displayMode: "fullscreen",
      hostRect: SIDE_PANEL_RECT,
      collapsed: false,
    }));

    expect(collapsed).toEqual(expanded);
  });
});

describe("MCP App 容器尺寸", () => {
  it("inline 上报聊天区宽度与高度上限", () => {
    expect(mcpAppContainerDimensions(placement(), 720)).toEqual({
      width: 720,
      maxHeight: 1440,
    });
  });

  it("fullscreen 上报侧栏真实宽高，App 据此布局而非按模式猜测", () => {
    expect(mcpAppContainerDimensions(
      placement({ displayMode: "fullscreen", hostRect: SIDE_PANEL_RECT }),
      720,
    )).toEqual({ width: 520, height: 780 });
  });

  it("fullscreen 隐藏期间沿用最后有效尺寸，不上报零尺寸", () => {
    expect(mcpAppContainerDimensions(
      placement({ displayMode: "fullscreen", hostRect: null }),
      720,
    )).toEqual({ width: 640, height: 360 });
  });
});

describe("MCP App Host Context 的显示模式", () => {
  it("向 App 声明 inline 与 fullscreen，且不含未实现的 pip", () => {
    expect(MCP_APP_AVAILABLE_DISPLAY_MODES).toEqual(["inline", "fullscreen"]);
    expect(MCP_APP_AVAILABLE_DISPLAY_MODES).not.toContain("pip");
  });

  it("Host Context 如实反映当前显示模式", () => {
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    const base = {
      toolCallId: "call-1",
      toolName: "open_fft_home",
      theme: "light" as const,
      locale: "zh-CN",
      width: 720,
    };

    expect(buildMcpAppHostContext(base).displayMode).toBe("inline");
    expect(buildMcpAppHostContext({ ...base, displayMode: "fullscreen" }).displayMode)
      .toBe("fullscreen");
    expect(buildMcpAppHostContext(base).availableDisplayModes)
      .toEqual(["inline", "fullscreen"]);

    vi.unstubAllGlobals();
  });

  it("inline 高度上限为 1440，兼顾内联可视化完整性并避免聊天流被单个 App 无限撑开", () => {
    expect(MCP_APP_MAX_HEIGHT).toBe(1440);
  });
});
