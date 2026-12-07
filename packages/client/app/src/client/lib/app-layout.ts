/** 布局常量和纯计算；窗口测量、用户偏好和 IO 由应用实例持有。 */
export const NAVIGATION_WIDTH_KEY = 'sidebar-width';
export const SIDEBAR_COOKIE_NAME = 'sidebar_state';
export const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;

/** 右栏最窄的宽度（照 Codex 右侧面板的 320）。 */
export const CHANGE_PANEL_MIN_WIDTH = 320;
/** 右栏开着时拖到最宽也至少留给对话区的宽度（照 Codex 右侧面板常规模式的 352）。 */
export const CHANGE_PANEL_CHAT_RESERVE = 352;

/** 方案 C+ 单栏架构下已移除最左图标条，保留 0 值常量兼容历史引用与计算公式。 */
export const APP_NAVIGATION_RAIL_WIDTH = 0;
export const APP_PAGE_GUTTER = 4;
export const APP_SHELL_RESERVED_WIDTH = APP_NAVIGATION_RAIL_WIDTH + APP_PAGE_GUTTER;
/**
 * 统一导航侧栏宽度：默认 256px（较旧双栏 52+288=340px 释放约 84px 画布横向空间），
 * 最小 220px 保证底部「账号 + 设备 + 设置」不拥挤，最大 468px。
 */
export const NAVIGATION_SIDEBAR_MIN_WIDTH = 220;
export const NAVIGATION_SIDEBAR_DEFAULT_WIDTH = 256;
export const NAVIGATION_SIDEBAR_MAX_WIDTH = 468;
export const NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD = 150;
/** 左栏最宽也给窗口其余部分留的宽度（照 Codex 左栏的 240）。 */
export const NAVIGATION_CONTENT_RESERVE = 240;

/** 拖动右栏手柄时收起与进完整视图的吸附距离：最窄宽度的一半（照 Codex）。 */
export const CHANGE_PANEL_SNAP_WIDTH = CHANGE_PANEL_MIN_WIDTH / 2;
export interface ChangePanelDragResult {
  open: boolean;
  fullView: boolean;
  /** 新的比例；收起或完整视图时为 null，比例不动。 */
  ratio: number | null;
}

/**
 * 拖动右栏手柄时，按指针给出、没夹进范围的宽度决定右栏开合、是否进完整视图与新的比例（照 Codex）：
 * - 不足 160 收起，拖回 160 以上重新展开；
 * - 有活动标签、拖过最宽且对话区剩不到 160 时进完整视图，拖回来退出；
 * - 其余情况更新比例。
 * `workspaceWidth` 用拖动开始时的工作区宽度，拖动中右栏开合、进出完整视图不改变判据。
 * 松手时只有「开着且不在完整视图」才写偏好，与这里的结果一致。
 */
export function resolveChangePanelDrag(size: number, workspaceWidth: number, hasActiveTab: boolean): ChangePanelDragResult {
  const open = size >= CHANGE_PANEL_SNAP_WIDTH;
  const fullView = hasActiveTab
    && size > changePanelWidthRange(workspaceWidth).max
    && workspaceWidth - size < CHANGE_PANEL_SNAP_WIDTH;
  return { open, fullView, ratio: open && !fullView ? changePanelRatioFromWidth(size, workspaceWidth) : null };
}

/*
 * 窗口变窄变宽时左右栏的收放（照 Codex）。只在宽度越过阈值的那一次测量时动作；
 * 不越线时什么都不做，右栏宽度不够就压窄对话区，不再按对话区的保底宽度收起右栏，也不撑宽窗口。
 */
/** 工作区宽度不超过这个值、且左栏开着时收起右栏。 */
export const WORKSPACE_WIDE_BREAKPOINT = 960;
/** 工作区宽度不超过这个值时，不管左栏都收起右栏。 */
export const WORKSPACE_NARROW_BREAKPOINT = 720;
/** 窗口宽度不超过这个值时收起左栏（用户这次运行里没手动开合过左栏时）。 */
export const SHELL_NARROW_BREAKPOINT = 720;

