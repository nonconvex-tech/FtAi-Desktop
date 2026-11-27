import { describe, expect, it } from "vitest";
import {
  browserEntryPlacement,
  type BrowserEntryPlacementInput,
} from "@/lib/browser/browser-capture-visibility.ts";

/**
 * Agent 截图时 webview 该摆在哪。
 *
 * 落点数字按真实布局取：视口 1440×900，右栏内容区在 left:1000。
 * 进设置页时 AppShell 把对话主内容整块移到 `left:-200vw`（尺寸一点没变），
 * 于是宿主量出来仍是个有效矩形，只是整体挪到了负两屏之外——这一种最容易漏，
 * 因为它走的是「判定为可见」那条分支，而不是显式隐藏那条。
 */

const VIEWPORT = { width: 1440, height: 900 };
const HOST_RECT = { left: 1000, top: 60, width: 420, height: 800 };
/** 设置页：整块主内容左移两屏，宿主几何跟着走，右边界落到 -1460。 */
const SETTINGS_HOST_RECT = { left: 1000 - 2 * VIEWPORT.width, top: 60, width: 420, height: 800 };
/**
 * 不在侧栏显示时（parked、armed）网页按这个标签上次的侧栏尺寸排版，没给（从没停稳过）就按 1280×720，窗口放不下取最大 16:9；
 * 视口 1440×900 放得下，就是 1280×720。armed 放在窗口右下角、只留 2 像素在窗口内（画中画实时取流
 * 会把落在网页上的用户鼠标画进画面）。
 */
const HIDDEN_RECT = { left: VIEWPORT.width - 2, top: VIEWPORT.height - 2, width: 1280, height: 720 };

function input(overrides: Partial<BrowserEntryPlacementInput> = {}): BrowserEntryPlacementInput {
  return {
    visible: true,
    hostRect: HOST_RECT,
    armedForCapture: false,
    viewport: VIEWPORT,
    ...overrides,
  };
}

/** 落点与视口有没有交集——这是能不能截到图的唯一判据。 */
function intersectsViewport(rect: { left: number; top: number; width: number; height: number }) {
  return rect.left < VIEWPORT.width
    && rect.top < VIEWPORT.height
    && rect.left + rect.width > 0
    && rect.top + rect.height > 0;
}

describe("webview 落点", () => {
  it("标签就是当前活动标签：按宿主几何正常展示", () => {
    const placement = browserEntryPlacement(input());

    expect(placement.mode).toBe("visible");
    expect(placement.rect).toStrictEqual(HOST_RECT);
  });

  it("用户切到别的会话或别的标签：移出视口保活", () => {
    const placement = browserEntryPlacement(input({ visible: false }));

    expect(placement.mode).toBe("parked");
    expect(intersectsViewport(placement.rect)).toBe(false);
    // 尺寸要稳住，webview 尺寸归零会触发重排；这里没给上次的侧栏尺寸，按 1280×720 排版
    expect(placement.rect.width).toBe(HIDDEN_RECT.width);
    expect(placement.rect.height).toBe(HIDDEN_RECT.height);
  });

  it("右栏收起（宿主量不出尺寸）：同样移出视口保活", () => {
    const placement = browserEntryPlacement(input({ visible: false, hostRect: null }));

    expect(placement.mode).toBe("parked");
    expect(intersectsViewport(placement.rect)).toBe(false);
  });

  it("切到别的会话时截图：用固定尺寸，不随当前前台面板的宽度变化", () => {
    // side 宿主几何是所有会话共用的一份，反映「当前前台面板现在多大」。拖动当前侧边栏
    // 会改变它，但那跟别的会话里那个标签无关，截图尺寸不能跟着变
    const narrow = browserEntryPlacement(input({
      visible: false,
      armedForCapture: true,
      hostRect: { left: 1000, top: 60, width: 300, height: 800 },
    }));
    const wide = browserEntryPlacement(input({
      visible: false,
      armedForCapture: true,
      hostRect: { left: 700, top: 60, width: 720, height: 800 },
    }));

    expect(narrow.mode).toBe("armed");
    expect(intersectsViewport(narrow.rect)).toBe(true);
    expect(narrow.rect).toStrictEqual(HIDDEN_RECT);
    // 面板从 300 拖到 720，截图落点完全一致
    expect(narrow.rect).toStrictEqual(wide.rect);
  });

  it("右栏收起时要截图：没有宿主几何，armed 用固定尺寸 1280×720 挪回视口内", () => {
    // 收起是平滑动画，宿主几何会逐帧变成动画中途的极小值（实测约 1px）；armed 不看宿主尺寸，一律用固定尺寸，截图不会畸形。
    const placement = browserEntryPlacement(input({
      visible: false,
      hostRect: null,
      armedForCapture: true,
    }));

    expect(placement.mode).toBe("armed");
    expect(intersectsViewport(placement.rect)).toBe(true);
    expect(placement.rect).toStrictEqual(HIDDEN_RECT);
  });

  it("停在设置页时要截图：判定为可见但落点在两屏之外，照样得挪回视口内并用固定尺寸", () => {
    const placement = browserEntryPlacement(input({
      hostRect: SETTINGS_HOST_RECT,
      armedForCapture: true,
    }));

    expect(placement.mode).toBe("armed");
    expect(intersectsViewport(placement.rect)).toBe(true);
    expect(placement.rect).toStrictEqual(HIDDEN_RECT);
  });

  it("停在设置页但没在截图：落点保持原样，不改动现有行为", () => {
    const placement = browserEntryPlacement(input({ hostRect: SETTINGS_HOST_RECT }));

    expect(placement.mode).toBe("visible");
    expect(placement.rect).toStrictEqual(SETTINGS_HOST_RECT);
  });

  it("标签本来就在用户眼前时要截图：保持原样，不能把画面变透明", () => {
    const placement = browserEntryPlacement(input({ armedForCapture: true }));

    expect(placement.mode).toBe("visible");
    expect(placement.rect).toStrictEqual(HOST_RECT);
  });
});

// 按标签计数、嵌套、异常复位和 DOM 更新由 browser-capture-runtime.test.ts 直接验证 React 资源层。
