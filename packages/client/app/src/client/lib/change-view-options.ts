export type TreeSidebarPosition = "auto" | "left" | "right";

export interface ChangeViewOptions {
  wordWrap: boolean;
  loadFullFiles: boolean;
  richPreview: boolean;
  wordDiffs: boolean;
  showWhitespace: boolean;
  /** 双栏对比（左旧右新） */
  sideBySide: boolean;
  /** 变更文件树按目录分组；关闭时扁平列出 */
  groupByFolder: boolean;
  /** 单独归类测试、构建产物与锁文件，减少核心代码阅读干扰 */
  separateGenerated: boolean;
  /** 变更面板文件列表位置 */
  fileListPosition: TreeSidebarPosition;
  /** 文件面板目录树位置 */
  fileTreePosition: TreeSidebarPosition;
}

export const DEFAULT_CHANGE_VIEW_OPTIONS: ChangeViewOptions = {
  wordWrap: true,
  loadFullFiles: true,
  // 审阅 Markdown 时默认优先阅读渲染结果；用户仍可在查看选项中切回普通 diff。
  richPreview: true,
  wordDiffs: true,
  showWhitespace: false,
  sideBySide: false,
  groupByFolder: true,
  separateGenerated: false,
  fileListPosition: "auto",
  fileTreePosition: "auto",
};

function normalizePosition(
  value: unknown,
  fallback: TreeSidebarPosition,
): TreeSidebarPosition {
  return value === "auto" || value === "left" || value === "right"
    ? value
    : fallback;
}

export function normalizeChangeViewOptions(value: unknown): ChangeViewOptions {
  if (!value || typeof value !== "object") return { ...DEFAULT_CHANGE_VIEW_OPTIONS };
  const candidate = value as Partial<Record<keyof ChangeViewOptions, unknown>>;
  return {
    wordWrap:
      typeof candidate.wordWrap === "boolean"
        ? candidate.wordWrap
        : DEFAULT_CHANGE_VIEW_OPTIONS.wordWrap,
    loadFullFiles:
      typeof candidate.loadFullFiles === "boolean"
        ? candidate.loadFullFiles
        : DEFAULT_CHANGE_VIEW_OPTIONS.loadFullFiles,
    richPreview:
      typeof candidate.richPreview === "boolean"
        ? candidate.richPreview
        : DEFAULT_CHANGE_VIEW_OPTIONS.richPreview,
    wordDiffs:
      typeof candidate.wordDiffs === "boolean"
        ? candidate.wordDiffs
        : DEFAULT_CHANGE_VIEW_OPTIONS.wordDiffs,
    showWhitespace:
      typeof candidate.showWhitespace === "boolean"
        ? candidate.showWhitespace
        : DEFAULT_CHANGE_VIEW_OPTIONS.showWhitespace,
    sideBySide:
      typeof candidate.sideBySide === "boolean"
        ? candidate.sideBySide
        : DEFAULT_CHANGE_VIEW_OPTIONS.sideBySide,
    groupByFolder:
      typeof candidate.groupByFolder === "boolean"
        ? candidate.groupByFolder
        : DEFAULT_CHANGE_VIEW_OPTIONS.groupByFolder,
    separateGenerated:
      typeof candidate.separateGenerated === "boolean"
        ? candidate.separateGenerated
        : DEFAULT_CHANGE_VIEW_OPTIONS.separateGenerated,
    fileListPosition: normalizePosition(
      candidate.fileListPosition,
      DEFAULT_CHANGE_VIEW_OPTIONS.fileListPosition,
    ),
    fileTreePosition: normalizePosition(
      candidate.fileTreePosition,
      DEFAULT_CHANGE_VIEW_OPTIONS.fileTreePosition,
    ),
  };
}

/** 根据「自动/左/右」偏好与当前面板停靠方向，算出文件树实际停靠侧。 */
export function resolveTreeSidebarSide(
  position: TreeSidebarPosition,
  contentSide: "left" | "right" = "right",
): "left" | "right" {
  if (position === "left" || position === "right") return position;
  // 面板在右栏时树默认放最右侧，紧贴对话区的是代码正文；面板在左栏时反之。
  return contentSide === "left" ? "left" : "right";
}

const AUXILIARY_PATH_PATTERNS = [
  /(^|\/)(__tests__|__mocks__|__snapshots__|fixtures|dist|build|out|coverage|generated)\//i,
  /\.(test|spec|stories|snap|generated|gen|min|map)\.[^/]+$/i,
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|bun\.lockb?)$/i,
];

/** 判断是否为测试、构建或自动生成文件，供「分离测试与构建文件」选项归类降噪。 */
export function isAuxiliaryChangePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return AUXILIARY_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}