/** 上一次测量留下的、判断「越线」要用的状态。 */
export interface WindowResizeMemory {
  /** 上一次的工作区宽度；还没量过为 null，第一次测量按从无穷宽变过来算。 */
  workspaceWidth: number | null;
  /** 上一次窗口是否窄到不超过 720；初始按不窄算。 */
  shellNarrow: boolean;
}
export interface WindowResizeInput {
  /** 窗口宽度。 */
  shellWidth: number;
  /** 工作区宽度：窗口去掉页面留白，与左栏开合无关（Codex 是页面主体加上左栏当前的宽度）。 */
  workspaceWidth: number;
  /** 这一页有没有左栏。 */
  leftAvailable: boolean;
  leftOpen: boolean;
  /** 用户这次运行里还没手动开合过左栏。 */
  leftAuto: boolean;
  /** 这一页显示右栏。 */
  rightAvailable: boolean;
  /** 右栏处在完整视图、活动标签承载对话（侧聊），不随窗口收起。 */
  rightRetained: boolean;
}
export interface WindowResizeDecision {
  memory: WindowResizeMemory;
  /** 自动开合左栏；不动时不给。 */
  leftOpen?: boolean;
  /** 收起右栏，或恢复之前自动收起的右栏；不动时不给。 */
  rightPanel?: 'collapse' | 'restore';
}

export function resolveWindowResizeLayout(memory: WindowResizeMemory, input: WindowResizeInput): WindowResizeDecision {
  const previous = memory.workspaceWidth ?? Number.POSITIVE_INFINITY;
  const width = input.workspaceWidth;
  const belowWide = width <= WORKSPACE_WIDE_BREAKPOINT;
  const belowNarrow = width <= WORKSPACE_NARROW_BREAKPOINT;
  const shellNarrow = input.shellWidth <= SHELL_NARROW_BREAKPOINT;
  const crossedWide = belowWide !== previous <= WORKSPACE_WIDE_BREAKPOINT;
  const crossedNarrow = belowNarrow !== previous <= WORKSPACE_NARROW_BREAKPOINT;
  const crossedShell = shellNarrow !== memory.shellNarrow;
  const next: WindowResizeDecision = { memory: { workspaceWidth: width, shellNarrow } };
  if (!crossedWide && !crossedNarrow && !crossedShell) return next;
  // 左栏只在窗口越过 720 时自动开合；右栏的判断按左栏开合之后的样子算。
  const leftAuto = input.leftAvailable && input.leftAuto && crossedShell;
  const leftWillBeOpen = leftAuto ? !shellNarrow : input.leftAvailable && input.leftOpen;
  if (leftAuto) next.leftOpen = !shellNarrow;
  const collapse = input.rightAvailable
    && !input.rightRetained
    && ((crossedWide && leftWillBeOpen && belowWide) || (crossedNarrow && belowNarrow));
  if (collapse) next.rightPanel = 'collapse';
  else if (!(belowNarrow || (leftWillBeOpen && belowWide))) next.rightPanel = 'restore';
  return next;
}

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

/*
 * 右栏宽度照 Codex 右侧面板：偏好存的不是像素、也不是占工作区的比例，而是「在最窄与最宽之间的位置」
 * （0 = 最窄、1 = 最宽）。窗口变宽变窄时右栏按这个位置伸缩，对话区始终至少留 352。
 */

/** 右栏可调的宽度范围：最窄 320，最宽给对话区留 352；工作区窄到 672 以下时两端都是 320。 */
export function changePanelWidthRange(workspaceWidth: number): { min: number; max: number } {
  const width = Number.isFinite(workspaceWidth) ? Math.max(0, workspaceWidth) : 0;
  return {
    min: CHANGE_PANEL_MIN_WIDTH,
    max: Math.max(CHANGE_PANEL_MIN_WIDTH, width - CHANGE_PANEL_CHAT_RESERVE),
  };
}

