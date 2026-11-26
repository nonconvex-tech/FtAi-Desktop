export interface WatchlistPreferences {
  readPreset(): string | null;
  writePreset(value: string): void;
}
/** 只存当前预设；拖出的面板尺寸只留在自选页这一次的组件状态里，不落盘。沿用既有原始键，不迁移旧格式。 */
export const watchlistPreferences: WatchlistPreferences = {
  readPreset: () =>
    globalThis.localStorage?.getItem("ftai.watchlist-active-preset") ?? null,
  writePreset: (value) =>
    globalThis.localStorage?.setItem("ftai.watchlist-active-preset", value),
};
