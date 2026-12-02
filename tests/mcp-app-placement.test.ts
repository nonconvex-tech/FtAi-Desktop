import { describe, expect, it } from "vitest";
import {
  mcpAppContainerDimensions,
  type McpAppPlacement,
} from "@/lib/mcp-app-host";

const SIDE_PANEL_RECT = { left: 900, top: 64, width: 520, height: 780 };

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
