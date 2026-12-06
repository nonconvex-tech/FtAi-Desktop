/** 浏览器资源的纯几何计算，不持有任何框架状态。 */
/** webview 容器的落点，单位是 CSS 像素。 */
export interface BrowserEntryRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * - `visible`：正常展示给用户。
 * - `parked`：移出视口保活。隐藏只能这么做——`display` 会拆掉 Guest，
 *   `visibility` 管不住 Guest 这个独立合成层。
 * - `armed`：为截图或画中画取流临时留在视口内，不透明度归零；只在窗口右下角留 2×2 像素（见 `armedFallbackRect`）。
 *   内置整页截图撑大 webview 时同样是 armed、同样只留右下角 2×2，尺寸取「整页尺寸与窗口两者中较小的」。
 */
export type BrowserEntryPlacement =
  | { mode: "visible"; rect: BrowserEntryRect }
  | { mode: "parked"; rect: BrowserEntryRect }
  | { mode: "armed"; rect: BrowserEntryRect };

export interface BrowserEntryPlacementInput {
  /** 这个标签此刻该不该展示给用户。 */
  visible: boolean;
  /** 宿主内容区的几何；宿主量不出尺寸时为 null。 */
  hostRect: BrowserEntryRect | null;
  /** 这个标签是否正为截图临时留在视口内。 */
  armedForCapture: boolean;
  /** 视口尺寸，用来判断落点到底在不在屏幕内。 */
  viewport: { width: number; height: number };
  /** 主进程为整页截图请求把 webview 撑到的整页 CSS 尺寸；没在撑大时为 null 或不给。 */
  captureSurface?: { width: number; height: number } | null;
  /**
   * 这个标签上次在侧栏里显示时的尺寸；没显示过时为 null 或不给。不在侧栏显示时（移出视口、为截图、为画中画取流）
   * 网页按它排版，没有才按 1280×720（照 Codex 的 `lastVisibleBounds ?? {width:1280,height:720}`），见 `hiddenEntrySize`。
   */
  hiddenSize?: { width: number; height: number } | null;
}

/**
 * armed 在窗口里留下的边长（CSS 像素）。2 是实测值（开发版走查）：留 2×2 时画中画取流
 * 滚动、换页都出完整画面，视口、区域与整页截图和放在左上角时逐字节相同，按坐标点击照常生效；1 像素没有测过。
 */
const ARMED_SLIVER = 2;

/** armed 的落点：左上角放在窗口右下角往里 2 像素处，网页其余部分伸到窗口右边和下边之外。 */
function armedAtCorner(viewport: { width: number; height: number }, size: { width: number; height: number }): BrowserEntryRect {
  return { left: viewport.width - ARMED_SLIVER, top: viewport.height - ARMED_SLIVER, ...size };
}

/**
 * armed 截图（以及为画中画取流）统一用的落点：窗口右下角，只有左上角 2×2 像素落在窗口里，尺寸见 `hiddenEntrySize`。
 *
 * 为什么不整块铺在窗口里：Guest 只有与窗口有交集时 Chromium 才为它合成画面（整块移出窗口时取流 0 帧、截图超时），
 * 但实时取流又会把用户的鼠标指针画进画面，只要指针落在 Guest 所占的窗口区域里。原先放在左上角 1280×720，
 * 几乎整个窗口都算 Guest 的区域，用户在窗口里动鼠标，画中画里就跟着出现指针。只留右下角 2×2，
 * 两头都顾到：仍有交集、照常出画面，指针只有进到这 2×2 里才会被画进去。截图与坐标动作按网页自己的坐标系算，不受落点影响。
 *
 * armed 一律用固定尺寸、不读 `hostRect`：`hostRect` 是所有会话共用的「当前前台面板」实时几何，armed 的标签往往不属于当前前台，
 * 用它会让拖侧边栏（甚至在别的会话里拖）改变这个标签的截图尺寸。固定尺寸把截图画布和当前 UI 状态彻底解耦，尺寸稳定、可预测。
 */
export function armedFallbackRect(viewport: { width: number; height: number }, size?: { width: number; height: number } | null): BrowserEntryRect {
  return armedAtCorner(viewport, hiddenEntrySize(viewport, size));
}

