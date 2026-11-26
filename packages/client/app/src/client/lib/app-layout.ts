/** 布局常量和纯计算；窗口测量、用户偏好和 IO 由应用实例持有。 */
export const NAVIGATION_WIDTH_KEY = 'sidebar-width';
export const SIDEBAR_COOKIE_NAME = 'sidebar_state';
export const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;

/**
 * 聊天区保底宽度：右栏拖到底时聊天列还能留下的宽度，也是右栏拖拽上限的真正来源
 * （`maxChangeWidth` 取 `工作区宽 − 这个值` 与比例档中更小的一个）。
 *
 * 定在 440 而不是更大：默认窗口 1280 减去图标栏与导航栏合计 340、页面留白 4 后工作区为 936px，
 * 每多留给聊天区 1px，右栏能拖到的宽度就少 1px。聊天区的消息流、输入区都是流式布局
 * （`min-w-0` + `flex-wrap` + 截断），440 仍可读；再往下走消息里的代码块会开始横向滚动。
 * 注意这个值只在用户主动把右栏拖到底时才会真正生效。
 *
 * 想让右栏更宽的另外两条路不占聊天区宽度：收起左侧导航栏（默认 +288px，52px 图标栏保留）、完整视图（`fullView`）。
 * 改这个值会连带改变 `WORKSPACE_MIN_WIDTH` / `APP_MIN_WIDTH` 与导航栏自动收起阈值；
 * 原生窗口最小宽度另由 Electron 管理；低于这组双面板需求时仍由自动折叠让位。
 */
export const CHAT_PANE_MIN_WIDTH = 440;
export const CHANGE_PANEL_MIN_WIDTH = 280;
/** 右栏默认/上限宽度均占工作区可用宽度的比例（大屏随工作区放大，小屏仍受聊天区最小宽度挤压） */
export const CHANGE_PANEL_DEFAULT_WIDTH_RATIO = 0.35;
/**
 * 拖拽上限比例。真正不能让步的约束是聊天区保底 `CHAT_PANE_MIN_WIDTH`，这条比例只是
 * 再加一层「右栏不该压过聊天区太多」的软约束，两者取小（见 `resolveWorkspaceColumnLayout`）。
 * 定在 0.65 而不是 0.5：右栏里的提交图、diff 这类宽内容在半屏下仍偏窄，而 0.5 会在工作区
 * 约 880px 以上就成为先触发的那条上限，用户明明还有空间也拖不动（0.65 把这个拐点推到约 1257px）。
 * 需要「右栏独占」时走完整视图（`fullView`），不靠把这个比例推到 1。
 */
export const CHANGE_PANEL_MAX_WIDTH_RATIO = 0.65;
/** 比例持久化值的合法区间，用于读取时钳制（防手改 localStorage 写入越界值） */
export const CHANGE_PANEL_MIN_RATIO = 0.1;
export const CHANGE_PANEL_MAX_RATIO = 0.9;
export const APP_INSET_HORIZONTAL_MAX = 16;
export const WORKSPACE_MIN_WIDTH = CHAT_PANE_MIN_WIDTH + CHANGE_PANEL_MIN_WIDTH;

export const APP_NAVIGATION_RAIL_WIDTH = 52;
export const APP_PAGE_GUTTER = 4;
export const APP_SHELL_RESERVED_WIDTH = APP_NAVIGATION_RAIL_WIDTH + APP_PAGE_GUTTER;
export const APP_MIN_WIDTH = WORKSPACE_MIN_WIDTH + APP_SHELL_RESERVED_WIDTH;
/**
 * 上下文侧栏宽度（不含图标栏）。对齐 Codex：其左栏连同图标栏最窄 290、默认 340、最宽 520，
 * 扣掉 52px 图标栏即 238 / 288 / 468。
 */
export const NAVIGATION_SIDEBAR_MIN_WIDTH = 238;
export const NAVIGATION_SIDEBAR_DEFAULT_WIDTH = 288;
export const NAVIGATION_SIDEBAR_MAX_WIDTH = 468;
export const NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD = 150;
/** 自动收起判定与拖拽上限共用的余量，勿在别处另定义（保证两套公式同源不漂移） */
export const AUTO_COLLAPSE_BUFFER = 24;

export interface WorkspaceColumnLayout {
  workspaceWidth: number;
  chatWidth: number;
  changePanelWidth: number;
  changePanelMinWidth: number;
  changePanelMaxWidth: number;
}

function clamp(value: number, min: number, max: number): number {
  const finiteValue = Number.isFinite(value) ? value : min;
  return Math.min(max, Math.max(min, finiteValue));
}

