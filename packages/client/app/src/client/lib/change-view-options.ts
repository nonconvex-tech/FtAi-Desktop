export interface ChangeViewOptions {
  wordWrap: boolean;
  loadFullFiles: boolean;
  richPreview: boolean;
  wordDiffs: boolean;
  showWhitespace: boolean;
}

export const DEFAULT_CHANGE_VIEW_OPTIONS: ChangeViewOptions = {
  wordWrap: true,
  loadFullFiles: true,
  // 审阅 Markdown 时默认优先阅读渲染结果；用户仍可在查看选项中切回普通 diff。
  richPreview: true,
  wordDiffs: true,
  showWhitespace: false,
};

export function normalizeChangeViewOptions(value: unknown): ChangeViewOptions {
  if (!value || typeof value !== "object") return { ...DEFAULT_CHANGE_VIEW_OPTIONS };
  const candidate = value as Partial<Record<keyof ChangeViewOptions, unknown>>;
  return {
    wordWrap: typeof candidate.wordWrap === "boolean" ? candidate.wordWrap : DEFAULT_CHANGE_VIEW_OPTIONS.wordWrap,
    loadFullFiles: typeof candidate.loadFullFiles === "boolean" ? candidate.loadFullFiles : DEFAULT_CHANGE_VIEW_OPTIONS.loadFullFiles,
    richPreview: typeof candidate.richPreview === "boolean" ? candidate.richPreview : DEFAULT_CHANGE_VIEW_OPTIONS.richPreview,
    wordDiffs: typeof candidate.wordDiffs === "boolean" ? candidate.wordDiffs : DEFAULT_CHANGE_VIEW_OPTIONS.wordDiffs,
    showWhitespace: typeof candidate.showWhitespace === "boolean" ? candidate.showWhitespace : DEFAULT_CHANGE_VIEW_OPTIONS.showWhitespace,
  };
}