export function browserEntryPlacement(input: BrowserEntryPlacementInput): BrowserEntryPlacement {
  const { visible, hostRect, armedForCapture, viewport, captureSurface, hiddenSize } = input;

  // 内置整页截图参考 Codex 的做法临时撑大 webview。撑大的尺寸不能比宿主窗口大——比窗口大时截出来是
  // 平铺重复的错图——所以尺寸与窗口取小；容器透明，用户正看着这个标签也一样看不到撑大过程。
  // 撑不到整页尺寸的部分不截，由主进程在结果里写明 truncated。
  // 落点与 armedFallbackRect 一样放在窗口右下角、只留 2×2：撑大期间画中画仍在取流，铺在窗口里会把用户的指针画进去。
  // 这里只要求尺寸不超过窗口，没要求整块落在窗口里：实测长页、比窗口宽的页撑大后放右下角，截出的整页与放左上角时逐字节相同。
  if (captureSurface) {
    return {
      mode: "armed",
      rect: armedAtCorner(viewport, {
        width: Math.min(captureSurface.width, viewport.width),
        height: Math.min(captureSurface.height, viewport.height),
      }),
    };
  }

  // 判据是落点与视口有没有交集，不是 visible 这个标志本身：进设置页时 AppShell 把对话
  // 主内容整块移到 left:-200vw，尺寸一点没变，宿主因此仍量得出有效几何、仍判定为「可见」，
  // 可落点已经在两屏之外了。只看标志会漏掉这一种。
  if (visible && hostRect && (!armedForCapture || intersectsViewport(hostRect, viewport))) {
    return { mode: "visible", rect: hostRect };
  }

  if (armedForCapture) {
    // 一律用固定尺寸，不读 hostRect：hostRect 是所有会话共用的「当前前台面板」实时几何，
    // 而 armed 的标签往往不属于当前前台（切走、切到别的会话）。用它会让「拖当前侧边栏」
    // 甚至「在别的会话里拖」都改变这个标签的截图尺寸。固定尺寸把截图和当前 UI 彻底解耦。
    return { mode: "armed", rect: armedFallbackRect(viewport, hiddenSize) };
  }

  // 移出可视区保活。排版尺寸与 armed 相同：不在侧栏里显示时一律按同一个尺寸（上次的侧栏尺寸，没有就 1280×720），
  // 截图、取流、执行坐标动作时网页不会因为换了落点而重排，agent 看到的坐标系也一直是同一个。
  return {
    mode: "parked",
    rect: { left: -2 * viewport.width, top: 0, ...hiddenEntrySize(viewport, hiddenSize) },
  };
}

/** 落点与视口有没有交集：Chromium 只为落在视口内的 Guest 合成画面，用户也只看得见这一部分。 */
export function intersectsViewport(
  rect: BrowserEntryRect,
  viewport: { width: number; height: number },
): boolean {
  return rect.left < viewport.width
    && rect.top < viewport.height
    && rect.left + rect.width > 0
    && rect.top + rect.height > 0;
}

/**
 * 标签从没在侧栏里显示过时，不在侧栏显示（移出视口、为截图、为画中画取流三种放法）的网页排版尺寸：参考 Codex 内置浏览器的默认 1280×720。
 * 在侧栏里显示过之后改按上次的侧栏尺寸（见 `BrowserEntryPlacementInput.hiddenSize`）；在侧栏里显示时照旧按侧栏尺寸；整页截图撑大的规则不变。
 */
export const HIDDEN_ENTRY_SIZE = { width: 1280, height: 720 } as const;

/**
 * 标签在侧栏里的尺寸要保持不变这么久，才记成它的「上次侧栏尺寸」（见 `BrowserEntryPlacementInput.hiddenSize`）。
 * 右栏收起、展开时网页仍按侧栏排版，宽度一帧帧变化（实测收起约 250 毫秒从 365 缩到 0），动画中途的尺寸不能记；
 * 拖宽侧栏、改窗口大小同理，停稳了再记。收放动画是 `--sidebar-layout-motion-duration`（240 毫秒），取 400 毫秒；
 * 多出的 160 毫秒余量**无依据**（Codex 没有这一步：它在侧栏开始收起时就把标签当作不可见，动画中途不记）。
 */
export const VISIBLE_SIZE_SETTLE_MS = 400;

/**
 * 不在侧栏里显示时的排版尺寸：上次的侧栏尺寸（`size`），没有就 1280×720；窗口放不下时等比缩到窗口里放得下
 * （宽高各自四舍五入，再各自不超过窗口），只缩不放。
 * 例：没有上次尺寸、窗口 1000×700 → 1000×563；上次 1500×900、窗口 1000×600 → 1000×600；上次 365×712、窗口 1600×900 → 365×712。
 *
 * 为什么沿用侧栏尺寸（照 Codex）：只用固定的 1280×720 时，每次点画中画展开侧栏、再收起，网页都要在 16:9 与侧栏的比例之间重排一次，
 * agent 这一轮还在跑时还可能按重排前的截图坐标点偏。沿用之后只有第一次展开时重排一次，画中画随之是侧栏的比例。
 */
export function hiddenEntrySize(
  viewport: { width: number; height: number },
  size?: { width: number; height: number } | null,
): { width: number; height: number } {
  const target = size && Number.isFinite(size.width) && size.width > 0 && Number.isFinite(size.height) && size.height > 0
    ? size
    : HIDDEN_ENTRY_SIZE;
  const base = Number.isFinite(viewport.width)
    && viewport.width > 0
    && Number.isFinite(viewport.height)
    && viewport.height > 0
    ? viewport
    : target;
  // 只缩不放：窗口放得下时原样排版。四舍五入可能比窗口多出半个像素，所以再各自夹一次。
  const scale = Math.min(1, base.width / target.width, base.height / target.height);
  return {
    width: Math.max(1, Math.min(Math.round(target.width * scale), base.width)),
    height: Math.max(1, Math.min(Math.round(target.height * scale), base.height)),
  };
}