/** 旧键存的是整段左栏宽度；继续保存总宽度，使升级前后的用户偏好含义一致。 */
export function contextualSidebarWidthFromStored(stored: string | null): number {
  const totalWidth = Number.parseFloat(stored ?? "");
  return clamp(
    Number.isFinite(totalWidth) ? totalWidth - APP_NAVIGATION_RAIL_WIDTH : NAVIGATION_SIDEBAR_DEFAULT_WIDTH,
    NAVIGATION_SIDEBAR_MIN_WIDTH,
    NAVIGATION_SIDEBAR_MAX_WIDTH,
  );
}

/**
 * 左侧导航栏当前允许的最大宽度。
 * 与 SidebarProvider.evaluateResponsiveLayout 的收起阈值同源（同宽度来源、同常量）：
 * 收起条件是 rootWidth <= required + nav + reserved + BUFFER，
 * 故上限取 rootWidth - required - reserved - BUFFER - 1，保证拖满时严格不触发收起。
 * 下限 clamp 到 MIN 是刻意的：窗口窄到连 MIN 都放不下时由响应式收起接管，属正常降级。
 */
export function navigationSidebarWidthLimitFor(
  rootWidth: number,
  requiredContentWidth: number,
  reservedWidth = APP_INSET_HORIZONTAL_MAX,
): number {
  if (rootWidth <= 0) return NAVIGATION_SIDEBAR_MAX_WIDTH;
  return clamp(
    rootWidth - requiredContentWidth - reservedWidth - AUTO_COLLAPSE_BUFFER - 1,
    NAVIGATION_SIDEBAR_MIN_WIDTH,
    NAVIGATION_SIDEBAR_MAX_WIDTH,
  );
}

/**
 * 父布局唯一的列宽计算入口。
 * 右栏永远不超过聊天栏保留最小宽度后的真实剩余空间；空间不足时右栏先收缩到剩余值，绝不覆盖。
 * fullView（完整视图）时标签窗格占满整个工作区，主视图与它叠在同一格、轮流显示（见 AppShell）；
 * min=max 使 useColResize 的守卫自动禁用拖拽，且不污染 preferredChangePanelRatio。
 *
 * `minPanelWidth` 由调用方按当前活动标签给出（功能标签的 `minWidth`）。它只抬下限，
 * 不写偏好值，因此离开该标签后宽度自动回落到用户偏好；窗口窄到放不下时下限会被
 * `maxChangeWidth` 反向压低，声明了 minWidth 的标签仍要在更窄的宽度下可用。
 */
export function resolveWorkspaceColumnLayout(
  availableWidth: number,
  changePanelOpen: boolean,
  preferredRatio = CHANGE_PANEL_DEFAULT_WIDTH_RATIO,
  fullView = false,
  minPanelWidth = CHANGE_PANEL_MIN_WIDTH,
): WorkspaceColumnLayout {
  const normalizedWidth = Number.isFinite(availableWidth)
    ? Math.max(0, Math.floor(availableWidth))
    : 0;
  if (changePanelOpen && fullView) {
    return {
      workspaceWidth: normalizedWidth,
      chatWidth: 0,
      changePanelWidth: normalizedWidth,
      changePanelMinWidth: normalizedWidth,
      changePanelMaxWidth: normalizedWidth,
    };
  }
  const normalizedPreferredWidth = changePanelOpen
    ? Math.round(normalizedWidth * clamp(preferredRatio, CHANGE_PANEL_MIN_RATIO, CHANGE_PANEL_MAX_RATIO))
    : 0;
  const maxChangeWidth = changePanelOpen
    ? Math.max(0, Math.min(normalizedWidth * CHANGE_PANEL_MAX_WIDTH_RATIO, normalizedWidth - CHAT_PANE_MIN_WIDTH))
    : 0;
  // 下限被上限反向压低是刻意的：窗口窄到放不下这一档时宁可让内容更挤，
  // 也不能让 min > max——那会让 useColResize 的守卫直接禁掉拖拽。
  const minChangeWidth = changePanelOpen
    ? Math.min(Math.max(CHANGE_PANEL_MIN_WIDTH, minPanelWidth), maxChangeWidth)
    : 0;
  const renderedChangeWidth = changePanelOpen
    ? Math.min(maxChangeWidth, Math.max(minChangeWidth, normalizedPreferredWidth))
    : 0;

  return {
    workspaceWidth: normalizedWidth,
    // 覆盖模式仍保留主列的实际宽度，让自选列表沿用原有的自动靠左行为；
    // 详情面板仅通过绝对定位覆盖这块主列空间。
    chatWidth: Math.max(0, normalizedWidth - renderedChangeWidth),
    changePanelWidth: renderedChangeWidth,
    changePanelMinWidth: minChangeWidth,
    changePanelMaxWidth: maxChangeWidth,
  };
}

