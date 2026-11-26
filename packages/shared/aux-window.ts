/**
 * 应用的辅助小窗（如自选的小窗盯盘）：主窗口页面用 `window.open('', AUX_WINDOW_NAME_PREFIX + id, features)` 打开同源子窗口，
 * 界面由主窗口里的 React 以 portal 画进去。主进程只放行带这个前缀的 about:blank 请求，其余新窗口照旧拒绝。
 */
export const AUX_WINDOW_NAME_PREFIX = "ftai-aux:";

/** features 里主进程认的尺寸键（逻辑像素）；其余键忽略。 */
export const AUX_WINDOW_SIZE_KEYS = ["width", "height", "minWidth", "minHeight", "maxWidth"] as const;
export type AuxWindowSize = Partial<Record<(typeof AUX_WINDOW_SIZE_KEYS)[number], number>>;

/** 解析 `width=320,height=480,minWidth=240` 形式的 features；非法或越界的值丢弃。 */
export function parseAuxWindowFeatures(features: string): AuxWindowSize {
  const size: AuxWindowSize = {};
  for (const part of features.split(",")) {
    const [key, raw] = part.split("=").map((value) => value.trim());
    const value = Number(raw);
    if (!(AUX_WINDOW_SIZE_KEYS as readonly string[]).includes(key ?? "")) continue;
    if (!Number.isInteger(value) || value < 120 || value > 4000) continue;
    size[key as keyof AuxWindowSize] = value;
  }
  return size;
}
