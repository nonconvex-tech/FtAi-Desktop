import { useState } from "react";

/** 第一次可见之后一直为真：在后台打开的标签先不加载，看过的切走也不卸载。 */
export function useActivated(visible: boolean): boolean {
  const [activated, setActivated] = useState(visible);
  if (visible && !activated) setActivated(true);
  return activated || visible;
}