/**
 * 左侧导航栏自动收起阈值所需的工作区宽度。必须与 `resolveWorkspaceColumnLayout` 的下限同源：
 * 两处各自把最小宽度写进公式，只改一处会让窗口宽度卡在中间时导航栏认为「放得下」，
 * 而右栏实际拿不到那么宽、下限被静默降级。
 */
/** 自动恢复的滞回余量，与左侧栏 SidebarProvider 的同名常量取值一致，避免两侧手感不一。 */
export const CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS = 32;

export interface ChangePanelCollapseState { open: boolean; autoCollapsed: boolean }

/**
 * 展开右栏时要把窗口撑到多宽。
 *
 * 必须越过恢复阈值而不是「刚好够」：`win.setSize` 设的是窗口尺寸，而收放判据读的是根元素
 * 宽度，两者差几像素或舍一下位，撑完仍会差 1px 而被当场判回，用户就得点两次。
 * `nonWorkspaceWidth` 是窗口里工作区之外的部分（左栏当前宽度与 inset）。
 */
export function windowWidthForChangePanel(workspaceNeeded: number, nonWorkspaceWidth: number): number {
  return workspaceNeeded + Math.max(0, nonWorkspaceWidth) + CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS;
}

/**
 * 空间放不下右栏时收起它，而不是把它压到最小宽度以下。
 *
 * 收起只由窗口真的变窄触发（见调用点的 `shrinking` 判据，那里按窗口宽度而不是工作区宽度
 * 计算）——展开左侧栏同样会把工作区挤小，但窗口没变，不能把右栏收掉。
 * 可用宽度用的是当前工作区：左栏展开时它已被左栏占去一段，于是「左栏 + 聊天区 + 右栏」
 * 放不下时右栏就先让位，正好实现「变窄时右栏优先收起」。
 * 若没有这一层，窗口变窄时右栏会一路走到
 * `resolveWorkspaceColumnLayout` 里「下限被上限反向压低」的兜底，被压扁到读不出内容。
 * 那处兜底是对的（min > max 会让拖拽守卫直接禁掉拖动），缺的是上游这一层。
 *
 * `autoCollapsed` 用来区分「自动收的」和「用户手动关的」：只有前者会在窗口变宽后弹回来。
 * 右栏开着且宽度够时该标记始终清零，因此用户随后手动关闭不会被误判成自动收起。
 *
 * @param availableWidth 右栏可用的当前工作区宽度。左栏展开时它已被左栏挤小，
 *   因此窗口放不下两侧时右栏先于左栏收起，理由见上。
 */
export function resolveChangePanelAutoCollapse(
  availableWidth: number,
  requiredWidthWhenOpen: number,
  current: ChangePanelCollapseState,
  sideSidebarAutoCollapsed = false,
  shrinking = false,
): ChangePanelCollapseState {
  // 还没量到宽度时保持现状：启动那一帧宽度是 0，照判会把右栏收掉且记成自动收起。
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return current;
  if (current.open) {
    // 只有可用宽度真的变小才收起。用户刚点开右栏时工作区还没撑开，宽度当然不够，
    // 照收不误就会把点击当场推翻——撑宽是异步的，这一刻读到的还是旧宽度。
    // 撑不动时也维持展开、让内容挤一挤，好过点了没反应。
    return shrinking && availableWidth < requiredWidthWhenOpen
      ? { open: false, autoCollapsed: true }
      : { open: true, autoCollapsed: false };
  }
  // 恢复要比收起多让出一个滞回余量，否则在临界宽度上拖窗口会反复折叠。
  // 两侧都被挤走时依次弹回、左栏优先：左栏还在自动收起态，右栏就先等着——
  // 右栏抢先占住宽度会让左栏一直回不来，而左栏是主导航。
  return current.autoCollapsed
    && !sideSidebarAutoCollapsed
    && availableWidth >= requiredWidthWhenOpen + CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS
    ? { open: true, autoCollapsed: false }
    : current;
}

export function requiredWorkspaceWidth(
  changePanelOpen: boolean,
  fullView = false,
  minPanelWidth = CHANGE_PANEL_MIN_WIDTH,
  mainContentMinWidth = CHAT_PANE_MIN_WIDTH,
): number {
  const panelWidth = Math.max(CHANGE_PANEL_MIN_WIDTH, minPanelWidth);
  // 完整视图里主视图与标签轮流占满工作区，不并排：取两者下限中较大的那个
  if (changePanelOpen && fullView) return Math.max(panelWidth, mainContentMinWidth);
  return changePanelOpen
    ? mainContentMinWidth + panelWidth
    : CHAT_PANE_MIN_WIDTH;
}