/** 比例（0 = 最窄、1 = 最宽）换成右栏宽度。取整到像素，与对话列的宽度互补。 */
export function changePanelWidthFromRatio(ratio: number, workspaceWidth: number): number {
  const { min, max } = changePanelWidthRange(workspaceWidth);
  return Math.round(min + clamp(ratio, 0, 1) * (max - min));
}

/** 右栏宽度换成比例：先夹进范围再换；范围只有一个值时比例是 0（照 Codex）。 */
export function changePanelRatioFromWidth(width: number, workspaceWidth: number): number {
  const { min, max } = changePanelWidthRange(workspaceWidth);
  if (max <= min) return 0;
  return (clamp(width, min, max) - min) / (max - min);
}

/**
 * 没存过偏好时右栏的默认宽度（照 Codex）：至少 320；工作区宽时取窗口内容高的 1.6 倍，
 * 但给对话区至少留 500；工作区窄时取 640，给对话区至少留 352。
 */
export function defaultChangePanelWidth(workspaceWidth: number, shellHeight: number): number {
  return Math.max(
    CHANGE_PANEL_MIN_WIDTH,
    Math.min(1.6 * shellHeight, workspaceWidth - 500),
    Math.min(640, workspaceWidth - CHANGE_PANEL_CHAT_RESERVE),
  );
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
 * 左侧导航栏当前允许的最大宽度（照 Codex）：左栏连同图标栏不超过 520，也不超过窗口宽度减 240，
 * 再夹在 238～468。窗口窄到连最窄都放不下时仍给最窄，由窗口越过 720 时的自动收起让位。
 */
export function navigationSidebarWidthLimitFor(rootWidth: number): number {
  if (!Number.isFinite(rootWidth) || rootWidth <= 0) return NAVIGATION_SIDEBAR_MAX_WIDTH;
  return clamp(
    rootWidth - NAVIGATION_CONTENT_RESERVE - APP_NAVIGATION_RAIL_WIDTH,
    NAVIGATION_SIDEBAR_MIN_WIDTH,
    NAVIGATION_SIDEBAR_MAX_WIDTH,
  );
}

/**
 * 父布局唯一的列宽计算入口。右栏宽度由比例按 `changePanelWidthFromRatio` 换算（照 Codex）。
 * fullView（完整视图）时标签窗格占满整个工作区，主视图与它叠在同一格、轮流显示（见 AppShell）；
 * min=max 使 useColResize 的守卫自动禁用拖拽，且不污染偏好比例。
 *
 * `minPanelWidth` 由调用方按当前活动标签给出（功能标签的 `minWidth`，Codex 没有这一项）。它只抬下限，
 * 不写偏好值，因此离开该标签后宽度自动回落到用户偏好；窗口窄到放不下时下限会被
 * `maxChangeWidth` 反向压低，声明了 minWidth 的标签仍要在更窄的宽度下可用。
 */
export function resolveWorkspaceColumnLayout(
  availableWidth: number,
  changePanelOpen: boolean,
  preferredRatio: number,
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
  const range = changePanelWidthRange(normalizedWidth);
  // 工作区比 320 还窄时右栏不超出工作区（Codex 在这里没有处理，这一条是防御，无依据）。
  const maxChangeWidth = changePanelOpen ? Math.min(range.max, normalizedWidth) : 0;
  // 下限被上限反向压低是刻意的：窗口窄到放不下这一档时宁可让内容更挤，
  // 也不能让 min > max——那会让 useColResize 的守卫直接禁掉拖拽。
  const minChangeWidth = changePanelOpen
    ? Math.min(Math.max(range.min, minPanelWidth), maxChangeWidth)
    : 0;
  const renderedChangeWidth = changePanelOpen
    ? clamp(changePanelWidthFromRatio(preferredRatio, normalizedWidth), minChangeWidth, maxChangeWidth)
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
