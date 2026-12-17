export interface WatchlistPreferences {
  readPreset(): string | null;
  writePreset(value: string): void;
  readPanelSizes(): string | null;
  writePanelSizes(value: string): void;
}

// 预设仍用原来的键。尺寸单独保存，升级后未拖动过的布局继续使用自适应默认值。
const PRESET_KEY = "ftai.watchlist-active-preset";
const PANEL_SIZES_KEY = "ftai.watchlist-panel-sizes";

function read(key: string) {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // 存储不可用或已满时，仍在本次插件运行期间保留用户的调整。
  }
}

export const watchlistPreferences: WatchlistPreferences = {
  readPreset: () => read(PRESET_KEY),
  writePreset: (value) => write(PRESET_KEY, value),
  readPanelSizes: () => read(PANEL_SIZES_KEY),
  writePanelSizes: (value) => write(PANEL_SIZES_KEY, value),
};
