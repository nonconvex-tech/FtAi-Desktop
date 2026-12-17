import { useRef, useState } from "react";
import type { PanelKey } from "../lib/panel-sizes.ts";
import { useEnvironment } from "./context.tsx";
import { useStoreSelector } from "./store-selector.ts";

/** 移动时只重绘正在拖动的面板，结束时再保存，避免每帧同步写入本机偏好。 */
export function usePanelSize(key: PanelKey) {
  const { ui } = useEnvironment();
  const saved = useStoreSelector(ui, (state) => state.panelSizes[key]);
  const [preview, setPreview] = useState<{ key: PanelKey; value: number } | null>(null);
  // 松手或卸载可能早于最后一次移动的渲染。连同原布局一起记下，防止切换预设后写错位置。
  const pending = useRef(preview);
  function resize(value: number) {
    pending.current = { key, value };
    setPreview(pending.current);
  }
  function finish() {
    const last = pending.current;
    if (!last) return;
    pending.current = null;
    ui.setPanelSize(last.key, last.value);
    setPreview(null);
  }
  return {
    size: preview?.key === key ? preview.value : saved,
    resize,
    finish,
    commit: (value: number) => ui.setPanelSize(key, value),
  };
}
